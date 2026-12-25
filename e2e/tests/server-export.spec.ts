import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { FB, clickTopbarButton, expand, setEditor, treeRow } from "./fixtures";

/**
 * Roadmap 2.7: server-side export of very large results. "All rows, written by the server" in the result grid's
 * Export menu runs the statement again on the server (read-only) and streams every row to a browser download,
 * while the grid keeps only its first page. The Export dialog downloads the same way.
 * (backend/tests/test_result_export.py covers the formats, read-only, links, aborted downloads and permissions.)
 */
test.describe.configure({ mode: "serial" });

const SERVER = `E2E Server export ${Date.now().toString(36)}`;
const N = 50_000;
let page: Page;
let serverId = "";
let dbId = "";

test.beforeAll(async ({ browser, request }) => {
  serverId = (await (await request.post("/api/servers", {
    data: { name: SERVER, host: FB.host, port: FB.port, user: FB.user, password: FB.password },
  })).json()).id;
  const db = await request.post(`/api/servers/${serverId}/databases/create`, {
    data: { name: "bigdb", path: `${FB.dir}/fbadmin_e2ese_${Date.now().toString(36)}.fdb` },
  });
  expect(db.status(), await db.text()).toBe(201);
  dbId = (await db.json()).id;
  for (const sql of ["CREATE TABLE ORDERS (ID INTEGER NOT NULL PRIMARY KEY, NOTE VARCHAR(20))",
    `EXECUTE BLOCK AS DECLARE I INTEGER = 1; BEGIN WHILE (I <= ${N}) DO BEGIN INSERT INTO ORDERS VALUES (:I, 'note ' || :I); I = I + 1; END END`]) {
    expect((await (await request.post(`/api/servers/${serverId}/databases/${dbId}/execute`, { data: { sql } })).json()).error).toBeNull();
  }
  page = await (await browser.newContext({ acceptDownloads: true, viewport: { width: 1600, height: 900 } })).newPage();
  await page.goto("/");
  await expand(page, SERVER);
  await treeRow(page, "bigdb").click();
  await clickTopbarButton(page, "Query Tool");
});

test.afterAll(async ({ request }) => {
  await page?.context().close();
  await request.post(`/api/servers/${serverId}/databases/${dbId}/drop`);
  await request.delete(`/api/servers/${serverId}`);
});

const qt = () => page.locator(".tab-pane:not(.hidden) .qt");

async function serverExport(format: string) {
  await qt().getByRole("button", { name: /Export/ }).click();
  const menu = qt().locator(".ctx");
  await expect(menu.getByText("All rows, written by the server")).toBeVisible();
  const [dl] = await Promise.all([page.waitForEvent("download"), menu.locator("button[title]", { hasText: format }).click()]);
  return dl;
}

test("every row of a large result, written by the server", async () => {
  await qt().locator("label", { hasText: "Rows" }).locator("select").selectOption("100");
  await setEditor(page, qt(), "SELECT ID, NOTE FROM ORDERS ORDER BY ID");
  await qt().getByRole("button", { name: "Execute", exact: true }).click();
  await expect(qt().getByText("100+ rows").first()).toBeVisible();

  const dl = await serverExport("CSV");
  expect(dl.suggestedFilename()).toBe("ORDERS.csv");
  const csv = readFileSync(await dl.path(), "utf-8").trim().split(/\r?\n/);
  expect(csv.length).toBe(N + 1);
  expect(csv.slice(0, 2)).toEqual(["ID,NOTE", "1,note 1"]);
  expect(csv[N]).toBe(`${N},note ${N}`);
  await expect(page.locator(".toast")).toContainText("Downloading ORDERS.csv");
  await expect(qt().getByText("100+ rows").first()).toBeVisible(); // the grid still holds its first page only

  const xlsx = await serverExport("Excel (XLSX)");
  expect(xlsx.suggestedFilename()).toBe("ORDERS.xlsx");
  expect(readFileSync(await xlsx.path()).subarray(0, 2).toString()).toBe("PK"); // a zip (Office Open XML)
});

test("query parameters", async () => {
  await setEditor(page, qt(), "SELECT ID FROM ORDERS WHERE ID <= :LAST ORDER BY ID");
  await qt().getByRole("button", { name: "Execute", exact: true }).click();
  const dialog = page.locator(".modal", { hasText: "Query parameters" });
  await dialog.locator("input.text").first().fill("3");
  await dialog.getByRole("button", { name: "Execute" }).click();
  await expect(qt().getByText("3 rows").first()).toBeVisible();
  const dl = await serverExport("TSV");
  expect(readFileSync(await dl.path(), "utf-8").trim().split(/\r?\n/)).toEqual(["ID", "1", "2", "3"]);
});

test("the Export dialog streams a query from the server", async () => {
  await treeRow(page, "bigdb").click({ button: "right" });
  const ctx = page.locator(".ctx").first();
  const target = page.locator(".ctx button[role=menuitem]", { hasText: "Export data…" }).first();
  if (!(await target.isVisible())) {
    for (const sub of await ctx.locator(":scope > .ctx-sub > button").all()) {
      await sub.click();
      if (await target.isVisible()) break;
    }
  }
  await target.click();
  const modal = page.locator(".modal", { hasText: "Export data" });
  await modal.getByText("Query", { exact: true }).click();
  // a mistake is shown in the dialog, before any download
  await modal.locator("textarea").fill("SELECT NOPE FROM ORDERS");
  await modal.getByRole("button", { name: "Export" }).click();
  await expect(modal.locator(".err")).toContainText("NOPE");
  await modal.locator("textarea").fill("SELECT ID FROM ORDERS WHERE ID > 49990 ORDER BY ID");
  const [dl] = await Promise.all([page.waitForEvent("download"), modal.getByRole("button", { name: "Export" }).click()]);
  expect(dl.suggestedFilename()).toBe("query.csv");
  expect(readFileSync(await dl.path(), "utf-8").trim().split(/\r?\n/)).toHaveLength(11);
  await expect(modal).toHaveCount(0);
});
