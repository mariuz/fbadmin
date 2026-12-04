"""Schema lint (milestone 2.8): design rules checked against a database's metadata.

Each rule returns one finding per object, with the SQL that fixes it where there is one:

* ``no_primary_key`` - a table without a primary key (replication, the data editor and many tools need
  one to tell rows apart);
* ``redundant_index`` - an index whose columns are a leading part of another index on the same table
  (the other index serves the same lookups). Firebird always indexes foreign keys, so a "foreign key
  without an index" cannot happen; the usual mistake is the opposite: a hand-made index on the foreign
  key's columns next to the one Firebird made;
* ``fk_type_mismatch`` - a foreign key column whose type differs from the referenced column;
* ``char_column`` - a ``CHAR(n)`` column of 10 characters or more: values are padded with spaces to the
  full length, in comparisons, on the wire and in indices; ``VARCHAR`` fits text of varying length;
* ``reserved_word`` - a name that is a reserved word in a newer Firebird version than the server's (it
  will need double quotes everywhere after an upgrade), or in this one (it already does);
* ``quoted_name`` - a name in lower or mixed case or with characters that force double quotes.

Metadata SQL works on Firebird 3, 4, 5 and 6. Results are computed on demand; nothing is stored.
"""

from __future__ import annotations

import re
from collections import defaultdict
from typing import Any

from .metadata import Catalog
from .metadata.types import format_type
from .upgrade import keywords as K
from .upgrade.checks import Ctx, _named_objects

RULES: dict[str, dict[str, str]] = {
    "no_primary_key": {"severity": "warning", "title": "Table without a primary key"},
    "redundant_index": {"severity": "warning", "title": "Redundant index"},
    "fk_type_mismatch": {"severity": "warning", "title": "Foreign key type differs from the referenced column"},
    "char_column": {"severity": "info", "title": "CHAR column where VARCHAR fits"},
    "reserved_word": {"severity": "warning", "title": "Name that is a reserved word"},
    "quoted_name": {"severity": "info", "title": "Name that needs double quotes"},
}
SEVERITIES = ("warning", "info")
CHAR_MIN = 10  # CHAR(n) below this (codes, flags) is fine
OCTETS = 1  # character set id: binary CHAR (UUIDs) is not text

_PLAIN = re.compile(r"^[A-Z][A-Z0-9_$]*$")


def lint_finding(rule: str, kind: str, name: str, *, parent: str | None = None, link: tuple[str, str] | None = None,
                 params: dict[str, Any] | None = None, fix: str | None = None,
                 severity: str | None = None) -> dict[str, Any]:
    """One finding: the rule, the object (``kind`` and ``name``, its table as ``parent``) and the fix SQL."""
    return {"rule": rule, "severity": severity or RULES[rule]["severity"], "kind": kind, "name": name,
            "parent": parent, "link": {"otype": link[0], "name": link[1]} if link else None,
            "params": params or {}, "fix": fix}


# ====================================================================== rules
def no_primary_key(cat: Catalog) -> list[dict]:
    tables = cat.rows(
        "SELECT TRIM(r.RDB$RELATION_NAME) AS name FROM RDB$RELATIONS r "
        "WHERE r.RDB$VIEW_BLR IS NULL AND COALESCE(r.RDB$SYSTEM_FLAG, 0) = 0 "
        "AND COALESCE(r.RDB$RELATION_TYPE, 0) IN (0, 4, 5) AND r.RDB$EXTERNAL_FILE IS NULL")
    cons = cat.rows("SELECT TRIM(c.RDB$RELATION_NAME) AS rel, TRIM(c.RDB$CONSTRAINT_TYPE) AS ctype, "
                    "TRIM(c.RDB$INDEX_NAME) AS idx FROM RDB$RELATION_CONSTRAINTS c "
                    "WHERE c.RDB$CONSTRAINT_TYPE IN ('PRIMARY KEY', 'UNIQUE')")
    with_pk = {c["rel"] for c in cons if c["ctype"] == "PRIMARY KEY"}
    unique = defaultdict(list)
    for c in cons:
        if c["ctype"] == "UNIQUE":
            unique[c["rel"]].append(c["idx"])
    out = []
    for t in tables:
        if t["name"] in with_pk:
            continue
        q = K.qi(t["name"])
        cols = cat.index_segments(unique[t["name"]][0]) if unique[t["name"]] else []
        cols_sql = ", ".join(K.qi(c) for c in cols) if cols else "<columns>"
        out.append(lint_finding(
            "no_primary_key", "table", t["name"], link=("tables", t["name"]),
            params={"unique": ", ".join(cols)} if cols else {},
            fix=f"ALTER TABLE {q} ADD CONSTRAINT {K.qi(('PK_' + t['name'])[:63])} PRIMARY KEY ({cols_sql});"))
    return out


