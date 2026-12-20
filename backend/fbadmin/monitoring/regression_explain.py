"""Explain a query regression (roadmap 2.6): why a statement got slower.

For one statement tracked by :mod:`fbadmin.monitoring.regressions` this puts together:

* **when** it changed: the first run with the recent plan, or the first slow run with the same plan;
* **the plan diff** in words: indices the baseline plan used and the recent one doesn't (and the reverse),
  tables read in full that weren't before (the side-by-side diff is in the regressions tab);
* **the changes to its tables**: timeline events that name the tables or their indices (DDL, dropped
  objects, data loads, recomputed selectivity) and the database-wide ones that change plans (restores,
  upgrades), before or after the change;
* **the indices** of those tables now: missing, inactive, their selectivity (needs a connection; the
  rest comes from fbadmin's records);
* **likely causes**, ranked, each with the SQL that fixes or checks it;
* an optional **AI suggestion** from the assistant provider (``FBADMIN_AI_PROVIDER``), which gets the same
  facts plus the table definitions: statement text, plans, statistics and DDL, never table data.
"""

from __future__ import annotations

import re
import threading
import time
from typing import Any

from . import regressions as R

MAX_EVENTS = 50
MAX_TABLES = 8
MAX_DDL_CHARS = 4000
MAX_FOLLOWUPS = 5
DB_WIDE = {("maintenance", "selectivity"), ("backup", "restore"), ("upgrade", "engine"), ("upgrade", "ods"),
           ("schema", "import"), ("maintenance", "properties")}

_lock = threading.Lock()
_answers: dict[tuple[str, str, str], list[dict[str, Any]]] = {}


# ===================================================================== plans
_DET_TABLE = re.compile(r'Table "((?:[^"]|"")+)"(?: as "(?:[^"]|"")+")*\s*(Full Scan)?')
_DET_INDEX = re.compile(r'Index "((?:[^"]|"")+)"')
_LEG_INDEX = re.compile(r"\bINDEX\s*\(([^)]*)\)", re.I)
_LEG_ORDER = re.compile(r"\bORDER\s+([\w$]+|\"[^\"]+\")", re.I)
_LEG_NATURAL = re.compile(r"([\w$]+|\"[^\"]+\")\s+NATURAL\b", re.I)


def _name(s: str) -> str:
    s = s.strip()
    return s[1:-1].replace('""', '"') if s.startswith('"') else s.upper()


def plan_facts(plan: str | None) -> dict[str, list[str]]:
    """Indices used, tables read and tables read in full (by name in an explained plan; by alias in a
    legacy ``PLAN (...)``)."""
    indices: list[str] = []
    tables: list[str] = []
    full: list[str] = []

    def add(lst: list[str], v: str) -> None:
        if v and v not in lst:
            lst.append(v)

    for line in (plan or "").splitlines():
        for m in _DET_TABLE.finditer(line):
            add(tables, m.group(1).replace('""', '"'))
            if m.group(2):
                add(full, m.group(1).replace('""', '"'))
        for m in _DET_INDEX.finditer(line):
            add(indices, m.group(1).replace('""', '"'))
        if line.lstrip().upper().startswith("PLAN"):
            for m in _LEG_INDEX.finditer(line):
                for n in m.group(1).split(","):
                    add(indices, _name(n))
            for m in _LEG_ORDER.finditer(line):
                add(indices, _name(m.group(1)))
            for m in _LEG_NATURAL.finditer(line):
                add(full, _name(m.group(1)))
    return {"indices": indices, "tables": tables, "full_scans": full}


def plan_change(base: str | None, recent: str | None) -> dict[str, Any] | None:
    if not base or not recent:
        return None
    b, r = plan_facts(base), plan_facts(recent)
    return {"indices_dropped": [i for i in b["indices"] if i not in r["indices"]],
            "indices_added": [i for i in r["indices"] if i not in b["indices"]],
            "full_scans_added": [t for t in r["full_scans"] if t not in b["full_scans"]],
            "full_scans_removed": [t for t in b["full_scans"] if t not in r["full_scans"]],
            "baseline": b, "recent": r}


