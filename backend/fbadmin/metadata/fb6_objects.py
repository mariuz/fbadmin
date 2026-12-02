"""Objects new in Firebird 6: tablespaces, constants in packages, aggregate functions, local temporary tables.

A mixin of :class:`fbadmin.metadata.catalog.Catalog`. Every feature is detected at runtime from the system
tables, so the same code runs on Firebird 3, 4 and 5, where these methods report "not supported" or nothing.

* **Tablespaces** are database-wide (no schema): ``RDB$TABLESPACES``; tables and indices name theirs in
  ``RDB$TABLESPACE_NAME`` (``PRIMARY``: the database file itself, which fbadmin treats as "none").
* **Constants** belong to a package (``RDB$CONSTANTS``): public ones are declared in the header, private ones
  in the body, so the package source already carries them; only their comments need separate DDL.
* **Aggregate functions** are functions with ``RDB$AGGREGATE_FLAG = 1``, created with
  ``CREATE [OR ALTER] AGGREGATE FUNCTION``.
* **Local temporary tables** exist only in the attachment that created them and are not in ``RDB$RELATIONS``;
  ``MON$LOCAL_TEMPORARY_TABLES`` lists them for monitoring.
"""

from __future__ import annotations

from functools import cached_property
from typing import Any

from .types import quote_ident, sql_string

PRIMARY_TABLESPACE = "PRIMARY"

# MON$LOCAL_TEMPORARY_TABLE_COLUMNS.MON$FIELD_TYPE holds the engine's internal type codes (dtype_*), not the
# RDB$FIELD_TYPE codes of RDB$FIELDS: text, varying, short, long, quad, real, double, date, time, timestamp,
# blob, int64, boolean, decfloat(16), decfloat(34), int128, time with time zone, timestamp with time zone
_DTYPE_TO_BLR = {1: 14, 3: 37, 8: 7, 9: 8, 10: 9, 11: 10, 12: 27, 14: 12, 15: 13, 16: 35, 17: 261, 19: 16,
                 21: 23, 22: 24, 23: 25, 24: 26, 25: 28, 26: 29}


def tablespace_clause(name: str | None, prefix: str = " ") -> str:
    """`` TABLESPACE <name>`` for a table or index outside the primary tablespace, else ``""``."""
    if not name or name == PRIMARY_TABLESPACE:
        return ""
    return f"{prefix}TABLESPACE {quote_ident(name)}"


def index_tablespace_clause(index: str | None, table: str | None, prefix: str = " ") -> str:
    """The clause for an index or a key. An index is created in the tablespace of its table unless told
    otherwise, so one that lives in the database file while its table does not says ``TABLESPACE PRIMARY``."""
    if index and index != PRIMARY_TABLESPACE:
        return f"{prefix}TABLESPACE {quote_ident(index)}"
    if table and table != PRIMARY_TABLESPACE:
        return f"{prefix}TABLESPACE {PRIMARY_TABLESPACE}"
    return ""


