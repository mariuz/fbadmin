import { expect, test, type Page } from "@playwright/test";
import { FB, expand, setEditor, treeRow } from "./fixtures";

/**
 * Issues #12-#16: the Messages tab after Load more / Fetch all, Execute + Fetch all, selecting cells, rows and
 * columns in the result grid, the Copy menu with its formats, and the grid's context menu.
 */
test.describe.configure({ mode: "serial" });

const SERVER = `E2E Grid ${Date.now().toString(36)}`;
const N = 1500;
let page: Page;
let serverId = "";
let dbId = "";

test.beforeAll(async ({ browser, request }) => {
  serverId = (await (await request.post("/api/servers", {
    data: { name: SERVER, host: FB.host, port: FB.port, user: FB.user, password: FB.password },
  })).json()).id;
  const db = await request.post(`/api/servers/${serverId}/databases/create`, {
    data: { name: "griddb", path: `${FB.dir}/fbadmin_e2egrid_${Date.now().toString(36)}.fdb` },
  });
  expect(db.status(), await db.text()).toBe(201);
  dbId = (await db.json()).id;
  for (const sql of ["CREATE TABLE ARTIKEL (ARTIKELID INTEGER NOT NULL PRIMARY KEY, NAME VARCHAR(40))",
    `EXECUTE BLOCK AS DECLARE I INTEGER = 1; BEGIN WHILE (I <= ${N}) DO BEGIN INSERT INTO ARTIKEL VALUES (:I, 'item ' || :I); I = I + 1; END END`,
    "UPDATE ARTIKEL SET NAME = 'O''Brien' WHERE ARTIKELID = 2"]) {
    expect((await (await request.post(`/api/servers/${serverId}/databases/${dbId}/execute`, { data: { sql } })).json()).error).toBeNull();
  }
  const ctx = await browser.newContext({ permissions: ["clipboard-read", "clipboard-write"] });
  page = await ctx.newPage();
  await page.goto("/");
  await expand(page, SERVER);
  await treeRow(page, "griddb").click();
  await page.locator(".topbar button", { hasText: "Query Tool" }).click();
});

test.afterAll(async ({ request }) => {
  await page?.context().close();
  await request.post(`/api/servers/${serverId}/databases/${dbId}/drop`);
  await request.delete(`/api/servers/${serverId}`);
});

const qt = () => page.locator(".tab-pane:not(.hidden) .qt");
const grid = () => qt().getByRole("grid", { name: "Result" });
const clip = () => page.evaluate(() => navigator.clipboard.readText());
const cell = (row: number, col: number) => grid().locator(`td[data-r="${row}"][data-c="${col}"]`);

async function execute(sql: string, rows = "1000") {
  await qt().locator("label", { hasText: "Rows" }).locator("select").selectOption(rows);
  await setEditor(page, qt(), sql);
  await qt().getByRole("button", { name: "Execute", exact: true }).click();
}

test("Messages shows the real count after Load more and Fetch all (#12)", async () => {
  await execute("SELECT ARTIKELID, NAME FROM ARTIKEL ORDER BY ARTIKELID");
  await expect(qt().getByText("1,000+ rows").first()).toBeVisible();
  await qt().getByRole("button", { name: "Messages" }).click();
  await expect(qt().locator(".messages")).toContainText("1,000 row(s) fetched — more available");
  await qt().getByRole("button", { name: "Data output" }).click();
  await qt().getByRole("button", { name: "Fetch all" }).click();
  await expect(qt().getByText(`${N.toLocaleString("en-US")} rows`).first()).toBeVisible();
  await qt().getByRole("button", { name: "Messages" }).click();
  const msg = qt().locator(".messages");
  await expect(msg).toContainText(`${N.toLocaleString("en-US")} row(s) fetched`);
  await expect(msg).not.toContainText("more available");
  await expect(msg).toContainText(/Fetched later: [\d.]+ ms/);
  await qt().getByRole("button", { name: "Data output" }).click();
});