def _indices(cat: Catalog) -> list[dict]:
    cond = ", CASE WHEN i.RDB$CONDITION_BLR IS NULL THEN 0 ELSE 1 END AS has_cond" \
        if cat.has_column("RDB$INDICES", "RDB$CONDITION_BLR") else ""
    rows = cat.rows(
        "SELECT TRIM(i.RDB$INDEX_NAME) AS name, TRIM(i.RDB$RELATION_NAME) AS rel, i.RDB$UNIQUE_FLAG AS is_unique, "
        "i.RDB$INDEX_TYPE AS descending, i.RDB$INDEX_INACTIVE AS inactive, "
        "CASE WHEN i.RDB$EXPRESSION_BLR IS NULL THEN 0 ELSE 1 END AS has_expr" + cond + ", "
        "TRIM(rc.RDB$CONSTRAINT_TYPE) AS ctype, TRIM(rc.RDB$CONSTRAINT_NAME) AS cname "
        "FROM RDB$INDICES i JOIN RDB$RELATIONS r ON r.RDB$RELATION_NAME = i.RDB$RELATION_NAME "
        "LEFT JOIN RDB$RELATION_CONSTRAINTS rc ON rc.RDB$INDEX_NAME = i.RDB$INDEX_NAME "
        "WHERE COALESCE(r.RDB$SYSTEM_FLAG, 0) = 0 ORDER BY i.RDB$INDEX_NAME")
    segs = defaultdict(list)
    for s in cat.rows("SELECT TRIM(s.RDB$INDEX_NAME) AS idx, TRIM(s.RDB$FIELD_NAME) AS col, "
                      "s.RDB$FIELD_POSITION AS seg_no FROM RDB$INDEX_SEGMENTS s ORDER BY s.RDB$INDEX_NAME, 3"):
        segs[s["idx"]].append(s["col"])
    out = []
    for r in rows:
        if r["name"].startswith("RDB$TEMP_DEPEND") and not r["cname"]:
            continue  # Firebird 6 leftover, not user metadata
        r["columns"] = segs.get(r["name"], [])
        r["is_unique"] = bool(r["is_unique"])
        r["descending"] = bool(r["descending"])
        r["inactive"] = bool(r["inactive"])
        r["plain"] = not r["has_expr"] and not r.get("has_cond") and bool(r["columns"])
        out.append(r)
    return out


def redundant_indices(indices: list[dict]) -> list[dict]:
    """Indices made unnecessary by another index on the same table (pure; tested without a server)."""
    by_rel = defaultdict(list)
    for i in indices:
        if i["plain"] and not i["inactive"]:
            by_rel[i["rel"]].append(i)
    out, reported = [], set()
    for rel, idx in by_rel.items():
        for a in idx:
            if a["ctype"]:
                continue  # enforces a constraint: cannot be dropped on its own
            for b in idx:
                if a is b or b["name"] in reported or a["descending"] != b["descending"]:
                    continue
                n = len(a["columns"])
                if b["columns"][:n] != a["columns"] or n > len(b["columns"]):
                    continue
                same = n == len(b["columns"])
                if a["is_unique"] and not (same and b["is_unique"]):
                    continue  # its uniqueness is a rule the other index does not enforce
                if same and not b["ctype"] and a["is_unique"] == b["is_unique"] and a["name"] < b["name"]:
                    continue  # two identical user indices: report the second one only
                out.append(lint_finding(
                    "redundant_index", "index", a["name"], parent=rel, link=("indices", a["name"]),
                    params={"columns": ", ".join(a["columns"]), "other": b["name"],
                            "other_columns": ", ".join(b["columns"]), "same": same,
                            "constraint": b["cname"] or ""},
                    fix=f"DROP INDEX {K.qi(a['name'])};"))
                reported.add(a["name"])
                break
    return out