class Fb6Objects:
    """Catalog methods for the Firebird 6 objects (mixed into ``Catalog``)."""

    def _has_relation(self, name: str) -> bool:
        with self.not_captured():
            r = self.one("SELECT COUNT(*) AS n FROM RDB$RELATIONS WHERE RDB$RELATION_NAME = ?", (name,), scoped=False)
        return bool(r and r["n"])

    # ---------------------------------------------------------------- tablespaces
    @cached_property
    def tablespaces_supported(self) -> bool:
        return self._has_relation("RDB$TABLESPACES")

    def tablespace_col(self, alias: str = "") -> str:
        """`, TRIM(alias.RDB$TABLESPACE_NAME) AS tablespace`` for RDB$RELATIONS / RDB$INDICES, or ``""``."""
        if not self.tablespaces_supported:
            return ""
        return f", TRIM({alias + '.' if alias else ''}RDB$TABLESPACE_NAME) AS tablespace"

    def table_tablespace_col(self, relation: str) -> str:
        """`, (tablespace of the table) AS table_tablespace``; ``relation``: the SQL of the table name column
        with its alias, e.g. ``i.RDB$RELATION_NAME`` (the schema column is taken from the same alias)."""
        if not self.tablespaces_supported:
            return ""
        return (", (SELECT TRIM(tsr.RDB$TABLESPACE_NAME) FROM RDB$RELATIONS tsr WHERE tsr.RDB$RELATION_NAME = "
                f"{relation} AND tsr.RDB$SCHEMA_NAME = {relation.rsplit('.', 1)[0]}.RDB$SCHEMA_NAME) "
                "AS table_tablespace")

    @staticmethod
    def user_tablespace(name: str | None) -> str | None:
        """The tablespace name, or None for the primary one (the database file)."""
        name = (name or "").strip()
        return name if name and name != PRIMARY_TABLESPACE else None

    def table_tablespaces(self) -> dict[str, str]:
        """``{table: tablespace}`` for the tables stored outside the database file."""
        if not self.tablespaces_supported:
            return {}
        rows = self.rows("SELECT TRIM(RDB$RELATION_NAME) AS name, TRIM(RDB$TABLESPACE_NAME) AS tablespace "
                         "FROM RDB$RELATIONS WHERE RDB$TABLESPACE_NAME IS NOT NULL AND RDB$TABLESPACE_NAME <> ? "
                         "AND COALESCE(RDB$SYSTEM_FLAG, 0) = 0", (PRIMARY_TABLESPACE,))
        return {r["name"]: r["tablespace"] for r in rows}

    def _list_tablespaces(self):
        if not self.tablespaces_supported:
            return self.rows("SELECT 1 AS name FROM RDB$DATABASE WHERE 1 = 0")  # a query, for count_objects
        return self.rows(
            "SELECT TRIM(RDB$TABLESPACE_NAME) AS name, RDB$FILE_NAME AS file_name, TRIM(RDB$OWNER_NAME) AS owner, "
            "RDB$DESCRIPTION AS description FROM RDB$TABLESPACES WHERE COALESCE(RDB$SYSTEM_FLAG, 0) = 0 "
            "ORDER BY RDB$TABLESPACE_NAME", scoped=False,
        )

    def tablespace_contents(self, name: str) -> dict[str, list[dict[str, Any]]]:
        """Tables and indices stored in a tablespace, in every schema."""
        schema = ", TRIM(RDB$SCHEMA_NAME) AS schema" if self.schemas_supported else ""
        tables = self.rows(
            "SELECT TRIM(RDB$RELATION_NAME) AS name" + schema + " FROM RDB$RELATIONS "
            "WHERE RDB$TABLESPACE_NAME = ? ORDER BY 1", (name,), scoped=False)
        indices = self.rows(
            "SELECT TRIM(RDB$INDEX_NAME) AS name, TRIM(RDB$RELATION_NAME) AS relation" + schema + " FROM RDB$INDICES "
            "WHERE RDB$TABLESPACE_NAME = ? ORDER BY 1", (name,), scoped=False)
        return {"tables": tables, "indices": indices}

    def _get_tablespaces(self, name: str):
        if not self.tablespaces_supported:
            return None
        r = self.one(
            "SELECT TRIM(RDB$TABLESPACE_NAME) AS name, RDB$TABLESPACE_ID AS id, RDB$FILE_NAME AS file_name, "
            "TRIM(RDB$OWNER_NAME) AS owner, RDB$OFFLINE AS offline, RDB$READ_ONLY AS read_only, "
            "RDB$SYSTEM_FLAG AS system_flag, RDB$DESCRIPTION AS description FROM RDB$TABLESPACES "
            "WHERE RDB$TABLESPACE_NAME = ?", (name,), scoped=False)
        if not r:
            return None
        used = self.tablespace_contents(name)
        qn = quote_ident(name)

        def label(o: dict) -> str:
            return (f"{o['schema']}." if o.get("schema") and o["schema"] != "PUBLIC" else "") + o["name"]

        ddl = f"CREATE TABLESPACE {qn} FILE {sql_string((r['file_name'] or '').strip())};\n"
        if r["description"]:
            ddl += f"\nCOMMENT ON TABLESPACE {qn} IS {sql_string(r['description'])};\n"
        return {
            "properties": {
                "Name": r["name"],
                "File": (r["file_name"] or "").strip() or None,
                "Owner": r["owner"],
                "Offline": bool(r["offline"]),
                "Read only": bool(r["read_only"]),
                "Tables": ", ".join(label(t) for t in used["tables"]) or None,
                "Indices": ", ".join(label(i) for i in used["indices"]) or None,
                "Comment": r["description"],
            },
            "file_name": (r["file_name"] or "").strip() or None,
            # not "tables" / "indices": the properties panel renders those keys as a table's own lists
            "stored_tables": used["tables"],
            "stored_indices": used["indices"],
            "ddl": ddl,
        }

    # ------------------------------------------------------ constants in packages
    @cached_property
    def constants_supported(self) -> bool:
        return self._has_relation("RDB$CONSTANTS")

    def package_constants(self, package: str) -> list[dict[str, Any]]:
        """Constants of a package: name, data type, value (source), private (declared in the body), comment."""
        if not self.constants_supported:
            return []
        rows = self.rows(
            "SELECT TRIM(c.RDB$CONSTANT_NAME) AS name, c.RDB$PRIVATE_FLAG AS private, c.RDB$CONSTANT_SOURCE AS source, "
            "c.RDB$DESCRIPTION AS description, f.RDB$FIELD_TYPE AS ftype, f.RDB$FIELD_SUB_TYPE AS subtype, "
            "f.RDB$FIELD_LENGTH AS flen, f.RDB$FIELD_PRECISION AS fprec, f.RDB$FIELD_SCALE AS fscale, "
            "f.RDB$CHARACTER_LENGTH AS clen, f.RDB$SEGMENT_LENGTH AS seglen, "
            "TRIM(cs.RDB$CHARACTER_SET_NAME) AS charset "
            "FROM RDB$CONSTANTS c "
            "LEFT JOIN RDB$FIELDS f ON f.RDB$FIELD_NAME = c.RDB$FIELD_SOURCE "
            "AND f.RDB$SCHEMA_NAME = c.RDB$FIELD_SOURCE_SCHEMA_NAME "
            "LEFT JOIN RDB$CHARACTER_SETS cs ON cs.RDB$CHARACTER_SET_ID = f.RDB$CHARACTER_SET_ID "
            "WHERE c.RDB$PACKAGE_NAME = ?" + (" AND c.RDB$SCHEMA_NAME = ?" if self.schema else "")
            + " ORDER BY c.RDB$PRIVATE_FLAG, c.RDB$CONSTANT_NAME",
            (package, self.schema) if self.schema else (package,), scoped=False,
        )
        out = []
        for r in rows:
            value = (r["source"] or "").strip()
            if value.startswith("="):
                value = value[1:].strip()
            out.append({
                "name": r["name"],
                "data_type": self._type(r) if r["ftype"] is not None else None,
                "value": value or None,
                "private": bool(r["private"]),
                "description": r["description"],
            })
        return out

    # --------------------------------------------------------- aggregate functions
    @cached_property
    def aggregates_supported(self) -> bool:
        return self.has_column("RDB$FUNCTIONS", "RDB$AGGREGATE_FLAG")

    def aggregate_col(self, alias: str = "") -> str:
        """`, alias.RDB$AGGREGATE_FLAG AS is_aggregate`` for RDB$FUNCTIONS, or ``""``."""
        if not self.aggregates_supported:
            return ""
        return f", {alias + '.' if alias else ''}RDB$AGGREGATE_FLAG AS is_aggregate"

    # ---------------------------------------------------- local temporary tables
    @cached_property
    def local_temporary_tables_supported(self) -> bool:
        return self._has_relation("MON$LOCAL_TEMPORARY_TABLES")

    def local_temporary_tables(self, attachment_id: int | None = None) -> list[dict[str, Any]]:
        """Local temporary tables of the open attachments (or one of them), with their columns."""
        if not self.local_temporary_tables_supported:
            return []
        where, params = ("WHERE t.MON$ATTACHMENT_ID = ?", (attachment_id,)) if attachment_id is not None else ("", ())
        tables = self.rows(
            "SELECT t.MON$ATTACHMENT_ID AS attachment_id, TRIM(t.MON$TABLE_NAME) AS name, "
            "TRIM(t.MON$SCHEMA_NAME) AS schema, TRIM(t.MON$TABLE_TYPE) AS on_commit, TRIM(a.MON$USER) AS user_name "
            "FROM MON$LOCAL_TEMPORARY_TABLES t "
            "LEFT JOIN MON$ATTACHMENTS a ON a.MON$ATTACHMENT_ID = t.MON$ATTACHMENT_ID "
            + where + " ORDER BY t.MON$ATTACHMENT_ID, t.MON$SCHEMA_NAME, t.MON$TABLE_NAME", params, scoped=False)
        cols = self.rows(
            "SELECT c.MON$ATTACHMENT_ID AS attachment_id, TRIM(c.MON$TABLE_NAME) AS table_name, "
            "TRIM(c.MON$SCHEMA_NAME) AS schema, TRIM(c.MON$FIELD_NAME) AS name, c.MON$FIELD_TYPE AS ftype, "
            "c.MON$FIELD_SUB_TYPE AS subtype, c.MON$FIELD_LENGTH AS flen, c.MON$FIELD_PRECISION AS fprec, "
            "c.MON$FIELD_SCALE AS fscale, c.MON$CHAR_LENGTH AS clen, c.MON$NOT_NULL AS not_null, "
            "TRIM(cs.RDB$CHARACTER_SET_NAME) AS charset "
            "FROM MON$LOCAL_TEMPORARY_TABLE_COLUMNS c "
            "LEFT JOIN RDB$CHARACTER_SETS cs ON cs.RDB$CHARACTER_SET_ID = c.MON$CHARACTER_SET_ID "
            + where.replace("t.", "c.") + " ORDER BY c.MON$ATTACHMENT_ID, c.MON$TABLE_NAME, c.MON$FIELD_POSITION",
            params, scoped=False)
        by_table: dict[tuple, list[dict]] = {}
        for c in cols:
            c["seglen"] = None
            c["ftype"] = _DTYPE_TO_BLR.get(c["ftype"], c["ftype"])
            # MON$CHAR_LENGTH is 0 for non-text columns
            c["clen"] = c["clen"] or None
            by_table.setdefault((c["attachment_id"], c["schema"], c["table_name"]), []).append({
                # the sub type reported for BLOBs is not the declared one, so it is left out
                "name": c["name"], "data_type": "BLOB" if c["ftype"] == 261 else self._type(c),
                "not_null": bool(c["not_null"]),
            })
        for t in tables:
            t["columns"] = by_table.get((t["attachment_id"], t["schema"], t["name"]), [])
        return tables

    # shown in the tree as "<table> #<attachment id>": the same name can exist in several attachments
    def _list_local_temporary_tables(self):
        if not self.local_temporary_tables_supported:
            return self.rows("SELECT 1 AS name FROM RDB$DATABASE WHERE 1 = 0")
        return self.rows(
            "SELECT TRIM(t.MON$TABLE_NAME) || ' #' || t.MON$ATTACHMENT_ID AS name, "
            "TRIM(t.MON$TABLE_TYPE) AS on_commit, TRIM(a.MON$USER) AS owner "
            "FROM MON$LOCAL_TEMPORARY_TABLES t "
            "LEFT JOIN MON$ATTACHMENTS a ON a.MON$ATTACHMENT_ID = t.MON$ATTACHMENT_ID "
            + ("WHERE t.MON$SCHEMA_NAME = ? " if self.schema else "")
            + "ORDER BY t.MON$TABLE_NAME, t.MON$ATTACHMENT_ID", (self.schema,) if self.schema else (), scoped=False)

    def _get_local_temporary_tables(self, name: str):
        table, sep, att = name.rpartition(" #")
        if not sep or not att.isdigit():
            return None
        found = [t for t in self.local_temporary_tables(int(att))
                 if t["name"] == table and (not self.schema or t["schema"] == self.schema)]
        if not found:
            return None
        t = found[0]
        lines = [f"    {quote_ident(c['name'])} {c['data_type']}" + (" NOT NULL" if c["not_null"] else "")
                 for c in t["columns"]]
        on_commit = (t["on_commit"] or "").upper()
        ddl = f"CREATE LOCAL TEMPORARY TABLE {quote_ident(table)} (\n" + ",\n".join(lines) + "\n)"
        if on_commit in ("PRESERVE ROWS", "DELETE ROWS"):
            ddl += f" ON COMMIT {on_commit}"
        return {
            "properties": {
                "Name": table,
                "Attachment": t["attachment_id"],
                "User": t["user_name"],
                "On commit": on_commit.capitalize() or None,
                "Columns": len(t["columns"]),
            },
            "columns": t["columns"],
            "attachment_id": t["attachment_id"],
            "ddl": ddl + ";\n",
        }
