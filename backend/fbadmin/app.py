"""FastAPI application factory."""

from __future__ import annotations

import mimetypes
import threading
from contextlib import asynccontextmanager
from pathlib import Path

import firebirdsql
from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from . import __version__, drivers
from .api import ROUTERS
from .api.deps import get_state
from .config import settings
from .connections import PasswordRequired
from .alerts import engine as alert_engine
from .maintenance import scheduler
from .metadata import OBJECT_TYPES
from .plugins import load_plugins
from .schema_ctx import current_schema, valid_schema
from .monitoring.history import start_sampler
from .monitoring.trace_capture import start_supervisor as start_trace_capture
from .middleware import install_middleware

STATIC_DIR = Path(__file__).parent / "static"
# the web app manifest (add to home screen); not in every platform's MIME table
mimetypes.add_type("application/manifest+json", ".webmanifest")


def _reaper(stop: threading.Event) -> None:
    while not stop.wait(60):
        try:
            get_state().manager.reap_idle(settings.session_idle_timeout)
        except Exception:
            pass
        try:
            get_state().manager.rollback_idle_transactions(settings.transaction_idle_timeout)
        except Exception:
            pass
        try:
            from . import connstate

            connstate.reap_tabs()  # browser tabs that never said goodbye (a crashed browser)
        except Exception:
            pass
        try:
            from .sshtunnel import tunnels

            tunnels.reap_idle(600)  # SSH tunnels without Firebird connections for 10 minutes
        except Exception:
            pass


@asynccontextmanager
async def lifespan(app: FastAPI):
    stop = threading.Event()
    threading.Thread(target=_reaper, args=(stop,), daemon=True).start()
    drivers.log_startup()  # the database driver in use (auto: native or firebirdsql) and why
    scheduler.startup()
    alert_engine.startup()
    sampler = start_sampler()
    capture = start_trace_capture()  # continuous trace sessions of the databases that opted in
    sec = get_state().security
    if sec.audit.enabled:
        sec.forwarder.start()  # audit log forwarding to syslog / webhooks
    yield
    sec.forwarder.stop()
    sampler.stop()
    capture.stop()
    scheduler.shutdown()
    alert_engine.shutdown()
    stop.set()
    get_state().manager.close_all()


def create_app() -> FastAPI:
    from .timeline import install as install_timeline

    app = FastAPI(title="fbadmin", version=__version__, lifespan=lifespan)
    # Request logging, rate limiting and request-size limits (see middleware.py; all configurable).
    install_middleware(app)
    install_timeline(app)  # inside the security middleware (added later, so outer): sees the signed-in user

    @app.middleware("http")
    async def _schema_context(request: Request, call_next):
        # Firebird 6 schemas: X-Fbadmin-Schema scopes metadata and search path (schema_ctx.py)
        try:
            token = current_schema.set(valid_schema(request.headers.get("x-fbadmin-schema")))
        except ValueError:
            return JSONResponse(status_code=400, content={"detail": "Invalid schema name"})
        try:
            return await call_next(request)
        finally:
            current_schema.reset(token)

    @app.exception_handler(PasswordRequired)
    async def _pw(request: Request, exc: PasswordRequired):
        return JSONResponse(status_code=401, content={"detail": "Password required", "code": "password_required"})

    @app.exception_handler(KeyError)
    async def _key(request: Request, exc: KeyError):
        return JSONResponse(status_code=404, content={"detail": exc.args[0] if exc.args else "Not found"})

    @app.exception_handler(LookupError)
    async def _lookup(request: Request, exc: LookupError):
        return JSONResponse(status_code=404, content={"detail": str(exc)})

    from . import connstate

    @app.middleware("http")
    async def _ui_request(request: Request, call_next):  # issue #9: the UI's disconnected state applies
        token = connstate.ui_request.set(request.headers.get(connstate.UI_HEADER) == "ui")
        try:
            return await call_next(request)
        finally:
            connstate.ui_request.reset(token)

    @app.exception_handler(connstate.Disconnected)
    async def _disconnected(request: Request, exc: connstate.Disconnected):
        return JSONResponse(status_code=409, content={"detail": str(exc), "code": "disconnected",
                                                      "server_id": exc.server_id, "database_id": exc.db_id})

    from .uploads import NoSpace

    @app.exception_handler(NoSpace)
    async def _nospace(request: Request, exc: NoSpace):
        return JSONResponse(status_code=507, content={"detail": str(exc), "code": "insufficient_storage"})

    @app.exception_handler(ValueError)
    async def _value(request: Request, exc: ValueError):
        return JSONResponse(status_code=400, content={"detail": str(exc)})

    @app.exception_handler(firebirdsql.Error)
    async def _fb(request: Request, exc: firebirdsql.Error):
        return JSONResponse(status_code=400, content={"detail": str(exc).strip(), "code": "firebird_error"})

    from .sshtunnel import SshTunnelError

    @app.exception_handler(SshTunnelError)
    async def _ssh(request: Request, exc: SshTunnelError):
        return JSONResponse(status_code=502, content={"detail": str(exc), "code": "ssh_error"})

    @app.exception_handler(OSError)
    async def _os(request: Request, exc: OSError):
        return JSONResponse(status_code=502, content={"detail": f"Cannot reach server: {exc}",
                                                      "code": "connection_error"})

    @app.get("/api/health")
    def health():
        return {"status": "ok", "version": __version__}

    @app.get("/api/object-types")
    def object_types():
        return [{"type": k, **v} for k, v in OBJECT_TYPES.items()]

    from .security import install as install_security  # auth, CSRF, limits, read-only, audit

    install_security(app)

    for router in ROUTERS:
        app.include_router(router)

    plugins = load_plugins(app)

    @app.get("/api/plugins")
    def list_plugins():
        return plugins

    if STATIC_DIR.exists():
        app.mount("/assets", StaticFiles(directory=STATIC_DIR / "assets"), name="assets")

        @app.get("/{path:path}", include_in_schema=False)
        def spa(path: str):
            f = STATIC_DIR / path
            if path and f.is_file() and STATIC_DIR in f.resolve().parents:
                return FileResponse(f)
            return FileResponse(STATIC_DIR / "index.html")

    return app


app = create_app()
