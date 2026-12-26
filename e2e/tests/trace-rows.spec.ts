import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { FB, shot, treeRow } from "./fixtures";

/**
 * Roadmap 2.7: trace, one row per statement. A statement's start and finish events are one row, shown as
 * running until it finishes - here a SELECT whose cursor stays open until its query session is closed.
 * The checkbox switches back to every event on its own row. (backend/tests/test_trace_rows.py covers the
 * pairing: procedures, triggers, recursion, failed statements, a FINISH without START, the cap.)
 */
test.describe.configure({ mode: "serial" });

const SERVER = `E2E TraceRows ${Date.now().toString(36)}`;
const MARK = `TRW${Date.now().toString(36).toUpperCase()}`;
let page: Page;
let serverId = "";
let dbId = "";
let traceId = "";
let qs = "";

test.beforeAll(async ({ browser, request }) => {
  serverId = (await (await request.post("/api/servers", {
    data: { name: SERVER, host: FB.host, port: FB.port, user: FB.user, password: FB.password },
  })).json()).id;
  const db = await request.post(`/api/servers/${serverId}/databases/create`, {
    data: { name: "trdb", path: `${FB.dir}/fbadmin_e2etr_${Date.now().toString(36)}.fdb` },
  });
  expect(db.status(), await db.text()).toBe(201);
  dbId = (await db.json()).id;
  const tr = await request.post(`/api/servers/${serverId}/trace/sessions`, { data: { template: "all_statements", database_id: dbId } });
  expect(tr.status(), await tr.text()).toBe(201);
  traceId = (await tr.json()).id;
  qs = (await (await request.post("/api/query/sessions", { data: { server_id: serverId, database_id: dbId } })).json()).session_id;
  const r = await (await request.post(`/api/query/sessions/${qs}/execute`, {
    data: { sql: `SELECT a.RDB$RELATION_ID AS ${MARK} FROM RDB$RELATIONS a CROSS JOIN RDB$RELATIONS b`, max_rows: 5 },
  })).json();
  expect(r.error).toBeNull();
  expect(r.cursor_open).toBe(true);
  page = await (await browser.newContext({ viewport: { width: 1600, height: 900 } })).newPage();
  await page.goto("/");
});

test.afterAll(async ({ request }) => {
  await page?.context().close();
  if (qs) await request.delete(`/api/query/sessions/${qs}`);
  await request.post(`/api/servers/${serverId}/trace/sessions/${traceId}/stop`);
  await request.delete(`/api/servers/${serverId}/trace/sessions/${traceId}`);
  await request.post(`/api/servers/${serverId}/databases/${dbId}/drop`);
  await request.delete(`/api/servers/${serverId}`);
});

test("a statement is one row, running until it finishes", async ({ request }) => {
  await treeRow(page, SERVER).click({ button: "right" });
  const ctx = page.locator(".ctx").first();
  const target = page.locator(".ctx button[role=menuitem]", { hasText: "Trace sessions" }).first();
  if (!(await target.isVisible())) {
    for (const sub of await ctx.locator(":scope > .ctx-sub > button").all()) {
      await sub.click();
      if (await target.isVisible()) break;
    }
  }
  await target.click();
  const pane = page.locator(".tab-pane:not(.hidden)");
  await pane.locator(".history-item").first().click();
  const table = pane.getByRole("table", { name: "Statements" });
  await expect(pane.getByRole("checkbox", { name: "One row per statement" })).toBeChecked();
  const row = table.locator("tbody tr", { hasText: MARK });
  await expect(row).toHaveCount(1);
  await expect(row).toHaveAttribute("data-status", "running");
  await expect(row).toContainText("Statement");
  await expect(row.locator("td").nth(4)).toContainText("…"); // time so far, not a duration

  await pane.getByRole("combobox", { name: "Show" }).selectOption("running");
  await expect(table.locator("tbody tr", { hasText: MARK })).toHaveCount(1);
  const axe = await new AxeBuilder({ page }).include(".tab-pane:not(.hidden)").analyze();
  expect(axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html.slice(0, 160)).join(" | ")}`)).toEqual([]);
  // a live list: the running statement's milliseconds and the event times change the column widths
  await shot(page, "trace-rows-running", { dynamic: [".tab-pane:not(.hidden) .trace-list"] });

  expect((await request.delete(`/api/query/sessions/${qs}`)).ok()).toBe(true); // closes the cursor
  qs = "";
  await expect(table.locator("tbody tr", { hasText: MARK })).toHaveCount(0); // no longer running
  await pane.getByRole("combobox", { name: "Show" }).selectOption("");
  await expect(row).toHaveCount(1); // still one row
  await expect(row).toHaveAttribute("data-status", "finished");
  await expect(row.locator("td").nth(4)).not.toContainText("…");
  await row.click();
  const detail = pane.locator(".trace-detail");
  await expect(detail.getByRole("heading", { name: "Start event" })).toBeVisible();
  await expect(detail.getByRole("heading", { name: "Finish event" })).toBeVisible();
  await expect(detail).toContainText("PLAN");

  // every event on its own row: the START and the FINISH
  await pane.getByRole("checkbox", { name: "One row per statement" }).uncheck();
  const events = pane.locator("table tbody tr", { hasText: MARK });
  await expect(events).toHaveCount(2);
  await expect(events.first()).toContainText("EXECUTE_STATEMENT_START");
  await expect(events.last()).toContainText("EXECUTE_STATEMENT_FINISH");
  await pane.getByRole("checkbox", { name: "One row per statement" }).check(); // the default again (remembered)
  await expect(table.locator("tbody tr", { hasText: MARK })).toHaveCount(1);
});
