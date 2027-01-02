import { expect, test, type Page } from "@playwright/test";
import { FB, expand, setEditor, shot, treeRow } from "./fixtures";

/**
 * Issues #2, #7, #8: Query Tool completion of Firebird names. Names are quoted only when needed, the alias of an
 * unquoted table resolves, and a prefix with `$` is replaced as a whole.
 * (frontend/tests/sqlcomplete.test.ts covers the rules.)
 */
test.describe.configure({ mode: "serial" });

const SERVER = `E2E Completion ${Date.now().toString(36)}`;
let page: Page;
let serverId = "";
let dbId = "";

test.beforeAll(async ({ browser, request }) => {
  serverId = (await (await request.post("/api/servers", {
    data: { name: SERVER, host: FB.host, port: FB.port, user: FB.user, password: FB.password },
  })).json()).id;
  const db = await request.post(`/api/servers/${serverId}/databases/create`, {
    data: { name: "compdb", path: `${FB.dir}/fbadmin_e2ecomp_${Date.now().toString(36)}.fdb` },
  });
  expect(db.status(), await db.text()).toBe(201);
  dbId = (await db.json()).id;
  for (const sql of ["CREATE TABLE ARTIKEL (ARTIKELID INTEGER NOT NULL PRIMARY KEY, BEZEICHNUNG VARCHAR(40))",
    'CREATE TABLE "MixedCase" ("Id" INTEGER)',
    "CREATE FUNCTION NETTO (BRUTTO NUMERIC(18, 2), RATE INTEGER) RETURNS NUMERIC(18, 2) AS BEGIN RETURN BRUTTO * 100 / (100 + RATE); END"]) {
    expect((await (await request.post(`/api/servers/${serverId}/databases/${dbId}/execute`, { data: { sql } })).json()).error).toBeNull();
  }
  page = await (await browser.newContext()).newPage();
  await page.goto("/");
  await expand(page, SERVER);
  await treeRow(page, "compdb").click();
  await page.locator(".topbar button", { hasText: "Query Tool" }).click();
});

test.afterAll(async ({ request }) => {
  await page?.context().close();
  await request.post(`/api/servers/${serverId}/databases/${dbId}/drop`);
  await request.delete(`/api/servers/${serverId}`);
});

const qt = () => page.locator(".tab-pane:not(.hidden) .qt");
const doc = () => qt().locator(".cm-content").first();

async function complete(text: string, cursorBack: number, pick: string) {
  await setEditor(page, qt(), text);
  for (let i = 0; i < cursorBack; i++) await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Control+Space");
  const list = page.locator(".cm-tooltip-autocomplete");
  await expect(list).toBeVisible();
  // the accessible name is the label followed by its detail (the table, for a column)
  await list.getByRole("option", { name: new RegExp(`^${pick.replace(/\$/g, "\\$")}`) }).first().click();
}

test("a plain name is inserted without quotes (#8)", async () => {
  await complete("select * from arti", 0, "ARTIKEL");
  await expect(doc()).toHaveText("select * from ARTIKEL");
});

test("a mixed-case name keeps its quotes (#8)", async () => {
  await complete("select * from mixed", 0, "MixedCase");
  await expect(doc()).toHaveText('select * from "MixedCase"');
});

test("a prefix with $ is replaced as a whole (#2)", async () => {
  await complete("select * from mon$data", 0, "MON$DATABASE");
  await expect(doc()).toHaveText("select * from MON$DATABASE");
});

test("columns of an unquoted table's alias (#7)", async () => {
  const sql = "select a. from artikel a";
  await complete(sql, sql.length - "select a.".length, "BEZEICHNUNG");
  await expect(doc()).toHaveText("select a.BEZEICHNUNG from artikel a");
});

// milestone 2.7: smarter autocompletion (frontend/tests/sqlcontext.test.ts covers the rules)
const options = () => page.locator(".cm-tooltip-autocomplete [role=option]");

test("columns of a CTE", async () => {
  const sql = "with c (id, name) as (select artikelid, bezeichnung from artikel) select c. from c";
  await complete(sql, sql.length - sql.indexOf("c. from") - 2, "NAME");
  await expect(doc()).toHaveText("with c (id, name) as (select artikelid, bezeichnung from artikel) select c.NAME from c");
});

test("columns of a derived table", async () => {
  const sql = "select d. from (select artikelid as nr from artikel) d";
  await complete(sql, sql.length - "select d.".length, "NR");
  await expect(doc()).toHaveText("select d.NR from (select artikelid as nr from artikel) d");
});

test("keywords that fit the clause", async () => {
  await setEditor(page, qt(), "select * from artikel a ");
  await page.keyboard.press("Control+Space");
  await expect(options().first()).toBeVisible();
  const labels = await options().allInnerTexts();
  expect(labels.some((l) => l.startsWith("WHERE"))).toBe(true);
  expect(labels.some((l) => l.startsWith("LEFT JOIN"))).toBe(true);
  expect(labels.some((l) => l.startsWith("ARTIKELID"))).toBe(false);
  await page.keyboard.press("Escape");
  // in the WHERE clause: the columns of the tables in scope
  await setEditor(page, qt(), "select * from artikel a where bez");
  await page.keyboard.press("Control+Space");
  await options().filter({ hasText: /^BEZEICHNUNG/ }).first().click();
  await expect(doc()).toHaveText("select * from artikel a where BEZEICHNUNG");
});