def _column_types(cat: Catalog) -> dict[tuple[str, str], dict]:
    rows = cat.rows(
        "SELECT TRIM(rf.RDB$RELATION_NAME) AS rel, TRIM(rf.RDB$FIELD_NAME) AS col, TRIM(rf.RDB$FIELD_SOURCE) AS src, "
        "f.RDB$FIELD_TYPE AS ftype, f.RDB$FIELD_SUB_TYPE AS subtype, f.RDB$FIELD_LENGTH AS flen, "
        "f.RDB$FIELD_PRECISION AS fprec, f.RDB$FIELD_SCALE AS fscale, f.RDB$CHARACTER_LENGTH AS clen, "
        "f.RDB$SEGMENT_LENGTH AS seglen, f.RDB$CHARACTER_SET_ID AS csid, f.RDB$COMPUTED_BLR AS computed, "
        "TRIM(cs.RDB$CHARACTER_SET_NAME) AS charset, CASE WHEN r.RDB$VIEW_BLR IS NULL THEN 0 ELSE 1 END AS is_view "
        "FROM RDB$RELATION_FIELDS rf JOIN RDB$RELATIONS r ON r.RDB$RELATION_NAME = rf.RDB$RELATION_NAME "
        "JOIN RDB$FIELDS f ON f.RDB$FIELD_NAME = rf.RDB$FIELD_SOURCE "
        "LEFT JOIN RDB$CHARACTER_SETS cs ON cs.RDB$CHARACTER_SET_ID = f.RDB$CHARACTER_SET_ID "
        "WHERE COALESCE(r.RDB$SYSTEM_FLAG, 0) = 0")
    dcs = cat.default_charset
    for r in rows:
        r["type"] = format_type(r["ftype"], r["subtype"], r["flen"], r["fprec"], r["fscale"], r["clen"],
                                r["seglen"], r["charset"], dcs)
        r["domain"] = r["src"] if r["src"] and not r["src"].startswith("RDB$") else None
    return {(r["rel"], r["col"]): r for r in rows}


def _type_key(c: dict) -> tuple:
    # what must match for a foreign key column: the type, its size and scale, and the character set
    text = c["ftype"] in (14, 37)
    return (c["ftype"], c["subtype"] if not text else None, c["fscale"],
            c["clen"] if text else c["flen"], c["csid"] if text else None)


def fk_type_mismatch(cat: Catalog, cols: dict[tuple[str, str], dict]) -> list[dict]:
    fks = cat.rows(
        "SELECT TRIM(rc.RDB$CONSTRAINT_NAME) AS name, TRIM(rc.RDB$RELATION_NAME) AS rel, TRIM(rc.RDB$INDEX_NAME) AS idx, "
        "TRIM(uq.RDB$RELATION_NAME) AS ref_rel, TRIM(uq.RDB$INDEX_NAME) AS ref_idx "
        "FROM RDB$RELATION_CONSTRAINTS rc JOIN RDB$REF_CONSTRAINTS ref ON ref.RDB$CONSTRAINT_NAME = rc.RDB$CONSTRAINT_NAME "
        "JOIN RDB$RELATION_CONSTRAINTS uq ON uq.RDB$CONSTRAINT_NAME = ref.RDB$CONST_NAME_UQ "
        "WHERE rc.RDB$CONSTRAINT_TYPE = 'FOREIGN KEY'")
    out = []
    for fk in fks:
        mine, theirs = cat.index_segments(fk["idx"]), cat.index_segments(fk["ref_idx"])
        for a, b in zip(mine, theirs, strict=False):
            ca, cb = cols.get((fk["rel"], a)), cols.get((fk["ref_rel"], b))
            if not ca or not cb or _type_key(ca) == _type_key(cb):
                continue
            target = f"DOMAIN {K.qi(ca['domain'])}" if ca["domain"] else None
            fix = (f"ALTER DOMAIN {K.qi(ca['domain'])} TYPE {cb['type']};" if target else
                   f"ALTER TABLE {K.qi(fk['rel'])} ALTER COLUMN {K.qi(a)} TYPE {cb['type']};")
            out.append(lint_finding(
                "fk_type_mismatch", "column", a, parent=fk["rel"], link=("tables", fk["rel"]),
                params={"constraint": fk["name"], "type": ca["type"], "ref": f"{fk['ref_rel']}.{b}",
                        "ref_type": cb["type"], "domain": ca["domain"] or ""},
                fix=fix))
    return out


