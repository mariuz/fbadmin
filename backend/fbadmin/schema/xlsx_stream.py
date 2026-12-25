"""A streaming XLSX writer: rows go out as zip chunks while they are fetched, so a result of millions of
rows is exported in constant memory and the download starts at once (roadmap 2.7).

openpyxl's write-only mode still writes the whole workbook to a file before it can be sent. An XLSX file is
a zip of XML parts; the zip module writes to a stream that cannot seek (with data descriptors), and the
parts can come in any order, so the sheets are written first and the workbook part, which lists them, last.

Excel's limits: 1,048,576 rows per sheet (the next rows go to "<name> (2)", ...), 32,767 characters per cell
(longer text is cut), no control characters in XML (removed), no dates before 1900 (written as text).
"""

from __future__ import annotations

import datetime as dt
import decimal
import re
import zipfile
from collections.abc import Iterable, Iterator, Sequence
from typing import Any
from xml.sax.saxutils import escape

from ..serialize import fb_temporal_text

MAX_ROWS = 1_048_576
MAX_CELL = 32_767
_CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]")
_EPOCH = dt.datetime(1899, 12, 30)
_FIRST_DAY = dt.date(1900, 3, 1)  # Excel's day numbers are wrong before (its 1900 leap year)
# cell styles (cellXfs): 0 normal, 1 header (bold), 2 date, 3 timestamp, 4 time
_DATE, _TS, _TIME = 2, 3, 4

_CONTENT_TYPES = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
{sheets}</Types>"""
_SHEET_TYPE = ('<Override PartName="/xl/worksheets/sheet{n}.xml" '
               'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>\n')
_ROOT_RELS = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>"""
_STYLES = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<numFmts count="3"><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd"/><numFmt numFmtId="165" formatCode="yyyy\\-mm\\-dd hh:mm:ss"/><numFmt numFmtId="166" formatCode="hh:mm:ss"/></numFmts>
<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>
<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>
<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="5"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="166" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>"""
_SHEET_HEAD = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
<sheetData>
"""
_SHEET_TAIL = "</sheetData>\n</worksheet>"


class _Sink:
    """The unseekable file the zip is written to: collects bytes until the generator takes them."""

    def __init__(self) -> None:
        self.parts: list[bytes] = []

    def write(self, b: bytes) -> int:
        self.parts.append(bytes(b))
        return len(b)

    def flush(self) -> None:
        pass

    def take(self) -> bytes:
        out = b"".join(self.parts)
        self.parts.clear()
        return out


def column_letters(n: int) -> list[str]:
    out = []
    for i in range(n):
        s, k = "", i + 1
        while k:
            k, r = divmod(k - 1, 26)
            s = chr(65 + r) + s
        out.append(s)
    return out


def _text(s: str) -> str:
    if len(s) > MAX_CELL:
        s = s[:MAX_CELL]
    return escape(_CONTROL.sub("", s))


def _cell(ref: str, v: Any, style: int = 0) -> str:
    """One <c> element (empty string for NULL)."""
    if v is None:
        return ""
    if isinstance(v, bool):
        return f'<c r="{ref}" t="b"><v>{int(v)}</v></c>'
    if isinstance(v, int):
        if abs(v) > 2**53:  # Excel's numbers are doubles: keep every digit as text
            return _str(ref, str(v), style)
        return f'<c r="{ref}"><v>{v}</v></c>'
    if isinstance(v, float):
        if v != v or v in (float("inf"), float("-inf")):
            return _str(ref, str(v), style)
        return f'<c r="{ref}"><v>{v!r}</v></c>'
    if isinstance(v, decimal.Decimal):
        f = float(v) if v.is_finite() else None
        if f is not None and decimal.Decimal(repr(f)) == v:  # a number only when the double is exact
            return f'<c r="{ref}"><v>{f!r}</v></c>'
        return _str(ref, str(v), style)
    if isinstance(v, dt.datetime):
        if v.tzinfo is not None or v.date() < _FIRST_DAY:  # Excel has no time zones and no dates before 1900
            return _str(ref, fb_temporal_text(v) if v.tzinfo else v.isoformat(sep=" "), style)
        d = v - _EPOCH
        return f'<c r="{ref}" s="{_TS}"><v>{d.days + d.seconds / 86400 + d.microseconds / 86_400_000_000!r}</v></c>'
    if isinstance(v, dt.date):
        if v < _FIRST_DAY:
            return _str(ref, v.isoformat(), style)
        return f'<c r="{ref}" s="{_DATE}"><v>{(v - _EPOCH.date()).days}</v></c>'
    if isinstance(v, dt.time):
        if v.tzinfo is not None:
            return _str(ref, fb_temporal_text(v), style)
        secs = v.hour * 3600 + v.minute * 60 + v.second + v.microsecond / 1_000_000
        return f'<c r="{ref}" s="{_TIME}"><v>{secs / 86400!r}</v></c>'
    if isinstance(v, (bytes, bytearray, memoryview)):
        return _str(ref, "0x" + bytes(v).hex().upper(), style)
    return _str(ref, str(v), style)


