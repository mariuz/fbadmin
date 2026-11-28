import { test } from "node:test";
import assert from "node:assert/strict";
import { formatBlock, toInList } from "../src/components/gridCopy.ts";
import { block, cellCount, cells, clickCell, clickColumn, clickRow, dragTo, isSelected, move, selectAll, single } from "../src/components/gridSelection.ts";

const cols = [{ name: "ARTIKELID", type: "INTEGER" }, { name: "NAME", type: "VARCHAR(40)" }, { name: "PRICE", type: "NUMERIC(9,2)" }] as any;
const rows = [[3, "Bolt", 1.5], [4, "O'Brien nut", null], [6, "Washer", 0.2], [9, "Bolt", 1.5]];

test("selection: click, shift, ctrl, drag, rows, columns, all, keys", () => {
  let s = clickCell(null, [0, 0], {});
  s = clickCell(s, [2, 1], { shift: true });
  assert.equal(cellCount(s, 4), 6);
  s = clickCell(s, [3, 2], { ctrl: true });
  assert.ok(isSelected(s, [3, 2]) && isSelected(s, [1, 1]) && !isSelected(s, [3, 0]));
  s = clickCell(s, [3, 2], { ctrl: true }); // toggled off again
  assert.ok(!isSelected(s, [3, 2]));
  s = dragTo(single([1, 0]), [2, 2]);
  assert.deepEqual(block(s, 4), { rows: [1, 2], cols: [0, 1, 2] });
  s = clickRow(null, 1, 3, {});
  s = clickRow(s, 3, 3, { shift: true });
  assert.deepEqual(block(s, 4).rows, [1, 2, 3]);
  assert.equal(cellCount(clickColumn(null, 1, 4, {}), 4), 4);
  assert.equal(cellCount(selectAll(4, 3), 4), 12);
  s = move(single([0, 0]), 1, 1, 4, 3, true);
  assert.equal(cellCount(s, 4), 4);
  assert.deepEqual(move(single([3, 2]), 1, 1, 4, 3, false).active, [3, 2]); // clamped
  assert.deepEqual(cells(clickCell(single([1, 1]), [0, 0], { ctrl: true }), 4), [[0, 0], [1, 1]]);
});

test("copy formats of a block", () => {
  const b = { rows: [0, 1], cols: [0, 1] };
  assert.equal(formatBlock("tsv", cols, rows, b), "3\tBolt\n4\tO'Brien nut");
  assert.equal(formatBlock("tsv-headers", cols, rows, b), "ARTIKELID\tNAME\n3\tBolt\n4\tO'Brien nut");
  assert.equal(formatBlock("insert", cols, rows, b, "ARTIKEL"),
    "INSERT INTO ARTIKEL (ARTIKELID, NAME) VALUES (3, 'Bolt');\nINSERT INTO ARTIKEL (ARTIKELID, NAME) VALUES (4, 'O''Brien nut');\n");
  assert.equal(formatBlock("update", cols, rows, { rows: [1], cols: [0, 2] }, "ARTIKEL"), "UPDATE ARTIKEL SET PRICE = NULL WHERE ARTIKELID = 4;\n");
  assert.equal(formatBlock("upsert", cols, rows, { rows: [0], cols: [0, 1] }, "select 1"),
    "UPDATE OR INSERT INTO TABLE_NAME (ARTIKELID, NAME) VALUES (3, 'Bolt') MATCHING (ARTIKELID);\n");
  assert.equal(formatBlock("markdown", cols, rows, { rows: [1], cols: [1, 2] }), "| NAME | PRICE |\n| --- | ---: |\n| O'Brien nut | NULL |\n");
  assert.deepEqual(JSON.parse(formatBlock("json", cols, rows, { rows: [0], cols: [0, 1] })), [{ ARTIKELID: 3, NAME: "Bolt" }]);
  assert.equal(formatBlock("csv", cols, rows, { rows: [0], cols: [1] }), "NAME\nBolt");
});

test("IN list: in order, each once, no NULL, quoted strings", () => {
  assert.equal(formatBlock("in", cols, rows, { rows: [0, 1, 2, 3], cols: [0] }), "(3, 4, 6, 9)");
  assert.equal(formatBlock("in", cols, rows, { rows: [0, 1, 2, 3], cols: [1] }), "('Bolt', 'O''Brien nut', 'Washer')");
  assert.equal(toInList([{ v: null, type: "INTEGER" }, { v: 1.5, type: "NUMERIC" }, { v: 1.5, type: "NUMERIC" }]), "(1.5)");
});