def char_columns(cols: dict[tuple[str, str], dict]) -> list[dict]:
    out = []
    for (rel, col), c in sorted(cols.items()):
        if c["is_view"] or c["computed"] is not None or c["ftype"] != 14 or c["csid"] == OCTETS:
            continue
        n = c["clen"] or c["flen"] or 0
        if n < CHAR_MIN:
            continue
        vtype = c["type"].replace("CHAR(", "VARCHAR(", 1)
        fix = (f"ALTER DOMAIN {K.qi(c['domain'])} TYPE {vtype};" if c["domain"] else
               f"ALTER TABLE {K.qi(rel)} ALTER COLUMN {K.qi(col)} TYPE {vtype};")
        fix += f"\nUPDATE {K.qi(rel)} SET {K.qi(col)} = TRIM(TRAILING FROM {K.qi(col)});  -- the padding stays until then"
        out.append(lint_finding("char_column", "column", col, parent=rel, link=("tables", rel),
                                params={"type": c["type"], "length": n, "domain": c["domain"] or ""}, fix=fix))
    return out


def _first_reserved(name: str) -> str | None:
    for v in K.VERSIONS:
        if name in K.reserved(v):
            return v
    return None


def names(cat: Catalog, version: str) -> list[dict]:
    """``reserved_word`` and ``quoted_name`` findings for every user object name."""
    ctx = Ctx(cat=cat, source=version, target=K.VERSIONS[-1], facts={})
    out = []
    for o in _named_objects(ctx):
        kind, name = o["kind"], o["name"]
        if kind == "user":
            continue
        link = o["link"] if o["link"] else None
        since = _first_reserved(name)
        if since:
            now = float(since) <= float(version)
            out.append(lint_finding(
                "reserved_word", kind, name, parent=o["parent"], link=link,
                severity="info" if now else "warning",
                params={"since": since, "now": now}, fix=None if now else _rename_hint(o)))
        elif not _PLAIN.match(name):
            out.append(lint_finding("quoted_name", kind, name, parent=o["parent"], link=link,
                                    params={"upper": name.upper() if _PLAIN.match(name.upper()) else ""},
                                    fix=_rename_hint(o)))
    return out


def _rename_hint(o: dict) -> str | None:
    q = K.qi(o["name"])
    new = K.qi(re.sub(r"[^A-Z0-9_$]", "_", o["name"].upper()) if o["name"].upper() not in K.ALL_RESERVED
               else o["name"].upper() + "_")
    if o["kind"] == "column" and o["link"] and o["link"][0] == "tables":
        return f"ALTER TABLE {K.qi(o['parent'])} ALTER COLUMN {q} TO {new};"
    if o["kind"] == "domain":
        return f"ALTER DOMAIN {q} TO {new};"
    return None


# ====================================================================== running
def lint(cat: Catalog, *, rules: set[str] | None = None, table: str | None = None) -> dict[str, Any]:
    """Run the rules (all by default); with ``table``, only findings on that table and its columns,
    indices, constraints and triggers."""
    wanted = set(RULES) if not rules else set(rules) & set(RULES)
    version = K.version_key(cat.engine_version or "3")
    findings: list[dict] = []
    errors: list[dict] = []

    def run(rule_ids: set[str], fn) -> None:
        if not wanted & rule_ids:
            return
        try:
            findings.extend(f for f in fn() if f["rule"] in wanted)
        except Exception as exc:  # noqa: BLE001 - one broken rule must not hide the others
            try:
                cat.conn.rollback()
            except Exception:  # noqa: BLE001
                pass
            errors.append({"rules": sorted(rule_ids), "error": " ".join(str(exc).split())})

    cols: dict[tuple[str, str], dict] = {}

    def load_cols() -> dict:
        if not cols:
            cols.update(_column_types(cat))
        return cols

    run({"no_primary_key"}, lambda: no_primary_key(cat))
    run({"redundant_index"}, lambda: redundant_indices(_indices(cat)))
    run({"fk_type_mismatch"}, lambda: fk_type_mismatch(cat, load_cols()))
    run({"char_column"}, lambda: char_columns(load_cols()))
    run({"reserved_word", "quoted_name"}, lambda: names(cat, version))
    if table:
        findings = [f for f in findings if f["parent"] == table or (f["kind"] == "table" and f["name"] == table)]
    order = {s: i for i, s in enumerate(SEVERITIES)}
    rule_order = {r: i for i, r in enumerate(RULES)}
    findings.sort(key=lambda f: (order[f["severity"]], rule_order[f["rule"]], f["parent"] or "", f["name"]))
    return {
        "version": version,
        "rules": [{"id": r, **RULES[r], "enabled": r in wanted} for r in RULES],
        "findings": findings,
        "counts": {s: sum(1 for f in findings if f["severity"] == s) for s in SEVERITIES},
        "by_rule": {r: sum(1 for f in findings if f["rule"] == r) for r in RULES},
        "errors": errors,
        "script": "\n".join(f["fix"] for f in findings if f["fix"] and f["rule"] != "no_primary_key"),
    }
