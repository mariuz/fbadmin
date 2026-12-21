import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { FB, shot } from "./fixtures";

/**
 * Roadmap 2.5: fleet health. Every database in one table from fbadmin's records: a database with its history
 * recorded and an open change request, a fresh one with nothing recorded; filter, search, open a view.
 * Roadmap 2.6: how each changed since yesterday (from a seeded snapshot) and saved filters.
 * (backend/tests/test_fleet.py covers each signal and the permissions.)
 */
test.describe.configure({ mode: "serial" });

const SERVER = `E2E Fleet ${Date.now().toString(36)}`;
let page: Page;
let serverId = "";
const dbIds: string[] = [];

test.beforeAll(async ({ browser, request }) => {
  serverId = (await (await request.post("/api/servers", {
    data: { name: SERVER, host: FB.host, port: FB.port, user: FB.user, password: FB.password },
  })).json()).id;
  for (const name of ["fleet_a", "fleet_b"]) {
    const db = await request.post(`/api/servers/${serverId}/databases/create`, {
      data: { name, path: `${FB.dir}/fbadmin_e2e${name}_${Date.now().toString(36)}.fdb` },
    });
    expect(db.status(), await db.text()).toBe(201);
    dbIds.push((await db.json()).id);
  }
  // fleet_a: history recorded and one open change request; fleet_b: nothing recorded
  expect((await request.put(`/api/servers/${serverId}/databases/${dbIds[0]}/monitoring/history/tracking`, { data: { enabled: true } })).status()).toBe(200);
  expect((await request.post("/api/changes", { data: {
    server_id: serverId, database_id: dbIds[0], title: "Add T1", sql: "CREATE TABLE T1 (X INTEGER)",
  } })).status()).toBe(201);
  // a day ago fleet_a had schema drift (a warning), fleet_b was fine
  const seed = (id: string, ...args: string[]) => execFileSync(process.env.FBADMIN_PYTHON ?? "python3",
    [resolve(__dirname, "../seed/fleet.py"), serverId, id, ...args], { cwd: resolve(__dirname, "../../backend"), stdio: "pipe", env: { ...process.env, FBADMIN_DATA_DIR: process.env.E2E_DATA_DIR! } });
  seed(dbIds[0], "warning", "drift=schema drift");
  seed(dbIds[1], "ok");
  page = await (await browser.newContext()).newPage();
  await page.goto("/");
});

test.afterAll(async ({ request }) => {
  await page?.context().close();
  await request.put(`/api/servers/${serverId}/databases/${dbIds[0]}/monitoring/history/tracking`, { data: { enabled: false } });
  for (const id of dbIds) await request.post(`/api/servers/${serverId}/databases/${id}/drop`);
  await request.delete(`/api/servers/${serverId}`);
});

