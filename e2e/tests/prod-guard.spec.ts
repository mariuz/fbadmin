import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { FB, expand, setEditor, shot, treeRow } from "./fixtures";

/**
 * Roadmap 2.6: environment tags and the production guard. Tag a database production, see the tag in the
 * Object Explorer and the Query Tool, confirm an INSERT, cancel a DROP (typing the name is needed for DDL).
 * (backend/tests/test_prod_guard.py covers the API, grid edits, drops and DDL only through change requests.)
 */
test.describe.configure({ mode: "serial" });

const SERVER = `E2E Prod ${Date.now().toString(36)}`;
let page: Page;
let serverId = "";
let dbId = "";
const base = () => `/api/servers/${serverId}/databases/${dbId}`;

test.beforeAll(async ({ browser, request }) => {
  serverId = (await (await request.post("/api/servers", {
    data: { name: SERVER, host: FB.host, port: FB.port, user: FB.user, password: FB.password },
  })).json()).id;
  const db = await request.post(`/api/servers/${serverId}/databases/create`, {
    data: { name: "salesdb", path: `${FB.dir}/fbadmin_e2epg_${Date.now().toString(36)}.fdb` },
  });
  expect(db.status(), await db.text()).toBe(201);
  dbId = (await db.json()).id;
  expect((await (await request.post(base() + "/execute", {
    data: { sql: "CREATE TABLE ORDERS (ID INTEGER NOT NULL PRIMARY KEY)" },
  })).json()).error).toBeNull();
  page = await (await browser.newContext()).newPage();
  await page.goto("/");
});

test.afterAll(async ({ request }) => {
  await page?.context().close();
  await request.put(base() + "/tag", { data: { tag: null } });
  await request.post(`${base()}/drop`);
  await request.delete(`/api/servers/${serverId}`);
});

async function audit(what: string) {
  for (const theme of ["light", "dark", "contrast"]) {
    await page.evaluate((th) => { document.documentElement.dataset.theme = th; }, theme);
    const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).exclude(".cm-editor").analyze();
    expect(r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`), `${what} (${theme})`).toEqual([]);
  }
  await page.evaluate(() => { delete document.documentElement.dataset.theme; });
}

test("tag a database production and confirm changes", async () => {
  test.setTimeout(120_000);
  await expand(page, SERVER);
  await treeRow(page, "salesdb").click({ button: "right" });
  const ctx = page.locator(".ctx").first();
  const item = page.locator(".ctx button[role=menuitem]", { hasText: "Environment tag…" }).first();
  if (!(await item.isVisible())) {
    for (const sub of await ctx.locator(":scope > .ctx-sub > button").all()) {
      await sub.click();
      if (await item.isVisible()) break;
    }
  }
  await item.click();
  const dlg = page.getByRole("dialog", { name: "Environment tag of salesdb" });
  await dlg.getByRole("radio", { name: /Production/ }).check();
  await expect(dlg.getByText("Metadata changes (DDL) only through approved change requests")).toBeVisible();
  await audit("tag dialog");
  await dlg.getByRole("button", { name: "Save" }).click();
  await expect(dlg).toHaveCount(0);
  await expect(treeRow(page, "salesdb").locator(".dbtag.production")).toHaveText("PROD");

  await treeRow(page, "salesdb").click();
  await page.locator(".topbar button", { hasText: "Query Tool" }).click();
  const qt = page.locator(".tab-pane:not(.hidden) .qt");
  await expect(qt.locator(".dbtag.production")).toHaveText("PROD");

  // DML: one click to confirm
  await setEditor(page, qt, "INSERT INTO ORDERS (ID) VALUES (1)");
  await qt.locator("button", { hasText: "Execute" }).click();
  const confirm = page.getByRole("dialog", { name: "Change the production database?" });
  await expect(confirm).toContainText("INSERT INTO ORDERS (ID) VALUES (1)");
  await audit("confirmation");
  // the Cancel button counts the seconds the statement waits, and its width moves the rest of the toolbar
  await shot(page, "production-guard", { dynamic: [".tab-pane:not(.hidden) .qt .toolbar"] });
  await confirm.getByRole("button", { name: "Run on salesdb" }).click();
  await expect(confirm).toHaveCount(0);
  await expect(qt).toContainText("1 row(s) affected");
  // auto-commit is off by default (#20): the insert waits for Commit
  await qt.locator("button", { hasText: /^Commit$/ }).click();
  await expect(qt.locator("button", { hasText: /^Commit$/ })).toBeDisabled();

  // DDL: the database name must be typed; cancelling runs nothing
  await setEditor(page, qt, "DROP TABLE ORDERS");
  await qt.locator("button", { hasText: "Execute" }).click();
  await expect(confirm.getByRole("button", { name: "Run on salesdb" })).toBeDisabled();
  await confirm.getByLabel("Type the database name to confirm").fill("salesdb");
  await expect(confirm.getByRole("button", { name: "Run on salesdb" })).toBeEnabled();
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(qt).toContainText("Not run: cancelled on the production database salesdb");
  const left = await (await page.request.post(base() + "/execute", { data: { sql: "SELECT COUNT(*) FROM ORDERS" } })).json();
  expect(left.error).toBeNull();
  expect(left.results[0].rows).toEqual([[1]]);
});