# ===================================================================== tables
_SQL_TABLE = re.compile(r'\b(?:from|join|update|into|merge\s+into)\s+("(?:[^"]|"")+"|[A-Za-z_][\w$]*)', re.I)
_WORD = re.compile(r'"(?:[^"]|"")+"|[A-Za-z_][\w$]*')


def tables_of(sql: str, plans: list[str], known: set[str] | None = None) -> list[str]:
    """Tables the statement reads or writes: every word that is a table when the catalog is known,
    otherwise the names after FROM / JOIN / UPDATE / INTO and the tables named in explained plans."""
    out: list[str] = []
    if known is not None:
        for w in _WORD.findall(sql or ""):
            n = _name(w)
            if n in known and n not in out:
                out.append(n)
    else:
        for m in _SQL_TABLE.finditer(sql or ""):
            n = _name(m.group(1))
            if n not in out:
                out.append(n)
    for p in plans:
        for t in plan_facts(p)["tables"]:
            if t not in out and (known is None or t in known):
                out.append(t)
    return out


# ===================================================================== the explanation
def _change_point(d: dict, a: dict | None, s: dict) -> float | None:
    if not a:
        return None
    runs = d["runs"]
    if a.get("recent_plan") and a.get("baseline_plan") and a["recent_plan"] != a["baseline_plan"]:
        p = next((p for p in d["plans"] if p["plan_hash"] == a["recent_plan"]), None)
        first = next((r["ts"] for r in runs if r["plan_hash"] == a["recent_plan"]), None)
        return min(x for x in (first, p and p["first_seen"]) if x) if (first or p) else None
    bm = a.get("baseline_median")
    if not bm:
        return None
    since = max(time.time() - float(s["regression_recent_hours"]) * 3600, a.get("accepted_at") or 0)
    limit = bm * float(s["regression_factor"])
    return next((r["ts"] for r in runs if r["ts"] >= since and r["seconds"] >= limit), None)


def _mentions(text: str, names: list[str]) -> list[str]:
    up = text.upper()
    return [n for n in names if re.search(r'(?<![\w$])"?' + re.escape(n.upper()) + r'"?(?![\w$])', up)]


def _related_events(server_id: str, db_id: str, since: float, names: list[str]) -> list[dict[str, Any]]:
    from .. import timeline

    t = timeline.collect(server_id, db_id, since=since, limit=2000, with_database=False)
    out = []
    for e in t["events"]:
        if e["category"] == "alert":
            continue
        hits = _mentions(f"{e['title']}\n{e.get('detail') or ''}", names)
        wide = (e["category"], e["action"]) in DB_WIDE
        if hits or wide:
            out.append({"ts": e["ts"], "category": e["category"], "action": e["action"], "title": e["title"],
                        "detail": (e.get("detail") or "")[:2000] or None, "user": e.get("user"),
                        "status": e.get("status"), "names": hits, "database_wide": wide and not hits})
    out.sort(key=lambda e: e["ts"])
    return out[-MAX_EVENTS:]


def _catalog(server_id: str, db_id: str, sql: str, plans: list[str], with_ddl: bool = False) -> dict[str, Any]:
    """Tables and their indices from the database (raises when it can't be reached)."""
    from ..api.deps import get_state
    from ..metadata import Catalog
    from ..query import end_transaction

    with get_state().manager.meta(server_id, db_id) as conn:
        cat = Catalog(conn)
        try:
            known = {r["name"] for r in cat.list_objects("tables")}
            tables = tables_of(sql, plans, known)[:MAX_TABLES]
            indices = []
            ddl = []
            for tname in tables:
                for i in cat.indices(tname):
                    indices.append({"name": i["name"], "table": tname, "columns": i["columns"], "expr": i["expr"],
                                    "unique": i["is_unique"], "inactive": i["inactive"],
                                    "selectivity": i["selectivity"], "constraint": i.get("constraint_type")})
                if with_ddl:
                    try:
                        text = cat.get_object("tables", tname)["ddl"]
                        ddl.append(text if len(text) <= MAX_DDL_CHARS else text[:MAX_DDL_CHARS] + " …(truncated)")
                    except Exception:  # noqa: BLE001
                        pass
            version = cat.engine_version
        finally:
            try:
                end_transaction(conn, commit=False)
            except Exception:  # noqa: BLE001
                pass
    return {"tables": tables, "indices": indices, "ddl": ddl, "version": version}


