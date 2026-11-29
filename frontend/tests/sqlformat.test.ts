import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { formatScript, splitScript } from "../src/components/sqlFormat.ts";

const issue19 = readFileSync(new URL("./fixtures/issue19.sql", import.meta.url), "utf8");

test("names with $ are formatted (issue #19)", () => {
  assert.equal(
    formatScript("select r.rdb$relation_name, :x, ? from rdb$relations r where r.rdb$system_flag = 0"),
    "SELECT\n  r.rdb$relation_name,\n  :x,\n  ?\nFROM\n  rdb$relations r\nWHERE\n  r.rdb$system_flag = 0",
  );
});

test("SET TERM changes the terminator; PSQL modules are kept as written (issue #19)", () => {
  const parts = splitScript(issue19);
  assert.deepEqual(parts.map((p) => [p.kind, p.term]), [["set-term", ";"], ["psql", "^"], ["set-term", "^"]]);
  assert.deepEqual([parts[0].text, parts[2].text], ["^", ";"]);
  assert.equal(formatScript(issue19), issue19.trim().replace("set term ^;", "SET TERM ^ ;").replace("set term ;^", "SET TERM ; ^"));
  // formatting again changes nothing
  assert.equal(formatScript(formatScript(issue19)), formatScript(issue19));
});

test("the same block without SET TERM is one statement", () => {
  const body = issue19.replace(/^set term \^;\n/, "").replace(/\^\nset term ;\^\n$/, "");
  const script = `select 1 from rdb$database;\n${body};\nselect 2 from rdb$database;`;
  const parts = splitScript(script);
  assert.deepEqual(parts.map((p) => p.kind), ["statement", "psql", "statement"]);
  assert.equal(parts[1].text, body.trim());
  const out = formatScript(script);
  assert.ok(out.startsWith("SELECT\n  1\nFROM\n  rdb$database;\n\nexecute block ("));
  assert.ok(out.endsWith("end;\n\nSELECT\n  2\nFROM\n  rdb$database;"));
});

test("scripts: comments, strings with terminators, DDL without a body, no final terminator", () => {
  const script = [
    "-- first; not a terminator",
    "insert into t (a) values ('x;y') ;",
    "/* trigger off */ alter trigger TR inactive;",
    "create procedure P (A int) returns (B int) as declare C int; begin B = case when A > 0 then 1 else 2 end; suspend; end;",
    "set term !! ;",
    "create trigger TR2 for T before insert as begin new.ID = 1; end!!",
    "set term ; !!",
    "select 1 from rdb$database",
    "-- the end",
  ].join("\n");
  const parts = splitScript(script);
  assert.deepEqual(parts.map((p) => [p.kind, p.term]), [
    ["statement", ";"], ["psql", ";"], ["psql", ";"], ["set-term", ";"], ["psql", "!!"], ["set-term", "!!"], ["statement", ""],
  ]);
  assert.ok(parts[2].text.endsWith("suspend; end"));
  assert.ok(parts[6].text.endsWith("-- the end"));
  const out = formatScript(script);
  assert.ok(out.includes("VALUES\n  ('x;y');"));
  assert.ok(out.includes("SET TERM !! ;\ncreate trigger TR2 for T before insert as begin new.ID = 1; end!!\nSET TERM ; !!"));
  assert.equal(formatScript("select 1 from t"), "SELECT\n  1\nFROM\n  t");
  assert.equal(formatScript("-- only a comment"), "-- only a comment");
  assert.throws(() => formatScript("select (1 from t"));
});
