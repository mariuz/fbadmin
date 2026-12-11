// Unit tests of the REST client and the results page: `npm test` (node --test, no VS Code needed).
// With FBADMIN_TEST_URL (an fbadmin in desktop mode with a database registered), the client is also
// run against it: tree data, DDL, a script with results and an error position.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FbadminClient, FbadminError, errorLocation, productionConfirm, type ScriptResult } from "../src/client.ts";
import { cell, esc, renderResults } from "../src/results.ts";

function fakeFetch(handler: (url: string, init: RequestInit) => { status: number; body?: unknown }) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = handler(url, init);
    const text = r.body === undefined ? "" : typeof r.body === "string" ? r.body : JSON.stringify(r.body);
    return new Response(r.status === 204 ? null : text, { status: r.status });
  }) as unknown as typeof fetch;
  return { f, calls };
}

test("URL, token and errors", async () => {
  assert.throws(() => new FbadminClient("localhost:5050"), /must start with http/);
  const { f, calls } = fakeFetch((url) => url.endsWith("/api/servers") ? { status: 200, body: [] }
    : { status: 401, body: { detail: "Login required", code: "auth_required" } });
  const c = new FbadminClient("https://fb.example.com/", "tok", f);
  assert.equal(c.base, "https://fb.example.com");
  assert.deepEqual(await c.servers(), []);
  const h = calls[0].init.headers as Record<string, string>;
  assert.equal(h.Authorization, "Bearer tok");
  await assert.rejects(c.version(), (e: unknown) => e instanceof FbadminError && e.status === 401 && /check the API token/.test(e.message));
  const anon = new FbadminClient("http://x", undefined, fakeFetch(() => ({ status: 401, body: { detail: "Login required" } })).f);
  await assert.rejects(anon.servers(), /server mode: set an API token/);
  const html = new FbadminClient("http://x", undefined, fakeFetch(() => ({ status: 200, body: "<html>" })).f);
  await assert.rejects(html.servers(), /is this an fbadmin server/);
  const down = new FbadminClient("http://x", undefined, (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch);
  await assert.rejects(down.servers(), /Cannot reach fbadmin at http:\/\/x: fetch failed/);
});

test("production guard: the refusal is readable and the confirmation is sent", async () => {
  const refusal = { code: "production_confirm", detail: "sales is tagged production", database_id: "d1", database: "sales",
    ddl: 0, dml: 1, statements: ["insert into t values (1)"] };
  const { f, calls } = fakeFetch((_url, init) => {
    const h = init.headers as Record<string, string>;
    return h["X-Fbadmin-Confirm-Production"] === "d1"
      ? { status: 200, body: { results: [], error: null, elapsed_ms: 1, transaction_open: false } }
      : { status: 409, body: refusal };
  });
  const c = new FbadminClient("http://x", undefined, f);
  const opts = { autocommit: true, maxRows: 10 };
  let err: unknown;
  await c.execute("s1", "insert into t values (1)", opts).catch((e) => { err = e; });
  const pc = productionConfirm(err);
  assert.deepEqual(pc, refusal);
  assert.equal(productionConfirm(new FbadminError("x", 409, "disconnected", {})), null);
  assert.equal((await c.execute("s1", "insert into t values (1)", { ...opts, confirmProduction: pc!.database_id })).error, null);
  assert.equal(calls.length, 2);
});

test("sessions, schema header and encoding", async () => {
  const { f, calls } = fakeFetch((url, init) => {
    if (url.endsWith("/api/query/sessions")) return { status: 201, body: { session_id: "s1" } };
    if (init.method === "DELETE") return { status: 204 };
    return { status: 200, body: { results: [], error: null, elapsed_ms: 1, transaction_open: false } };
  });
  const c = new FbadminClient("http://h", undefined, f);
  assert.equal(await c.openSession("a b", "d"), "s1");
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { server_id: "a b", database_id: "d" });
  await c.execute("s1", "select 1 from rdb$database", { autocommit: false, maxRows: 10 });
  assert.deepEqual(JSON.parse(String(calls[1].init.body)), { sql: "select 1 from rdb$database", autocommit: false, max_rows: 10, keep_cursor: false });
  await c.object("s", "d", "tables", "Mixed Name", "SALES");
  assert.equal(calls[2].url, "http://h/api/servers/s/databases/d/objects/tables/Mixed%20Name");
  assert.equal((calls[2].init.headers as Record<string, string>)["X-Fbadmin-Schema"], "SALES");
  await c.closeSession("s1");
  assert.equal(calls[3].init.method, "DELETE");
});