def _q(name: str) -> str:
    from ..metadata.types import quote_ident

    return quote_ident(name)


def _causes(x: dict[str, Any]) -> list[dict[str, Any]]:
    """Likely causes, most likely first: each has a kind, the names involved and the SQL to fix or check."""
    out: list[dict[str, Any]] = []
    pc, at = x["plan_change"], x["changed_at"]
    idx = {i["name"]: i for i in x["indices"]} if x["connected"] else None
    events = x["events"]
    before = [e for e in events if at is None or e["ts"] <= at + 60]

    def event_for(name: str, actions: tuple[str, ...] = ()) -> dict | None:
        hits = [e for e in before if name in e["names"] and (not actions or e["action"] in actions)]
        return hits[-1] if hits else None

    def said(ev: dict | None, pattern: str, name: str) -> bool:
        text = f"{ev['title']}\n{ev.get('detail') or ''}" if ev else ""
        return bool(re.search(pattern.format(n=r'"?' + re.escape(name) + r'"?'), text, re.I))

    for name in (pc or {}).get("indices_dropped", []):
        ev = event_for(name)
        if idx is None and said(ev, r"\bDROP\s+INDEX\s+{n}(?![\w$])", name):  # not connected: the timeline says
            out.append({"kind": "index_missing", "names": [name], "event": ev, "sql": None})
        elif idx is None and said(ev, r"\bALTER\s+INDEX\s+{n}\s+INACTIVE\b", name):
            out.append({"kind": "index_inactive", "names": [name], "event": ev, "sql": f"ALTER INDEX {_q(name)} ACTIVE;"})
        elif idx is not None and name not in idx:
            out.append({"kind": "index_missing", "names": [name], "event": ev, "sql": None})
        elif idx is not None and idx[name]["inactive"]:
            out.append({"kind": "index_inactive", "names": [name], "event": ev, "sql": f"ALTER INDEX {_q(name)} ACTIVE;"})
        else:
            out.append({"kind": "index_unused", "names": [name], "event": ev,
                        "sql": f"SET STATISTICS INDEX {_q(name)};",
                        "selectivity": idx[name]["selectivity"] if idx is not None else None})
    for t in (pc or {}).get("full_scans_added", []):
        if not any(c["kind"] in ("index_missing", "index_inactive") for c in out):
            out.append({"kind": "full_scan", "names": [t], "event": None, "sql": None})
    if pc and not out:
        out.append({"kind": "plan_changed", "names": [], "event": None, "sql": None})
    seen = {id(c["event"]) for c in out if c.get("event")}
    for e in reversed(before):
        if id(e) in seen or not (e["names"] or e["database_wide"]):
            continue
        if at is not None and at - e["ts"] > 7 * 86400:
            break
        kind = "database_change" if e["database_wide"] else "table_change"
        out.append({"kind": kind, "names": e["names"], "event": e, "sql": None})
        if sum(1 for c in out if c["kind"] in ("table_change", "database_change")) >= 3:
            break
    if not pc:
        stale = [i["name"] for i in x["indices"] if not i["inactive"]] if x["connected"] else []
        out.append({"kind": "same_plan", "names": [], "event": None,
                    "sql": "\n".join(f"SET STATISTICS INDEX {_q(n)};" for n in stale[:10]) or None})
    return out


