import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { FB, expand, setEditor, treeRow } from "./fixtures";

/**
 * Issues #18 and #19, with the reporter's script: Format accepts SET TERM and names with "$", and an EXECUTE BLOCK
 * with :named input parameters asks for their values and runs.
 */
test.describe.configure({ mode: "serial" });

const SCRIPT = readFileSync(join(__dirname, "../../frontend/tests/fixtures/issue19.sql"), "utf8");
const SERVER = `E2E Block ${Date.now().toString(36)}`;
let page: Page;
let serverId = "";
let dbId = "";

test.beforeAll(async ({ browser, request }) => {
  serverId = (await (await request.post("/api/servers", {
    data: { name: SERVER, host: FB.host, port: FB.port, user: FB.user, password: FB.password },
  })).json()).id;
  const db = await request.post(`/api/servers/${serverId}/databases/create`, {
    data: { name: "blockdb", path: `${FB.dir}/fbadmin_e2eblock_${Date.now().toString(36)}.fdb` },
  });
  expect(db.status(), await db.text()).toBe(201);
  dbId = (await db.json()).id;
  for (const sql of ["CREATE TABLE NOTES (ID INTEGER NOT NULL PRIMARY KEY, TITLE VARCHAR(40), BODY BLOB SUB_TYPE TEXT)",
    "INSERT INTO NOTES VALUES (1, 'old name', 'the old name, twice: old name')",
    "INSERT INTO NOTES VALUES (2, 'something else', 'nothing here')"]) {
    expect((await (await request.post(`/api/servers/${serverId}/databases/${dbId}/execute`, { data: { sql } })).json()).error).toBeNull();
  }
  page = await browser.newPage();
  await page.goto("/");
  await expand(page, SERVER);
  await treeRow(page, "blockdb").click();
  await page.locator(".topbar button", { hasText: "Query Tool" }).click();
});

test.afterAll(async ({ request }) => {
  await page?.close();
  await request.post(`/api/servers/${serverId}/databases/${dbId}/drop`);
  await request.delete(`/api/servers/${serverId}`);
});

const qt = () => page.locator(".tab-pane:not(.hidden) .qt");

test("Format accepts SET TERM and names with $ (#19)", async () => {
  await setEditor(page, qt(), "select rdb$relation_name from rdb$relations where rdb$system_flag = 0");
  await qt().getByRole("button", { name: "Format", exact: true }).click();
  await expect(qt().locator(".cm-content")).toContainText("SELECT");
  await expect(qt().locator(".cm-content")).toContainText("rdb$relations");
  await setEditor(page, qt(), SCRIPT.trim());
  await qt().getByRole("button", { name: "Format", exact: true }).click();
  await expect(qt().locator(".cm-content")).toContainText("SET TERM ; ^");  // the end of the script is in view
  await expect(page.getByText(/Cannot format/)).toHaveCount(0);
});

test("EXECUTE BLOCK with :named input parameters asks for values and runs (#18)", async () => {
  await qt().getByRole("button", { name: "Execute", exact: true }).click();
  const dialog = page.locator(".modal", { hasText: "Query parameters" });
  await expect(dialog.locator("label.l")).toHaveText([":SEARCH_TERM", ":REPLACEMENT", ":CASE_SENSITIVE", ":WHOLE_WORDS_ONLY", ":PREVIEW_ONLY"]);
  const values = ["old name", "new name", "false", "false", "true"];
  for (let i = 0; i < values.length; i++) await dialog.locator("input.text").nth(i).fill(values[i]);
  await dialog.getByRole("button", { name: "Execute" }).click();
  const grid = qt().getByRole("grid", { name: "Result" });
  await expect(grid.locator("tbody tr")).toHaveCount(2);  // TITLE and BODY of note 1
  await expect(grid).toContainText("1 hit(s) - preview only");
  await expect(grid).toContainText("2 hit(s) - preview only");
  await expect(grid).toContainText("new name");
});
