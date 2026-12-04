"""Schema lint (milestone 2.8; rules in ``fbadmin/schemalint.py``): design problems in a database's metadata."""

from __future__ import annotations

from fastapi import APIRouter, Query

from ..metadata import Catalog
from ..query import end_transaction
from ..schemalint import lint
from .deps import get_state

router = APIRouter(tags=["schema"])


@router.get("/api/servers/{server_id}/databases/{db_id}/lint")
def schema_lint(server_id: str, db_id: str, table: str | None = Query(None, max_length=252),
                rules: str | None = Query(None, max_length=1000, description="comma-separated rule ids; all by default")):
    """Findings of the schema lint rules, one per object, with the SQL that fixes each where there is one;
    with ``table``, only that table and its columns and indices."""
    st = get_state()
    st.store.get_database(server_id, db_id)
    wanted = {r.strip() for r in rules.split(",") if r.strip()} if rules else None
    with st.manager.meta(server_id, db_id) as conn:
        try:
            return lint(Catalog(conn), rules=wanted, table=table)
        finally:
            end_transaction(conn, commit=False)
