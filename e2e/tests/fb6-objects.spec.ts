import { expect, test, type Page } from "@playwright/test";
import { expand, FB, field, treeRow } from "./fixtures";

/**
 * Objects new in Firebird 6: tablespaces (tree folder, dialog, the list in the table designer), aggregate
 * functions and local temporary tables. Runs against the server at FB6_PORT (default 3056) and is skipped
 * when that server is missing or older than Firebird 6 (FB6_REQUIRED=1: it fails instead).
 */
test.describe.configure({ mode: "serial" });

const PORT = Number(process.env.FB6_PORT ?? 3056);
const REQUIRED = process.env.FB6_REQUIRED === "1";
const SERVER = "E2E Firebird 6 objects";
const stamp = Date.now().toString(36);
const TS_FILE = `${FB.dir}/fbadmin_e2e6_${stamp}.ts`;
const DDL = `
CREATE TABLE T_MOVE (ID INTEGER NOT NULL, A INTEGER, CONSTRAINT PK_T_MOVE PRIMARY KEY (ID));
SET TERM ^ ;
CREATE AGGREGATE FUNCTION AGG_SUM (X INTEGER) RETURNS BIGINT
AS
  DECLARE TOTAL BIGINT = 0;
BEGIN
  ON ACCUMULATE DO BEGIN TOTAL = TOTAL + COALESCE(X, 0); END
  ON GROUP DO BEGIN RETURN TOTAL; END
END^
SET TERM ; ^
CREATE LOCAL TEMPORARY TABLE LT_E2E (ID INTEGER NOT NULL, NAME VARCHAR(20)) ON COMMIT PRESERVE ROWS;
`;

let page: Page;
let serverId = "";
let dbId = "";

test.beforeAll(async ({ browser, request }) => {
  const srv = await request.post("/api/servers", {
    data: { name: SERVER, host: FB.host, port: PORT, user: FB.user, password: FB.password },
  });
  serverId = (await srv.json()).id;
  const path = `${FB.dir}/fbadmin_e2e6o_${stamp}.fdb`;
  const db = await request.post(`/api/servers/${serverId}/databases/create`, { data: { name: "e2e6o", path } });
  if (db.status() !== 201) {
    await request.delete(`/api/servers/${serverId}`);
    serverId = "";
    const why = `no Firebird server on port ${PORT}: ${await db.text()}`;
    expect(REQUIRED, why).toBe(false);
    test.skip(true, why);
  }
  dbId = (await db.json()).id;
  const info = await (await request.get(`/api/servers/${serverId}/databases/${dbId}/info`)).json();
  if (info.counts.tablespaces === undefined) {
    await request.post(`/api/servers/${serverId}/databases/${dbId}/drop`);
    await request.delete(`/api/servers/${serverId}`);
    serverId = "";
    expect(REQUIRED, "the server is older than Firebird 6").toBe(false);
    test.skip(true, "the server is older than Firebird 6");
  }
  const r = await (await request.post(`/api/servers/${serverId}/databases/${dbId}/execute`, { data: { sql: DDL } })).json();
  expect(r.error, JSON.stringify(r.error)).toBeNull();
  page = await browser.newPage();
  await page.goto("/");
});

test.afterAll(async ({ request }) => {
  await page?.close();
  if (!serverId) return;
  await request.post(`/api/servers/${serverId}/databases/${dbId}/drop`);
  await request.delete(`/api/servers/${serverId}`);
});

const pane = () => page.locator(".tab-pane:not(.hidden)");
const propsTab = async () => {
  await page.locator(".tab", { hasText: /^Properties$/ }).click();
  return pane();
};
const sqlTab = async () => {
  await page.locator(".tab", { hasText: /^SQL$/ }).click();
  return page.locator(".tab-pane:not(.hidden) .cm-content");
};

test("creates a tablespace from its folder in the tree", async () => {
  await expand(page, SERVER);
  await expand(page, "e2e6o");
  await expand(page, "PUBLIC");
  await expect(treeRow(page, "Tablespaces")).toContainText("(0)");
  await treeRow(page, "Tablespaces").click({ button: "right" });
  await page.locator(".ctx button", { hasText: "Create tablespace…" }).click();
  const dlg = page.getByRole("dialog");
  await field(dlg, "Name").locator("input").fill("TS_E2E");
  await field(dlg, "File").locator("input").fill(TS_FILE);
  await field(dlg, "Comment").locator("textarea").fill("second disk");
  await dlg.getByRole("button", { name: "Create", exact: true }).click();
  await expect(dlg).toBeHidden();
  // the new tablespace is selected; its folder lists it
  await expect(pane()).toContainText(TS_FILE);
  await expand(page, "Tablespaces");
  await expect(treeRow(page, "TS_E2E")).toBeVisible();
  await expect(pane()).toContainText("second disk");
  await expect(await sqlTab()).toContainText(`CREATE TABLESPACE TS_E2E FILE '${TS_FILE}'`);
});

test("the table designer moves a table to the tablespace", async () => {
  await expand(page, "Tables");
  await treeRow(page, "T_MOVE").click({ button: "right" });
  await page.locator(".ctx button", { hasText: "Table designer…" }).click();
  const dlg = page.getByRole("dialog");
  await field(dlg, "Tablespace").locator("select").selectOption("TS_E2E");
  await dlg.getByRole("button", { name: /^SQL/ }).click();
  await expect(dlg).toContainText("ALTER TABLE T_MOVE SET TABLESPACE TO TS_E2E");
  await dlg.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dlg).toBeHidden();
  await treeRow(page, "T_MOVE").click();
  await expect(await propsTab()).toContainText("TS_E2E");
  const ddl = await sqlTab();
  await expect(ddl).toContainText(") TABLESPACE TS_E2E");
  // the key's index stayed in the database file, and the script says so
  await expect(ddl).toContainText("PRIMARY KEY (ID) TABLESPACE PRIMARY");
  // the tablespace lists what it holds, and cannot be dropped while it does
  await treeRow(page, "TS_E2E").click({ button: "right" });
  await page.locator(".ctx button", { hasText: "Drop tablespace…" }).click();
  const drop = page.getByRole("dialog");
  await expect(drop).toContainText("T_MOVE");
  await drop.getByRole("button", { name: "Cancel" }).click();
});

test("aggregate functions are marked and keep their kind in the dialog", async () => {
  await expand(page, "Functions");
  await treeRow(page, "AGG_SUM").click();
  await expect(await propsTab()).toContainText("aggregate");
  await expect(await sqlTab()).toContainText("CREATE OR ALTER AGGREGATE FUNCTION AGG_SUM");
  await treeRow(page, "AGG_SUM").click({ button: "right" });
  await page.locator(".ctx button", { hasText: "Function dialog…" }).click();
  const dlg = page.getByRole("dialog");
  await dlg.getByRole("button", { name: "General", exact: true }).click();
  await expect(dlg.locator("label", { hasText: "Aggregate function" }).locator("input")).toBeChecked();
  await dlg.getByRole("button", { name: "Cancel" }).click();
});

test("local temporary tables of open connections are listed", async () => {
  await expect(treeRow(page, "Local Temporary Tables")).toContainText("(1)");
  await expand(page, "Local Temporary Tables");
  const row = page.locator(".tree-row", { hasText: /LT_E2E #\d+/ });
  await expect(row).toBeVisible();
  await row.click();
  await expect(await propsTab()).toContainText("NAME");
  await expect(pane()).toContainText("VARCHAR(20)");
  await expect(await sqlTab()).toContainText("CREATE LOCAL TEMPORARY TABLE LT_E2E");
});