test("every database in one table", async () => {
  await page.locator(".topbar").getByRole("button", { name: "Overview" }).click();
  await page.locator(".tab-pane:not(.hidden)").getByRole("button", { name: "Fleet health" }).click();
  const table = page.getByRole("region", { name: "Fleet health" });
  await page.getByLabel("Search").fill("fleet_");
  const rows = table.locator("tbody tr");
  await expect(rows).toHaveCount(2);
  const b = rows.filter({ hasText: "fleet_b" });
  await expect(b).toContainText("Unknown");
  await expect(b).toContainText("never run");
  await expect(b).toContainText("not scheduled");
  const a = rows.filter({ hasText: "fleet_a" });
  await expect(a).toContainText("OK");
  await expect(a).toContainText("1 open, 0 approved");
  await expect(a).toContainText(/sampled .* ago/);
  // since yesterday: fleet_a's drift is gone (better), fleet_b has nothing recorded now (no change in problems)
  const since = (r: typeof a) => r.locator("td").last();
  await expect(since(a)).toContainText("better");
  await expect(since(a)).toContainText("schema drift");
  await expect(since(a)).toContainText(/since 1 d|since 2[45] h/);
  await expect(since(b)).toContainText("no change");
  for (const theme of ["light", "dark", "contrast"]) {
    await page.evaluate((th) => { document.documentElement.dataset.theme = th; }, theme);
    const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect(r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`), theme).toEqual([]);
  }
  await page.evaluate(() => { delete document.documentElement.dataset.theme; });
  await shot(page, "fleet-health"); // docs/screenshots/fleet-health.png
  await page.getByLabel("Show").selectOption("attention");
  await expect(page.getByText("No database matches.")).toBeVisible();
  await page.getByLabel("Show").selectOption("");
  // the environment tag filter (roadmap 2.6): fleet_a tagged test, filter by it
  expect((await page.request.put(`/api/servers/${serverId}/databases/${dbIds[0]}/tag`, { data: { tag: "test" } })).status()).toBe(200);
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(a).toContainText("TEST");
  await page.getByLabel("Environment tag").selectOption("test");
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("fleet_a");
  await page.getByLabel("Environment tag").selectOption("untagged");
  await expect(rows.filter({ hasText: "fleet_a" })).toHaveCount(0);
  await expect(rows.filter({ hasText: "fleet_b" })).toHaveCount(1);
  await page.getByLabel("Environment tag").selectOption("");
  await expect(rows).toHaveCount(2);
  await b.getByRole("button", { name: "never run" }).click();
  await expect(page.locator(".tab-pane:not(.hidden)")).toContainText("No check-up has run for this database yet.");
  await page.getByRole("tab", { name: "Fleet health" }).click();
  await a.getByRole("button", { name: /1 open/ }).click();
  await expect(page.locator(".tab-pane:not(.hidden)").getByRole("list", { name: "Change requests" })).toContainText("Add T1");
});

test("saved filters", async () => {
  await page.getByRole("tab", { name: "Fleet health" }).click();
  const rows = page.getByRole("region", { name: "Fleet health" }).locator("tbody tr");
  // fleet_a is tagged test (previous test): save "test, sorted by since" as the default
  await page.getByLabel("Search").fill("fleet_");
  await page.getByLabel("Environment tag").selectOption("test");
  await page.getByRole("button", { name: "Since yesterday" }).click();
  await page.getByRole("button", { name: "Save filter…" }).click();
  await page.getByLabel("Filter name").fill("E2E test dbs");
  await page.getByLabel("open with it").check();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByLabel("Saved filters")).toHaveValue(/.+/);
  await expect(page.getByLabel("Saved filters").locator("option:checked")).toHaveText("E2E test dbs (default)");
  // reset the page, then apply the saved one
  await page.getByLabel("Environment tag").selectOption("");
  await page.getByLabel("Search").fill("");
  await page.getByLabel("Saved filters").selectOption({ label: "E2E test dbs (default)" });
  await expect(page.getByLabel("Search")).toHaveValue("fleet_");
  await expect(page.getByLabel("Environment tag")).toHaveValue("test");
  await expect(page.getByRole("columnheader", { name: /Since yesterday/ })).toHaveAttribute("aria-sort", "descending");
  await expect(rows).toHaveCount(1);
  // a new page opens with the default
  const p2 = await page.context().newPage();
  await p2.goto("/");
  await p2.evaluate(() => { try { localStorage.removeItem("fbadmin.fleet.tag"); } catch { /* */ } });
  await p2.locator(".topbar").getByRole("button", { name: "Overview" }).click();
  await p2.locator(".tab-pane:not(.hidden)").getByRole("button", { name: "Fleet health" }).click();
  await expect(p2.getByLabel("Search")).toHaveValue("fleet_");
  await expect(p2.getByRole("region", { name: "Fleet health" }).locator("tbody tr")).toHaveCount(1);
  await p2.close();
  await page.getByRole("button", { name: "Delete filter" }).click();
  await expect(page.getByLabel("Saved filters")).toHaveValue("");
  await expect(page.getByLabel("Saved filters").locator("option")).toHaveText(["no saved filters"]);
});
