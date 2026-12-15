import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { FB, expand, setEditor, shot, treeRow } from "./fixtures";

/**
 * Issue #20: the Query Tool starts with auto-commit off, as isql, FlameRobin and IBExpert do. Changes wait for
 * Commit; the user's choice is remembered for new tabs and can be set in Preferences. An UPDATE or DELETE without
 * WHERE asks first, closing a tab with an open transaction asks first, and production databases always start off.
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
async function axe(what: string) {
  const r = await new AxeBuilder({ page }).include("[role=dialog]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  expect(r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`), what).toEqual([]);
}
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

test("DDL is committed at once (isql AUTODDL), so a script can create a table and use it", async () => {
  await setEditor(page, qt(), "CREATE TABLE T2 (TXT VARCHAR(20));\nINSERT INTO T2 VALUES ('made here');\nSELECT TXT FROM T2;");
  await qt().locator("button", { hasText: "Execute" }).click();
  await expect(qt().locator(".qt-out table")).toContainText("made here");
  await expect(qt().locator(".status .tx")).toHaveText("Transaction open — commit or rollback"); // the INSERT waits
  await qt().locator("button", { hasText: /^Rollback$/ }).click();
  const r = await (await page.request.post(base() + "/execute", { data: { sql: "SELECT COUNT(*) FROM T2" } })).json();
  expect(r.error).toBeNull(); // the table stayed
  expect(r.results[0].rows[0][0]).toBe(0); // the row did not
});

test("the choice is remembered for new tabs and shown in Preferences", async () => {
  await toggle().click();
  await expect(toggle()).toHaveText("Auto-commit on");
  await treeRow(page, "acdb").click();
  await page.locator(".topbar button", { hasText: "Query Tool" }).click();
  await expect(page.locator(".tab-pane:not(.hidden) .qt").locator("button", { hasText: /^Auto-commit/ })).toHaveText("Auto-commit on");
  await page.getByRole("button", { name: "Preferences" }).first().click();
  const dlg = page.getByRole("dialog", { name: "Preferences" });
  const choice = dlg.getByLabel("Auto-commit in new Query Tool tabs");
  await expect(choice).toHaveValue("on");
  await choice.selectOption("off");
  await dlg.getByRole("button", { name: "Save" }).click();
  await treeRow(page, "acdb").click();
  await page.locator(".topbar button", { hasText: "Query Tool" }).click();
  await expect(toggle()).toHaveText("Auto-commit off");
});

test("an UPDATE or DELETE without WHERE shows the rows it changes and asks first", async () => {
  await expect(toggle()).toHaveText("Auto-commit off");
  await setEditor(page, qt(), "INSERT INTO T (ID) VALUES (2);\nUPDATE T SET ID = ID + 10;\nDELETE FROM T WHERE ID = 999;");
  await qt().locator("button", { hasText: "Execute" }).click();
  const dlg = page.getByRole("dialog", { name: "Change every row?" });
  await expect(dlg).toContainText("UPDATE T — 1 row · line 2"); // counted before the INSERT runs
  await expect(dlg).not.toContainText("DELETE FROM");
  await dlg.getByRole("button", { name: "Cancel" }).click();
  await expect(qt()).toContainText("Not run: cancelled (UPDATE or DELETE without WHERE)");
  expect(await count()).toBe(1);
  await qt().locator("button", { hasText: "Execute" }).click();
  await expect(dlg).toBeVisible();
  await axe("unfiltered confirmation");
  await shot(page, "unfiltered-confirm");
  await dlg.getByRole("button", { name: "Run anyway" }).click();
  await expect(qt().locator(".status .tx")).toBeVisible();
  await qt().locator("button", { hasText: /^Rollback$/ }).click();
  // WHERE present: no question
  await setEditor(page, qt(), "UPDATE T SET ID = 5 WHERE ID = 1");
  await qt().locator("button", { hasText: "Execute" }).click();
  await expect(qt()).toContainText("1 row(s) affected");
  await expect(dlg).toHaveCount(0);
  await qt().locator("button", { hasText: /^Rollback$/ }).click();
});

test("closing a tab with an open transaction asks first", async () => {
  await setEditor(page, qt(), "INSERT INTO T (ID) VALUES (3)");
  await qt().locator("button", { hasText: "Execute" }).click();
  await expect(qt().locator(".status .tx")).toBeVisible();
  const tab = page.locator(".tab.active, [role=tab][aria-selected=true]").filter({ hasText: "acdb" }).first();
  await tab.locator(".x").click();
  const dlg = page.getByRole("dialog", { name: "Close a tab with an open transaction?" });
  await expect(dlg).toContainText("acdb has a transaction that is not committed");
  await axe("close with an open transaction");
  await dlg.getByRole("button", { name: "Keep the tab open" }).click();
  await expect(qt().locator(".status .tx")).toBeVisible();
  await tab.locator(".x").click();
  await dlg.getByRole("button", { name: "Roll back and close" }).click();
  await expect(dlg).toHaveCount(0);
  await expect.poll(count).toBe(1); // rolled back
});

test("a production database always starts with auto-commit off", async ({ request }) => {
  await page.evaluate(() => localStorage.setItem("fbadmin.prefs", JSON.stringify({ autocommit: true })));
  expect((await request.put(base() + "/tag", { data: { tag: "production" } })).status()).toBe(200);
  await page.reload();
  await expand(page, SERVER);
  await treeRow(page, "acdb").click();
  await page.locator(".topbar button", { hasText: "Query Tool" }).click();
  await expect(toggle()).toHaveText("Auto-commit off");
  await toggle().click(); // on for this tab only: not remembered
  await expect(toggle()).toHaveText("Auto-commit on");
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("fbadmin.prefs") || "{}").autocommit)).toBe(true);
  await request.put(base() + "/tag", { data: { tag: null } });
});