def explain(server_id: str, db_id: str, h: str, *, connect: bool = True) -> dict[str, Any]:
    """The explanation of one statement (``connect`` False: fbadmin's records only)."""
    from ..api.deps import get_state
    from . import history

    get_state().store.get_database(server_id, db_id)
    store = history.get_store()
    s = store.get_settings()
    d = R.detail(store, server_id, db_id, h, s)
    a = d["analysis"]
    plans = {p["plan_hash"]: p["plan"] for p in d["plans"]}
    base_plan = plans.get(a["baseline_plan"]) if a and a.get("baseline_plan") else None
    recent_plan = plans.get(a["recent_plan"]) if a and a.get("recent_plan") else None
    pc = plan_change(base_plan, recent_plan) if a and "plan_changed" in a["flags"] else None
    changed_at = _change_point(d, a, s)
    problems: list[dict[str, str]] = []
    cat: dict[str, Any] = {"tables": [], "indices": [], "ddl": [], "version": None}
    connected = False
    if connect:
        try:
            cat = _catalog(server_id, db_id, d["example"], list(plans.values()))
            connected = True
        except Exception as exc:  # noqa: BLE001 - the rest comes from fbadmin's records
            problems.append({"source": "database", "error": " ".join(str(exc).split()) or exc.__class__.__name__})
    tables = cat["tables"] or tables_of(d["example"], list(plans.values()))[:MAX_TABLES]
    plan_indices = [i for p in plans.values() for i in plan_facts(p)["indices"]]
    names = list(dict.fromkeys(tables + [i["name"] for i in cat["indices"]] + plan_indices))
    since = (d["first_seen"] or time.time()) - float(s["regression_baseline_days"]) * 86400
    try:
        events = _related_events(server_id, db_id, since, names)
    except Exception as exc:  # noqa: BLE001
        events = []
        problems.append({"source": "timeline", "error": str(exc)})
    for e in events:
        e["when"] = None if changed_at is None else ("before" if e["ts"] <= changed_at + 60 else "after")
    x = {"sql_hash": h, "sql": d["example"], "analysis": a, "changed_at": changed_at, "plan_change": pc,
         "baseline_plan": base_plan, "recent_plan": recent_plan, "tables": tables, "indices": cat["indices"],
         "connected": connected, "version": cat["version"], "events": events, "problems": problems}
    x["causes"] = _causes(x)
    with _lock:
        x["ai"] = list(_answers.get((server_id, db_id, h), []))
    return x


# ===================================================================== AI suggestion
SYSTEM = (
    "You are a senior Firebird performance engineer embedded in fbadmin, a database administration tool. "
    "One statement of a Firebird {version} database got slower. fbadmin gives you its runs before and "
    "after, the plans, the changes to its tables, the indices and fbadmin's own guess at the causes. Tell "
    "the administrator why it got slower and how to make it fast again.\n"
    "Rules:\n"
    "- Work from the data given. Compare the baseline and recent plans and connect them to the changes "
    "(a dropped or inactive index, outdated selectivity after a data load, a restore, an engine upgrade).\n"
    "- Be specific to Firebird {version}: its optimizer and index selectivity (SET STATISTICS), plan "
    "syntax, PLAN clauses, and how indices are built.\n"
    "- Put every statement the administrator can run in a ```sql block, one purpose per block. Prefer "
    "fixing the cause (statistics, an index) over forcing a plan; if you suggest a PLAN clause, say why.\n"
    "- Never invent tables, columns, indices or settings that are not in the data; say what is missing "
    "instead. Say how sure you are when the data is thin.\n"
    "- Answer in Markdown with exactly these sections:\n"
    "## Why it got slower\n(2-5 sentences)\n"
    "## What to do\n(a numbered list, most likely fix first; each item: what, why, the SQL, and its cost "
    "or risk, e.g. builds an index on a large table, needs exclusive access)\n"
    "## How to confirm\n(short list: what to run or watch to see it worked)\n"
    "For a follow-up question, answer only the question, in the same style."
)


def _fmt_ts(ts: float | None) -> str:
    return time.strftime("%Y-%m-%d %H:%M", time.localtime(ts)) if ts else "unknown"


