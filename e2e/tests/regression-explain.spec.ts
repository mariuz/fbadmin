import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { FB, expand, treeRow, shot } from "./fixtures";

/**
 * Roadmap 2.6: explain a regression. A statement that got slower after its index was made inactive: "Why
 * slower?…" in its regression detail shows when it changed, the index the plan lost, the timeline event,
 * the index state and the SQL that fixes it. (backend/tests/test_regression_explain.py covers the rest.)
 */
test.describe.configure({ mode: "serial" });

const SERVER = `E2E Regress ${Date.now().toString(36)}`;
let page: Page;
let serverId = "";
let dbId = "";

test.beforeAll(async ({ browser, request }) => {
  serverId = (await (await request.post("/api/servers", {
    data: { name: SERVER, host: FB.host, port: FB.port, user: FB.user, password: FB.password },
  })).json()).id;
  const path = `${FB.dir}/fbadmin_e2erx_${Date.now().toString(36)}.fdb`;
  const db = await request.post(`/api/servers/${serverId}/databases/create`, { data: { name: "orders", path } });
  expect(db.status(), await db.text()).toBe(201);
  dbId = (await db.json()).id;
  expect((await request.put(`/api/servers/${serverId}/databases/${dbId}/monitoring/history/tracking`, { data: { enabled: true } })).ok()).toBe(true);
  execFileSync(process.env.FBADMIN_PYTHON ?? "python3",
    [resolve(__dirname, "../seed/regression.py"), serverId, dbId, path, FB.host, String(FB.port), FB.user, FB.password],
    { cwd: resolve(__dirname, "../../backend"), env: { ...process.env, FBADMIN_DATA_DIR: process.env.E2E_DATA_DIR! }, stdio: "pipe" });
  page = await (await browser.newContext()).newPage();
  await page.goto("/");
});

test.afterAll(async ({ request }) => {
  await page?.context().close();
  await request.put(`/api/servers/${serverId}/databases/${dbId}/monitoring/history/tracking`, { data: { enabled: false } });
  await request.post(`/api/servers/${serverId}/databases/${dbId}/drop`);
  await request.delete(`/api/servers/${serverId}`);
});

test("why a statement got slower, and the fix", async () => {
  await expand(page, SERVER);
  await treeRow(page, "orders").click({ button: "right" });
  const ctx = page.locator(".ctx").first();
  const target = page.locator(".ctx button[role=menuitem]", { hasText: "Query regressions…" }).first();
  if (!(await target.isVisible())) {
    for (const sub of await ctx.locator(":scope > .ctx-sub > button").all()) {
      await sub.click();
      if (await target.isVisible()) break;
    }
  }
  await target.click();
  let pane = page.locator(".tab-pane:not(.hidden)");
  await pane.getByRole("row", { name: /select o.id,o.total/ }).click();
  await pane.getByRole("button", { name: "Why slower?…" }).click();
  pane = page.locator(".tab-pane:not(.hidden)");
  await expect(pane.getByRole("heading", { name: "Why did it get slower?" })).toBeVisible();
  const causes = pane.locator(".rx-causes > li");
  await expect(causes.first()).toContainText("The baseline plan used index IX_ORDERS_DATE; it is inactive now.");
  await expect(causes.first()).toContainText("devon");
  await expect(causes.first().locator("pre")).toHaveText("ALTER INDEX IX_ORDERS_DATE ACTIVE;");
  await expect(pane.locator(".rx-bits")).toContainText("The recent plan no longer uses index IX_ORDERS_DATE.");
  await expect(pane.locator(".rx-bits")).toContainText("The recent plan now reads ORDERS in full.");
  await expect(pane.locator(".plan-diff")).toBeVisible();
  const events = pane.locator("table.grid").first();
  await expect(events).toContainText("ALTER INDEX IX_ORDERS_DATE INACTIVE");
  await expect(events).toContainText("Rows changed in the grid");
  await expect(pane.getByRole("cell", { name: "inactive", exact: true })).toBeVisible();
  await expect(pane.getByText("The AI assistant is off.")).toBeVisible();
  for (const theme of ["light", "dark", "contrast"]) {
    await page.evaluate((th) => { document.documentElement.dataset.theme = th; }, theme);
    const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect(r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`), theme).toEqual([]);
  }
  await page.evaluate(() => { delete document.documentElement.dataset.theme; });
  await shot(page, "regression-explain"); // docs/screenshots/regression-explain.png
  // the fix opens in the Query Tool; the incident view opens at the time it changed
  await causes.first().getByRole("button", { name: "Open in Query Tool" }).click();
  await expect(page.locator(".tab-pane:not(.hidden) .cm-content")).toContainText("ALTER INDEX IX_ORDERS_DATE ACTIVE;");
});