test("Execute + Fetch all from the menu and with Shift+F5 (#13)", async () => {
  await qt().locator("label", { hasText: "Rows" }).locator("select").selectOption("100");
  await setEditor(page, qt(), "SELECT ARTIKELID FROM ARTIKEL");
  await qt().getByRole("button", { name: "More ways to execute" }).click();
  await qt().getByRole("menuitem", { name: /Execute \+ Fetch all/ }).click();
  await expect(qt().getByText(`${N.toLocaleString("en-US")} rows`).first()).toBeVisible();
  await expect(qt().getByRole("button", { name: "Fetch all" })).toHaveCount(0);
  await setEditor(page, qt(), "SELECT NAME FROM ARTIKEL");
  await page.keyboard.press("Shift+F5");
  await expect(grid().locator("th").nth(1)).toContainText("NAME");
  await expect(qt().getByText(`${N.toLocaleString("en-US")} rows`).first()).toBeVisible();
});

test("select cells, rows, everything; copy formats; context menu (#14, #15, #16)", async () => {
  await execute("SELECT ARTIKELID, NAME FROM ARTIKEL ORDER BY ARTIKELID");
  await expect(cell(0, 0)).toHaveText("1");
  // a range with Shift+click, copied with Ctrl+C (values only)
  await cell(0, 0).click();
  await cell(2, 1).click({ modifiers: ["Shift"] });
  await expect(qt().getByText("6 selected cells").first()).toBeVisible();
  await page.keyboard.press("ControlOrMeta+c");
  expect(await clip()).toBe("1\titem 1\n2\tO'Brien\n3\titem 3");
  // Ctrl+click adds a cell; the IN list takes the selected cells of one column
  await cell(0, 0).click();
  await cell(1, 0).click({ modifiers: ["ControlOrMeta"] });
  await cell(3, 0).click({ modifiers: ["ControlOrMeta"] });
  await qt().getByRole("button", { name: "Copy as…" }).click();
  await qt().getByRole("menuitem", { name: "Copy as IN list" }).click();
  expect(await clip()).toBe("(1, 2, 4)");
  // a string IN list from the context menu, quotes doubled
  await cell(0, 1).click();
  await cell(1, 1).click({ modifiers: ["Shift"] });
  await cell(1, 1).click({ button: "right" });
  await page.locator(".ctx").getByRole("menuitem", { name: "Copy as IN list" }).click();
  expect(await clip()).toBe("('item 1', 'O''Brien')");
  // whole rows from the row numbers, as INSERT statements
  await grid().locator("tbody td.rn", { hasText: /^1$/ }).click();
  await grid().locator("tbody td.rn", { hasText: /^2$/ }).click({ modifiers: ["Shift"] });
  await expect(grid().locator("td.rn.rsel")).toHaveCount(2);
  await cell(0, 0).click({ button: "right" });
  await page.locator(".ctx").getByRole("menuitem", { name: "Copy as INSERT statements" }).click();
  expect(await clip()).toContain("INSERT INTO TABLE_NAME (ARTIKELID, NAME) VALUES (2, 'O''Brien');");
  // everything: the # corner, then the context menu's other entries
  await grid().locator("th.corner").click();
  await expect(qt().getByText("2,000 selected cells").first()).toBeVisible();
  await cell(1, 1).click({ button: "right" });
  const menu = page.locator(".ctx");
  for (const item of ["Copy with headers", "Copy as UPDATE statements", "Cell viewer", "Select column", "Best fit column", "Freeze up to this column"]) {
    await expect(menu.getByRole("menuitem", { name: item })).toBeVisible();
  }
  await menu.getByRole("menuitem", { name: "Select column" }).click();
  await expect(qt().getByText("1,000 selected cells").first()).toBeVisible();
  // without a selection Copy takes every loaded row with headers (as before)
  await cell(0, 0).click();
  await qt().getByRole("button", { name: "Copy", exact: true }).click();
  const all = await clip();
  expect(all.split("\n")[0]).toBe("ARTIKELID\tNAME");
  expect(all.split("\n").length).toBe(1001);
});
