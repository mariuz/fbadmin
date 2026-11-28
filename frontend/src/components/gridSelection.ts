/**
 * Spreadsheet-style selection in the result grid (issue #14): cells, ranges, rows, columns, everything.
 *
 * Positions are in the grid's current order (after sorting and filtering). A selection is a list of rectangles;
 * ``active`` is the cell with the focus (arrow keys move it), ``anchor`` the start of the range Shift extends.
 * Pure functions: the grid keeps the state, the tests drive these directly.
 */

export type Cell = [row: number, col: number];
export interface Range { r1: number; c1: number; r2: number; c2: number }
export interface Selection { ranges: Range[]; active: Cell; anchor: Cell }

const norm = (a: Cell, b: Cell): Range => ({
  r1: Math.min(a[0], b[0]), r2: Math.max(a[0], b[0]), c1: Math.min(a[1], b[1]), c2: Math.max(a[1], b[1]),
});

export const single = (cell: Cell): Selection => ({ ranges: [norm(cell, cell)], active: cell, anchor: cell });

/** Click (plain, Shift, Ctrl/Cmd) on a cell. */
export function clickCell(sel: Selection | null, cell: Cell, mods: { shift?: boolean; ctrl?: boolean }): Selection {
  if (mods.shift && sel) {
    // replace the last range with anchor..cell
    return { ranges: [...sel.ranges.slice(0, -1), norm(sel.anchor, cell)], active: cell, anchor: sel.anchor };
  }
  if (mods.ctrl && sel) {
    if (isSelected(sel, cell) && sel.ranges.length > 1) {
      const rest = sel.ranges.filter((r) => !(r.r1 === cell[0] && r.r2 === cell[0] && r.c1 === cell[1] && r.c2 === cell[1]));
      if (rest.length !== sel.ranges.length) return { ranges: rest, active: sel.active, anchor: sel.anchor };
    }
    return { ranges: [...sel.ranges, norm(cell, cell)], active: cell, anchor: cell };
  }
  return single(cell);
}

/** Dragging from the anchor to ``cell``. */
export function dragTo(sel: Selection, cell: Cell): Selection {
  return { ranges: [...sel.ranges.slice(0, -1), norm(sel.anchor, cell)], active: cell, anchor: sel.anchor };
}

/** Click on a row number: the whole row (Shift: rows from the anchor's row; Ctrl: add the row). */
export function clickRow(sel: Selection | null, row: number, cols: number, mods: { shift?: boolean; ctrl?: boolean }): Selection {
  const last = Math.max(0, cols - 1);
  if (mods.shift && sel) {
    return { ranges: [...sel.ranges.slice(0, -1), norm([sel.anchor[0], 0], [row, last])], active: [row, 0], anchor: sel.anchor };
  }
  const range = norm([row, 0], [row, last]);
  if (mods.ctrl && sel) return { ranges: [...sel.ranges, range], active: [row, 0], anchor: [row, 0] };
  return { ranges: [range], active: [row, 0], anchor: [row, 0] };
}

/** A whole column (Alt+click on its header, or the context menu); Shift / Ctrl like rows. */
export function clickColumn(sel: Selection | null, col: number, rows: number, mods: { shift?: boolean; ctrl?: boolean }): Selection {
  const last = Math.max(0, rows - 1);
  if (mods.shift && sel) {
    return { ranges: [...sel.ranges.slice(0, -1), norm([0, sel.anchor[1]], [last, col])], active: [0, col], anchor: sel.anchor };
  }
  const range = norm([0, col], [last, col]);
  if (mods.ctrl && sel) return { ranges: [...sel.ranges, range], active: [0, col], anchor: [0, col] };
  return { ranges: [range], active: [0, col], anchor: [0, col] };
}

export const selectAll = (rows: number, cols: number): Selection =>
  ({ ranges: [norm([0, 0], [Math.max(0, rows - 1), Math.max(0, cols - 1)])], active: [0, 0], anchor: [0, 0] });

/** Arrow keys: move the active cell, or with Shift extend the range from the anchor. */
export function move(sel: Selection, dr: number, dc: number, rows: number, cols: number, extend: boolean): Selection {
  const r = Math.min(rows - 1, Math.max(0, sel.active[0] + dr));
  const c = Math.min(cols - 1, Math.max(0, sel.active[1] + dc));
  if (extend) return { ranges: [...sel.ranges.slice(0, -1), norm(sel.anchor, [r, c])], active: [r, c], anchor: sel.anchor };
  return single([r, c]);
}

export function isSelected(sel: Selection | null, [r, c]: Cell): boolean {
  return !!sel && sel.ranges.some((g) => r >= g.r1 && r <= g.r2 && c >= g.c1 && c <= g.c2);
}

/** True when the whole row is selected (row numbers are highlighted). */
export function isRowSelected(sel: Selection | null, row: number, cols: number): boolean {
  return !!sel && sel.ranges.some((g) => row >= g.r1 && row <= g.r2 && g.c1 === 0 && g.c2 >= cols - 1);
}

/** The selected cells, row by row and left to right, each once (rows clipped to ``rows``). */
export function cells(sel: Selection | null, rows: number): Cell[] {
  if (!sel) return [];
  const seen = new Set<string>();
  const out: Cell[] = [];
  for (const g of sel.ranges) {
    for (let r = g.r1; r <= Math.min(g.r2, rows - 1); r++) {
      for (let c = g.c1; c <= g.c2; c++) {
        const k = `${r}:${c}`;
        if (!seen.has(k)) { seen.add(k); out.push([r, c]); }
      }
    }
  }
  return out.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
}

export const cellCount = (sel: Selection | null, rows: number) => cells(sel, rows).length;

/** The rows and columns the selection touches (sorted): the block the copy formats use. */
export function block(sel: Selection | null, rows: number): { rows: number[]; cols: number[] } {
  const cs = cells(sel, rows);
  return {
    rows: [...new Set(cs.map((c) => c[0]))].sort((a, b) => a - b),
    cols: [...new Set(cs.map((c) => c[1]))].sort((a, b) => a - b),
  };
}