test("error location in the document", () => {
  const err = { message: "Token unknown", index: 1, line: 3, sql: "x", position: { line: 3, column: 8 } };
  assert.deepEqual(errorLocation(err, 10, 4), { line: 12, character: 7 });
  assert.deepEqual(errorLocation({ ...err, position: { line: 1, column: 8 } }, 10, 4), { line: 10, character: 11 });
  assert.deepEqual(errorLocation({ ...err, position: null }, 0, 0), { line: 2, character: 0 });
});

test("results page escapes values", () => {
  assert.equal(esc(`<b a="1">&'`), "&lt;b a=&quot;1&quot;&gt;&amp;&#39;");
  assert.deepEqual(cell(null), { text: "NULL", cls: "null" });
  assert.deepEqual(cell(5), { text: "5", cls: "num" });
  assert.equal(cell("x".repeat(600)).text.length, 501);
  const res: ScriptResult = {
    results: [
      { index: 0, line: 1, sql: "select '<script>' from t", kind: "select", columns: [{ name: "A<", type: "VARCHAR(8)" }],
        rows: [["<script>alert(1)</script>"], [null]], truncated: true, elapsed_ms: 1.25 },
      { index: 1, line: 2, sql: "update t set a = 1", kind: "command", row_count: 3, elapsed_ms: 0.5 },
    ],
    error: { message: "boom <x>", index: 2, line: 3, sql: "bad" }, elapsed_ms: 2, transaction_open: true,
  };
  const html = renderResults(res, "srv / db");
  assert.ok(!html.includes("<script>"));
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;") && html.includes("A&lt;"));
  assert.ok(html.includes("2 row(s) (the first 2; more not fetched)") && html.includes("3 row(s) affected"));
  assert.ok(html.includes("boom &lt;x&gt;") && html.includes("transaction is open"));
  assert.ok(html.includes("default-src 'none'"));
});

const LIVE = process.env.FBADMIN_TEST_URL;
test("against a running fbadmin", { skip: !LIVE && "set FBADMIN_TEST_URL" }, async () => {
  const c = new FbadminClient(LIVE!, process.env.FBADMIN_TEST_TOKEN);
  const servers = await c.servers();
  const srv = servers.find((s) => s.databases.length)!;
  assert.ok(srv, "a server with a database");
  const db = srv.databases[0];
  const s = await c.openSession(srv.id, db.id);
  try {
    let r = await c.execute(s, "CREATE TABLE VSC_T (ID INTEGER NOT NULL PRIMARY KEY, NAME VARCHAR(20));\n"
      + "INSERT INTO VSC_T VALUES (1, 'one');\nINSERT INTO VSC_T VALUES (2, NULL);", { autocommit: true, maxRows: 10 });
    assert.equal(r.error, null);
    r = await c.execute(s, "SELECT ID, NAME FROM VSC_T ORDER BY ID", { autocommit: true, maxRows: 1 });
    assert.deepEqual(r.results[0].rows, [[1, "one"]]);
    assert.equal(r.results[0].truncated, true);
    r = await c.execute(s, "SELECT 1 FROM RDB$DATABASE;\nSELECT NOPE FROM VSC_T;", { autocommit: true, maxRows: 10 });
    assert.ok(r.error && /NOPE/.test(r.error.message));
    assert.deepEqual(errorLocation(r.error!, 0, 0).line, 1);
    const info = await c.info(srv.id, db.id);
    assert.ok(info.counts.tables >= 1);
    const tables = await c.objects(srv.id, db.id, "tables");
    const t = tables.find((x) => x.name === "VSC_T")!;
    const ddl = await c.object(srv.id, db.id, "tables", t.name, (t.schema as string) ?? null);
    assert.match(ddl.ddl, /CREATE TABLE "?(PUBLIC"?\."?)?VSC_T/);
    r = await c.execute(s, "INSERT INTO VSC_T VALUES (3, 'three')", { autocommit: false, maxRows: 10 });
    assert.equal(r.transaction_open, true);
    await c.rollback(s);
    r = await c.execute(s, "SELECT COUNT(*) FROM VSC_T", { autocommit: true, maxRows: 10 });
    assert.deepEqual(r.results[0].rows, [[2]]);
    await c.execute(s, "DROP TABLE VSC_T", { autocommit: true, maxRows: 10 });
  } finally {
    await c.closeSession(s);
  }
});