test("a function inserts its parameters and shows its signature", async () => {
  await setEditor(page, qt(), "select net from artikel");
  for (let i = 0; i < " from artikel".length; i++) await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Control+Space");
  await options().filter({ hasText: /^NETTO/ }).first().click();
  await expect(doc()).toHaveText("select NETTO(BRUTTO, RATE) from artikel");
  // the first placeholder is selected: typing replaces it, Tab moves on
  await page.keyboard.type("10");
  await page.keyboard.press("Tab");
  const sig = page.locator(".cm-signature");
  await expect(sig).toContainText("NETTO(BRUTTO NUMERIC(18,2), RATE INTEGER) → NUMERIC(18,2)");
  await expect(sig.locator("b")).toHaveText("RATE INTEGER");
  await page.keyboard.type("19");
  await expect(doc()).toHaveText("select NETTO(10, 19) from artikel");
  await shot(page, "completion-signature");
});

// issue #33: several columns at once
const list = () => page.locator(".cm-tooltip-autocomplete");
async function openList(text: string, before: string) {
  await page.keyboard.press("Escape");
  await setEditor(page, qt(), text);
  for (let i = 0; i < text.length - before.length; i++) await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Control+Space");
  await expect(options().first()).toBeVisible();
}
const hint = () => list().getAttribute("data-hint");

test("tick several columns with the keyboard (#33)", async () => {
  await openList("select a. from artikel a", "select a.");
  await expect.poll(hint).toContain("pick several");
  await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("Shift+ArrowDown");
  await expect.poll(hint).toBe("Enter inserts 2 ticked column(s)");
  await expect(list().locator(".cm-pick.on")).toHaveCount(2);
  if (process.env.E2E_SHOTS) { // not shot(): it hides completion lists and takes the focus away
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    const box = (await qt().locator(".cm-editor").first().boundingBox())!;
    await page.screenshot({ path: `${process.env.E2E_SHOTS}/completion-columns.png`,
      clip: { x: box.x, y: box.y, width: 520, height: 110 }, animations: "disabled", caret: "hide" });
    await page.evaluate(() => { delete document.documentElement.dataset.theme; });
  }
  await page.keyboard.press("Enter");
  await expect(doc()).toHaveText("select a.ARTIKELID, a.BEZEICHNUNG from artikel a");
});

test("ticks keep their order and survive filtering; Ctrl+Space takes one back (#33)", async () => {
  await openList("select a. from artikel a", "select a.");
  await page.keyboard.type("bez");
  await expect(options()).toHaveCount(1);
  await page.keyboard.press("Control+Space");
  for (let i = 0; i < 3; i++) await page.keyboard.press("Backspace");
  await expect(options()).toHaveCount(2);
  await expect(list().locator(".cm-pick.on")).toHaveCount(1);
  await options().filter({ hasText: "ARTIKELID" }).locator(".cm-pick").click();
  await expect.poll(hint).toContain("2 ticked");
  await page.waitForTimeout(100); // Enter right after the list changed is ignored by the editor
  await page.keyboard.press("Enter");
  await expect(doc()).toHaveText("select a.BEZEICHNUNG, a.ARTIKELID from artikel a");

  await openList("select a. from artikel a", "select a.");
  await page.keyboard.press("Control+Space");
  await expect(list().locator(".cm-pick.on")).toHaveCount(1);
  await page.keyboard.press("Control+Space");
  await expect(list().locator(".cm-pick.on")).toHaveCount(0);
});

test("with the mouse: tick one, click the name of the last (#33)", async () => {
  await openList("insert into artikel ()", "insert into artikel (");
  await options().filter({ hasText: "BEZEICHNUNG" }).locator(".cm-pick").click();
  await expect(list().locator(".cm-pick.on")).toHaveCount(1);
  await options().filter({ hasText: "ARTIKELID" }).click();
  await expect(doc()).toHaveText("insert into artikel (BEZEICHNUNG, ARTIKELID)");
  // closing the list forgets the ticks
  await openList("select a. from artikel a", "select a.");
  await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+Space");
  await expect(options().first()).toBeVisible();
  await expect(list().locator(".cm-pick.on")).toHaveCount(0);
});

test("no boxes where one value is expected (#33)", async () => {
  await openList("select * from artikel a where a.", "select * from artikel a where a.");
  await expect(list().locator(".cm-pick")).toHaveCount(0);
  await expect(list()).not.toHaveClass(/cm-pickable/);
  await page.keyboard.press("Escape");
});

test("no list opens once the editor has lost the focus", async () => {
  await page.keyboard.press("Escape");
  await setEditor(page, qt(), "select artikelid from artikel order by art");
  await qt().locator("button", { hasText: "Plan" }).first().click(); // before the list had time to open
  await page.waitForTimeout(500);
  await expect(list()).toHaveCount(0);
});
