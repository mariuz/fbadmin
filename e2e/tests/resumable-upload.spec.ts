import { expect, test, type Page } from "@playwright/test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FB, treeRow } from "./fixtures";

/**
 * Roadmap 2.7: resumable uploads. A backup goes up in chunks (64 KiB here, FBADMIN_UPLOAD_CHUNK_BYTES): a chunk
 * whose connection drops is sent again after a pause, and an upload that was stopped continues from where it
 * stopped when the same file is chosen again. Then it restores.
 * (backend/tests/test_resumable_uploads.py covers offsets, limits, expiry, owners and a real dropped connection.)
 */
test.describe.configure({ mode: "serial" });

const SERVER = `E2E Resume ${Date.now().toString(36)}`;
const ROWS = 3000;
let page: Page;
let serverId = "";
let dbId = "";
let backup = "";
const targets: string[] = [];

test.beforeAll(async ({ browser, request }) => {
  serverId = (await (await request.post("/api/servers", {
    data: { name: SERVER, host: FB.host, port: FB.port, user: FB.user, password: FB.password },
  })).json()).id;
  const db = await request.post(`/api/servers/${serverId}/databases/create`, {
    data: { name: "src", path: `${FB.dir}/fbadmin_e2eru_${Date.now().toString(36)}.fdb` },
  });
  expect(db.status(), await db.text()).toBe(201);
  dbId = (await db.json()).id;
  for (const sql of ["CREATE TABLE T (ID INTEGER, PAD VARCHAR(200))",
    `EXECUTE BLOCK AS DECLARE I INTEGER = 0; BEGIN WHILE (I < ${ROWS}) DO BEGIN INSERT INTO T VALUES (:I, LPAD(:I, 200, UUID_TO_CHAR(GEN_UUID()))); I = I + 1; END END`]) {
    expect((await (await request.post(`/api/servers/${serverId}/databases/${dbId}/execute`, { data: { sql } })).json()).error).toBeNull();
  }
  const info = await (await request.post(`/api/servers/${serverId}/databases/${dbId}/maintenance/backup/stream`, { data: {} })).json();
  const body = await (await request.get(info.url)).body();
  expect(body.length).toBeGreaterThan(4 * 65536); // several chunks
  backup = join(mkdtempSync(join(tmpdir(), "fbadmin-e2e-")), "nightly.fbk");
  writeFileSync(backup, body);
  page = await (await browser.newContext({ viewport: { width: 1600, height: 1000 } })).newPage();
  await page.goto("/");
});

test.afterAll(async ({ request }) => {
  await page?.context().close();
  const srv = await (await request.get(`/api/servers/${serverId}`)).json();
  for (const d of srv.databases ?? []) await request.post(`/api/servers/${serverId}/databases/${d.id}/drop`);
  await request.delete(`/api/servers/${serverId}`);
});

async function openRestore() {
  await treeRow(page, SERVER).click({ button: "right" });
  const ctx = page.locator(".ctx").first();
  const target = page.locator(".ctx button[role=menuitem]", { hasText: "Upload & restore backup…" }).first();
  if (!(await target.isVisible())) {
    for (const sub of await ctx.locator(":scope > .ctx-sub > button").all()) {
      await sub.click();
      if (await target.isVisible()) break;
    }
  }
  await target.click();
  const modal = page.locator(".modal", { hasText: "Restore on" });
  await modal.locator("input[type=file]").setInputFiles(backup);
  return modal;
}

async function restoreTo(modal: ReturnType<Page["locator"]>, name: string) {
  const path = `${FB.dir}/fbadmin_e2eru_${name}_${Date.now().toString(36)}.fdb`;
  targets.push(path);
  await modal.getByPlaceholder("/var/lib/firebird/data/restored.fdb").fill(path);
  await modal.getByPlaceholder("optional display name").fill(name);
  await modal.getByRole("button", { name: "Start restore" }).click();
}

async function rows(request: any, name: string): Promise<number> {
  const srv = await (await request.get(`/api/servers/${serverId}`)).json();
  const db = srv.databases.find((d: any) => d.name === name);
  const r = await (await request.post(`/api/servers/${serverId}/databases/${db.id}/execute`, { data: { sql: "SELECT COUNT(*) FROM T" } })).json();
  return r.results[0].rows[0][0];
}

test("a chunk whose connection drops is sent again", async ({ request }) => {
  let puts = 0;
  await page.route("**/api/uploads/*?offset=*", async (route) => {
    puts += 1;
    if (puts === 2) return route.abort("connectionreset"); // the VPN drops during the second chunk
    return route.continue();
  });
  const modal = await openRestore();
  await restoreTo(modal, "resumed");
  await expect(modal.getByRole("status")).toContainText("trying again in");
  await expect(modal.locator(".log, pre").filter({ hasText: "Restore completed" }).first()).toBeVisible({ timeout: 60_000 });
  expect(await rows(request, "resumed")).toBe(ROWS);
  await page.unroute("**/api/uploads/*?offset=*");
  await modal.getByRole("button", { name: "Close" }).click();
});

test("a stopped upload continues where it stopped", async ({ request }) => {
  const offsets: number[] = [];
  await page.route("**/api/uploads/*?offset=*", async (route) => {
    const off = Number(new URL(route.request().url()).searchParams.get("offset"));
    offsets.push(off);
    if (off >= 2 * 65536) return route.abort("internetdisconnected"); // stuck after two chunks
    return route.continue();
  });
  let modal = await openRestore();
  await restoreTo(modal, "continued");
  await expect(modal.getByRole("status")).toContainText("trying again in");
  await modal.getByRole("button", { name: "Stop upload" }).click();
  await expect(page.locator(".toast")).toContainText("Upload stopped");
  await page.unroute("**/api/uploads/*?offset=*");
  await modal.getByRole("button", { name: "Close" }).click();

  // later (the page could have been reloaded): the same file again
  const sent: number[] = [];
  await page.route("**/api/uploads/*?offset=*", async (route) => {
    sent.push(Number(new URL(route.request().url()).searchParams.get("offset")));
    return route.continue();
  });
  modal = await openRestore();
  await expect(modal).toContainText("An earlier upload of this file stopped at 128.0 KB");
  await restoreTo(modal, "continued");
  await expect(modal.locator(".log, pre").filter({ hasText: "Restore completed" }).first()).toBeVisible({ timeout: 60_000 });
  expect(Math.min(...sent)).toBe(2 * 65536); // nothing sent twice
  expect(await rows(request, "continued")).toBe(ROWS);
  await page.unroute("**/api/uploads/*?offset=*");
});
