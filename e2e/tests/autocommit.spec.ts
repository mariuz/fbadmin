import { expect, test, type Page } from "@playwright/test";
import { FB, expand, setEditor, treeRow } from "./fixtures";

/**
 * Issue #20: the Query Tool starts with auto-commit off, as isql, FlameRobin and IBExpert do. Changes wait for
 * Commit; the user's choice is remembered for new tabs and can be set in Preferences.
 */
test.describe.configure({ mode: "serial" });

const SERVER = `E2E Autocommit ${Date.now().toString(36)}`;
let page: Page;
let serverId = "";
let dbId = "";
const base = () => `/api/servers/${serverId}/databases/${dbId}`;
const count = async () =>
  (await (await page.request.post(base() + "/execute", { data: { sql: "SELECT COUNT(*) FROM T" } })).json()).results[0].rows[0][0];

test.beforeAll(async ({ browser, request }) => {
  serverId = (await (await request.post("/api/servers", {
    data: { name: SERVER, host: FB.host, port: FB.port, user: FB.user, password: FB.password },
  })).json()).id;
  const db = await request.post(`/api/servers/${serverId}/databases/create`, {
    data: { name: "acdb", path: `${FB.dir}/fbadmin_e2eac_${Date.now().toString(36)}.fdb` },
  });
  expect(db.status(), await db.text()).toBe(201);
  dbId = (await db.json()).id;
  expect((await (await request.post(base() + "/execute", { data: { sql: "CREATE TABLE T (ID INTEGER)" } })).json()).error).toBeNull();
  page = await (await browser.newContext()).newPage();
  await page.goto("/");
  await expand(page, SERVER);
  await treeRow(page, "acdb").click();
});

test.afterAll(async ({ request }) => {
  await page?.context().close();
  await request.post(`/api/servers/${serverId}/databases/${dbId}/drop`);
  await request.delete(`/api/servers/${serverId}`);
});

const qt = () => page.locator(".tab-pane:not(.hidden) .qt");
const toggle = () => qt().locator("button", { hasText: /^Auto-commit (on|off)$/ });

test("a new Query Tool starts with auto-commit off; changes wait for Commit", async () => {
  await page.locator(".topbar button", { hasText: "Query Tool" }).click();
  await expect(toggle()).toHaveText("Auto-commit off");
  await setEditor(page, qt(), "INSERT INTO T (ID) VALUES (1)");
  await qt().locator("button", { hasText: "Execute" }).click();
  await expect(qt()).toContainText("1 row(s) affected");
  await expect(qt().locator(".status .tx")).toHaveText("Transaction open — commit or rollback");
  expect(await count()).toBe(0); // other connections do not see it yet
  await qt().locator("button", { hasText: /^Rollback$/ }).click();
  await expect(qt().locator(".status .tx")).toHaveCount(0);
  expect(await count()).toBe(0);
  await qt().locator("button", { hasText: "Execute" }).click();
  await qt().locator("button", { hasText: /^Commit$/ }).click();
  await expect(qt().locator("button", { hasText: /^Commit$/ })).toBeDisabled();
  expect(await count()).toBe(1);
});

test("the choice is remembered for new tabs and shown in Preferences", async () => {
  await toggle().click();
  await expect(toggle()).toHaveText("Auto-commit on");
  await treeRow(page, "acdb").click();
  await page.locator(".topbar button", { hasText: "Query Tool" }).click();
  await expect(page.locator(".tab-pane:not(.hidden) .qt").locator("button", { hasText: /^Auto-commit/ })).toHaveText("Auto-commit on");
  await page.getByRole("button", { name: "Preferences" }).first().click();
  const dlg = page.getByRole("dialog", { name: "Preferences" });
  const box = dlg.getByLabel("New Query Tool tabs start with auto-commit on");
  await expect(box).toBeChecked();
  await box.uncheck();
  await dlg.getByRole("button", { name: "Save" }).click();
  await treeRow(page, "acdb").click();
  await page.locator(".topbar button", { hasText: "Query Tool" }).click();
  await expect(toggle()).toHaveText("Auto-commit off");
});