def _str(ref: str, s: str, style: int = 0) -> str:
    st = f' s="{style}"' if style else ""
    return f'<c r="{ref}" t="inlineStr"{st}><is><t xml:space="preserve">{_text(s)}</t></is></c>'


def sheet_title(name: str, n: int) -> str:
    base = re.sub(r"[\[\]:*?/\\]", "_", name).strip("'") or "Export"
    if n == 1:
        return base[:31]
    suffix = f" ({n})"
    return base[:31 - len(suffix)] + suffix


def stream_xlsx(columns: Sequence[str], batches: Iterable[Sequence[Sequence[Any]]], sheet: str = "Export",
                *, max_rows: int = MAX_ROWS, compresslevel: int = 3) -> Iterator[bytes]:
    """Yield the bytes of an XLSX workbook: ``columns`` as the (bold, frozen) header row of every sheet, then the
    rows of ``batches`` (lists of rows, e.g. ``cursor.fetchmany`` results). ``max_rows`` counts the header."""
    letters = column_letters(len(columns))
    header = "".join(_str(f"{c}1", n, 1) for c, n in zip(letters, columns, strict=True))
    sink = _Sink()
    zf = zipfile.ZipFile(sink, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=compresslevel)
    sheets: list[str] = []
    part = None
    row = 0

    def open_sheet():
        nonlocal part, row
        sheets.append(sheet_title(sheet, len(sheets) + 1))
        part = zf.open(f"xl/worksheets/sheet{len(sheets)}.xml", "w", force_zip64=True)
        part.write((_SHEET_HEAD + f'<row r="1">{header}</row>\n').encode())
        row = 1

    def close_sheet():
        part.write(_SHEET_TAIL.encode())
        part.close()

    open_sheet()
    for batch in batches:
        buf: list[str] = []
        for r in batch:
            if row >= max_rows:
                part.write("".join(buf).encode())
                buf = []
                close_sheet()
                open_sheet()
            row += 1
            cells = "".join(_cell(f"{c}{row}", v) for c, v in zip(letters, r, strict=True))
            buf.append(f'<row r="{row}">{cells}</row>\n')
        part.write("".join(buf).encode())
        out = sink.take()
        if out:
            yield out
    close_sheet()
    zf.writestr("[Content_Types].xml", _CONTENT_TYPES.format(
        sheets="".join(_SHEET_TYPE.format(n=i + 1) for i in range(len(sheets)))))
    zf.writestr("_rels/.rels", _ROOT_RELS)
    zf.writestr("xl/styles.xml", _STYLES)
    zf.writestr("xl/workbook.xml", (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>'
        + "".join(f'<sheet name="{escape(t, {chr(34): "&quot;"})}" sheetId="{i + 1}" r:id="rId{i + 1}"/>'
                  for i, t in enumerate(sheets))
        + "</sheets></workbook>"))
    zf.writestr("xl/_rels/workbook.xml.rels", (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        + "".join(f'<Relationship Id="rId{i + 1}" '
                  'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" '
                  f'Target="worksheets/sheet{i + 1}.xml"/>' for i in range(len(sheets)))
        + f'<Relationship Id="rId{len(sheets) + 1}" '
          'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
          "</Relationships>"))
    zf.close()
    yield sink.take()
