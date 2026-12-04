// Unit tests of the result-grid pivot: `npm test`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_PIVOT_COLUMNS, defaultPivot, pivot, pivotTsv, sortKeys } from "../src/features/pivot/pivot.ts";
import type { ColumnLike } from "../src/features/charts/shape.ts";

const L = { nullLabel: "(null)", otherLabel: "Other" };
const cols: ColumnLike[] = [
  { name: "CITY", type: "VARCHAR(30)" }, { name: "KIND", type: "VARCHAR(5)" }, { name: "AMOUNT", type: "NUMERIC(12,2)" },
];
const rows: unknown[][] = [
  ["Rome", "a", "10.5"], ["Oslo", "b", "-4"], ["Rome", "b", "5"], ["Rome", "a", "1"], [null, "a", "7"], ["Oslo", null, "x"],
];

test("sum by city × kind with totals", () => {
  const pt = pivot(cols, rows, { rows: [0], col: 1, value: 2, agg: "sum" }, L);
  assert.deepEqual(pt.colKeys, ["a", "b", "(null)"]);
  assert.deepEqual(pt.rowKeys, [["Oslo"], ["Rome"], ["(null)"]]);
  assert.deepEqual(pt.cells, [[null, -4, null], [11.5, 5, null], [7, null, null]]);
  assert.deepEqual(pt.rowTotals, [-4, 16.5, 7]);
  assert.deepEqual(pt.colTotals, [18.5, 1, null]);
  assert.equal(pt.grand, 19.5);
  assert.equal(pt.skipped, 1); // "x" is not a number
});

test("count, avg, min, max and no column field", () => {
  assert.deepEqual(pivot(cols, rows, { rows: [0], col: null, value: null, agg: "sum" }, L).rowTotals, [2, 3, 1]);
  assert.deepEqual(pivot(cols, rows, { rows: [0], col: null, value: 2, agg: "avg" }, L).rowTotals, [-4, 16.5 / 3, 7]);
  const mm = pivot(cols, rows, { rows: [1], col: null, value: 2, agg: "max" }, L);
  assert.deepEqual(mm.rowKeys, [["a"], ["b"], ["(null)"]]);
  assert.deepEqual(mm.rowTotals, [10.5, 5, null]);
  assert.equal(pivot(cols, rows, { rows: [1], col: null, value: 2, agg: "min" }, L).grand, -4);
});

test("two row fields are ordered field by field", () => {
  const pt = pivot(cols, rows, { rows: [0, 1], col: null, value: null, agg: "count" }, L);
  assert.deepEqual(pt.rowKeys, [["Oslo", "b"], ["Oslo", "(null)"], ["Rome", "a"], ["Rome", "b"], ["(null)", "a"]]);
  assert.deepEqual(pt.rowTotals, [1, 1, 2, 1, 1]);
  const tsv = pivotTsv(pt, cols, { rows: [0, 1], col: null, value: null, agg: "count" }, "Total").split("\n");
  assert.equal(tsv[0], "CITY\tKIND\tTotal");
  assert.equal(tsv.at(-1), "Total\t\t6");
});

test("many column values are folded into Other", () => {
  const many = Array.from({ length: MAX_PIVOT_COLUMNS + 10 }, (_, i) => ["r", `k${i}`, i === 0 ? 50 : 1]);
  many.push(["r", "k0", 1]);
  const pt = pivot(cols, many, { rows: [0], col: 1, value: 2, agg: "sum" }, L);
  assert.equal(pt.colKeys.length, MAX_PIVOT_COLUMNS);
  assert.equal(pt.colKeys.at(-1), "Other");
  assert.equal(pt.folded, 11);
  assert.equal(pt.grand, 50 + MAX_PIVOT_COLUMNS + 10);
});

test("keys sort numbers numerically and nulls last", () => {
  assert.deepEqual(sortKeys(["10", "(null)", "b", "9", "a"], "(null)"), ["9", "10", "a", "b", "(null)"]);
  assert.deepEqual(defaultPivot(cols, [2]), { rows: [0], col: 1, value: 2, agg: "sum" });
  assert.deepEqual(defaultPivot([{ name: "N", type: "INTEGER" }], [0]), { rows: [0], col: null, value: null, agg: "count" });
});