def build(server_id: str, db_id: str, h: str, question: str | None = None) -> tuple[str, str]:
    from .checkup_ai import redact

    x = explain(server_id, db_id, h)
    ddl: list[str] = []
    try:
        ddl = _catalog(server_id, db_id, x["sql"], [p for p in (x["baseline_plan"], x["recent_plan"]) if p],
                       with_ddl=True)["ddl"]
    except Exception:  # noqa: BLE001 - explained without the definitions
        pass
    a = x["analysis"] or {}
    parts = [f"Statement (fingerprint {h}):\n{x['sql'][:6000]}"]
    parts.append("Runs: " + ", ".join(f"{k.replace('_', ' ')} {a.get(k)}" for k in (
        "baseline_runs", "baseline_median", "recent_runs", "recent_median", "ratio", "max_seconds") if a.get(k) is not None)
        + " (medians in seconds). Flags: " + (", ".join(a.get("flags") or []) or "none")
        + f". It changed around {_fmt_ts(x['changed_at'])}.")
    if x["baseline_plan"]:
        parts.append("Baseline plan:\n" + x["baseline_plan"][:4000])
    if x["recent_plan"] and x["recent_plan"] != x["baseline_plan"]:
        parts.append("Recent plan:\n" + x["recent_plan"][:4000])
    elif not x["baseline_plan"]:
        parts.append("No plan was recorded for this statement.")
    pc = x["plan_change"]
    if pc:
        parts.append("Plan difference: " + "; ".join(f"{k.replace('_', ' ')}: {', '.join(pc[k])}" for k in (
            "indices_dropped", "indices_added", "full_scans_added", "full_scans_removed") if pc[k]))
    if x["indices"]:
        parts.append("Indices of the tables now (name, table, columns, selectivity, state):\n" + "\n".join(
            f"- {i['name']} on {i['table']} ({', '.join(i['columns']) or i['expr'] or ''}) selectivity "
            f"{i['selectivity']}{' INACTIVE' if i['inactive'] else ''}{' unique' if i['unique'] else ''}"
            for i in x["indices"]))
    elif not x["connected"]:
        parts.append("The database could not be reached, so the current indices are unknown.")
    if x["events"]:
        parts.append("Changes recorded by fbadmin that involve these tables, or the whole database:\n" + "\n".join(
            f"- {_fmt_ts(e['ts'])} ({e['when'] or '?'} the change) {e['category']}/{e['action']}: {e['title']}"
            + (f"\n  {e['detail'][:600]}" if e.get("detail") else "") for e in x["events"]))
    else:
        parts.append("fbadmin recorded no change to these tables.")
    if x["causes"]:
        parts.append("fbadmin's guess at the causes, most likely first: " + "; ".join(
            c["kind"] + (f" ({', '.join(c['names'])})" if c["names"] else "") for c in x["causes"]))
    if ddl:
        parts.append("Definitions of the tables:\n" + "\n\n".join(ddl))
    for p in x["ai"][-MAX_FOLLOWUPS:]:
        parts.append(("Earlier question: " + p["question"] + "\n" if p.get("question") else
                      "Your earlier explanation:\n") + p["answer"])
    if question and question.strip():
        parts.append("Follow-up question from the administrator: " + question.strip())
    else:
        parts.append("Explain why this statement got slower and what to do.")
    return SYSTEM.format(version=x["version"] or "3.0+"), redact("\n\n".join(parts))


def preview(server_id: str, db_id: str, h: str, question: str | None = None) -> dict[str, str]:
    system, prompt = build(server_id, db_id, h, question)
    return {"system": system, "prompt": prompt}


def start(server_id: str, db_id: str, h: str, question: str | None = None) -> dict[str, Any]:
    """Ask the provider, as a job; the answer is kept (in memory) with the statement's explanation."""
    from ..ai import AIUnavailable, get_provider
    from ..api.deps import get_state
    from . import history

    provider = get_provider()
    if provider is None:
        raise AIUnavailable("The AI assistant is off: set FBADMIN_AI_PROVIDER (for example anthropic)")
    st = get_state()
    db = st.store.get_database(server_id, db_id)
    R.detail(history.get_store(), server_id, db_id, h, history.get_store().get_settings())  # KeyError: unknown
    follow = bool(question and question.strip())

    def run(log) -> None:
        log("Collecting the context…")
        system, prompt = build(server_id, db_id, h, question if follow else None)
        meta = provider.describe()
        log(f"Asking {meta.get('provider')}" + (f" · {meta['model']}" if meta.get("model") else "") + "…")
        answer = provider.complete(system, prompt)
        item = {"question": question.strip() if follow else None, "answer": answer, "at": time.time(),
                "provider": meta.get("provider"), "model": meta.get("model")}
        with _lock:
            key = (server_id, db_id, h)
            _answers[key] = ((_answers.get(key) or []) if follow else []) + [item]
        log("Done")

    return st.jobs.start("regression_ai", f"Explain a regression in {db.name}", server_id, run).summary()


def forget(server_id: str, db_id: str | None = None) -> None:
    with _lock:
        for k in [k for k in _answers if k[0] == server_id and (db_id is None or k[1] == db_id)]:
            del _answers[k]
