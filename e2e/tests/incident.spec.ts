import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { FB, expand, treeRow, shot } from "./fixtures";

/**
 * Roadmap 2.6: incident view. fbadmin's records of a database (history samples with a lock-wait burst, trace
 * errors, statement runs, an index dropped shortly before) are shown around a time on one axis, from the
 * database's menu, without connecting to it. (backend/tests/test_incident.py covers the sources and the window.)
 */
test.describe.configure({ mode: "serial" });

const SERVER = `E2E Incident ${Date.now().toString(36)}`;
const AT = Math.round(Date.now() / 1000) - 2 * 3600;
let page: Page;
let serverId = "";

test.beforeAll(async ({ browser, request }) => {
  serverId = (await (await request.post("/api/servers", {
    data: { name: SERVER, host: FB.host, port: FB.port, user: FB.user, password: FB.password },
  })).json()).id;
  const db = await request.post(`/api/servers/${serverId}/databases`, { data: { name: "incshop", path: "/nowhere/incshop.fdb" } });
  expect(db.status()).toBe(201);
  const dbId = (await db.json()).id;
  execFileSync(process.env.FBADMIN_PYTHON ?? "python3", [resolve(__dirname, "../seed/incident.py"), serverId, dbId, String(AT)], {
    cwd: resolve(__dirname, "../../backend"), env: { ...process.env, FBADMIN_DATA_DIR: process.env.E2E_DATA_DIR! }, stdio: "pipe",
  });
  page = await (await browser.newContext()).newPage();
  await page.goto("/");
});

test.afterAll(async ({ request }) => {
  await page?.context().close();
  await request.delete(`/api/servers/${serverId}`);
});

test("what happened around a time, on one axis", async () => {
  await expand(page, SERVER);
  await treeRow(page, "incshop").click({ button: "right" });
  const ctx = page.locator(".ctx").first();
  const target = page.locator(".ctx button[role=menuitem]", { hasText: "Incident view…" }).first();
  if (!(await target.isVisible())) {
    for (const sub of await ctx.locator(":scope > .ctx-sub > button").all()) {
      await sub.click();
      if (await target.isVisible()) break;
    }
  }
  await target.click();
  const pane = page.locator(".tab-pane:not(.hidden)");
  // go to the incident: two hours ago, ± 30 min
  const local = new Date(AT * 1000);
  local.setMinutes(local.getMinutes() - local.getTimezoneOffset());
  await pane.getByLabel("Around", { exact: true }).fill(local.toISOString().slice(0, 16));
  await expect(pane.locator(".inc-card").first()).toContainText(/Lock waits\s*15(\.0)?\/s at/);
  await expect(pane.locator(".inc-card").nth(1)).toContainText("14");
  await expect(pane.locator(".inc-card").nth(2)).toContainText("48 s");
  await expect(pane.locator(".inc-card").nth(3)).toContainText("DROP INDEX IX_ORDERS_DATE");
  await expect(pane.getByRole("img", { name: /on one time axis/ })).toBeVisible();
  await expect(pane.locator(".inc-tickmark.lock, .inc-tickmark.error")).toHaveCount(14);
  await expect(pane.getByRole("region", { name: "Errors seen by the trace" })).toContainText("deadlock");
  await expect(pane.getByRole("region", { name: "Slowest statements" })).toContainText("ORDER BY CUSTOMER_ID");
  // hover a statement: its tooltip
  await pane.locator(".inc-dot").first().hover();
  await expect(pane.locator(".inc-tip")).toBeVisible();
  for (const theme of ["light", "dark", "contrast"]) {
    await page.evaluate((th) => { document.documentElement.dataset.theme = th; }, theme);
    const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect(r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`), theme).toEqual([]);
  }
  await page.evaluate(() => { delete document.documentElement.dataset.theme; });
  await page.mouse.move(0, 0);
  // the chart's time axis and the "Around" field follow the clock (the incident is two hours ago)
  await shot(page, "incident-view", { dynamic: [".inc-chart", 'input[type="datetime-local"]'] });
  // a narrower window
  await pane.getByLabel("Window", { exact: true }).selectOption("10");
  await expect(pane.locator(".inc-tickmark.lock, .inc-tickmark.error")).toHaveCount(14);
  await expect(pane.getByText("DROP INDEX IX_ORDERS_DATE")).toHaveCount(0);
});
