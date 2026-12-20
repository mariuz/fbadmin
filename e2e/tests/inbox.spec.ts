import AxeBuilder from "@axe-core/playwright";
import { expect, request as pwRequest, test, type APIRequestContext, type Page } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { FB, shot } from "./fixtures";

/**
 * Roadmap 2.6: personal notifications. In server mode, @devon in a comment and the rejection of devon's change
 * request reach devon's inbox (the bell in the top bar); devon opens the request from there and answers with an
 * @mention completed from the user list. This spec starts its own fbadmin in server mode (no database needed:
 * the database is only registered).
 */
test.describe.configure({ mode: "serial" });

const PORT = Number(process.env.E2E_INBOX_PORT ?? Number(process.env.E2E_PORT ?? 5106) + 1500);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = { user: "admin", password: "admin-password-e2e" };
const DEV = { user: "devon", password: "devon-password-e2e" };
let proc: ChildProcess | null = null;
let dataDir = "";
let admin: APIRequestContext;
let dev: APIRequestContext;
let page: Page;
let serverId = "";
let dbId = "";
let crNumber = 0;

async function apiAs(user: { user: string; password: string }): Promise<APIRequestContext> {
  const tmp = await pwRequest.newContext({ baseURL: BASE });
  const r = await tmp.post("/api/auth/login", { data: { username: user.user, password: user.password } });
  expect(r.status(), await r.text()).toBe(200);
  const csrf = (await r.json()).csrf_token as string;
  const state = await tmp.storageState();
  await tmp.dispose();
  return pwRequest.newContext({ baseURL: BASE, storageState: state, extraHTTPHeaders: { "X-CSRF-Token": csrf } });
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  dataDir = mkdtempSync(join(tmpdir(), "fbadmin-e2e-inbox-"));
  proc = spawn(process.env.FBADMIN_PYTHON ?? "python3",
    ["-m", "fbadmin", "--no-browser", "--host", "127.0.0.1", "--port", String(PORT), "--log-level", "warning"], {
      cwd: resolve(__dirname, "../../backend"),
      env: { ...process.env, FBADMIN_DATA_DIR: dataDir, FBADMIN_SERVER_MODE: "1", FBADMIN_ADMIN_USERNAME: ADMIN.user,
        FBADMIN_ADMIN_PASSWORD: ADMIN.password, FBADMIN_AUTH_CONFIG: join(dataDir, "auth.json") },
      stdio: "ignore",
    });
  const probe = await pwRequest.newContext({ baseURL: BASE });
  await expect.poll(async () => (await probe.get("/api/health").catch(() => null))?.status() ?? 0, { timeout: 60_000 }).toBe(200);
  await probe.dispose();
  admin = await apiAs(ADMIN);
  serverId = (await (await admin.post("/api/servers", {
    data: { name: "Shared FB", host: FB.host, port: FB.port, user: FB.user, password: FB.password, shared: true },
  })).json()).id;
  dbId = (await (await admin.post(`/api/servers/${serverId}/databases`, {
    data: { name: "appdb", path: `${FB.dir}/fbadmin_e2einbox.fdb` } })).json()).id;
  expect((await admin.post("/api/admin/users", { data: { username: DEV.user, password: DEV.password, role: "user" } })).status()).toBe(201);
  expect((await admin.post("/api/admin/access/grants", {
    data: { subject_type: "user", subject: DEV.user, server_id: serverId, db_id: dbId, level: "read" } })).status()).toBe(201);
  dev = await apiAs(DEV);
  const cr = await dev.post("/api/changes", { data: { server_id: serverId, database_id: dbId, title: "Index on ORDERS",
    sql: "CREATE INDEX IX_ORDERS_DATE ON ORDERS (ORDER_DATE)", description: "The nightly report is slow" } });
  expect(cr.status(), await cr.text()).toBe(201);
  const { id: crId, number } = await cr.json();
  crNumber = number;
  expect((await admin.post("/api/comments", { data: { kind: "object", server_id: serverId, database_id: dbId,
    otype: "tables", name: "ORDERS", text: "@devon who still writes to ORDERS_OLD?" } })).status()).toBe(201);
  expect((await admin.post(`/api/changes/${crId}/reject`, { data: { text: "ORDER_DATE is already the first column of IX_ORDERS_CUST_DATE" } })).status()).toBe(200);
  page = await (await browser.newContext()).newPage();
});

test.afterAll(async () => {
  await page?.context().close();
  await admin?.dispose();
  await dev?.dispose();
  proc?.kill();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

test("mentions and change request updates reach the inbox", async () => {
  await page.goto(BASE);
  await page.getByLabel("User name or e-mail").fill(DEV.user);
  await page.getByLabel("Password", { exact: true }).fill(DEV.password);
  await page.locator("button[type=submit]", { hasText: "Sign in" }).click();
  const bell = page.locator(".topbar").getByRole("button", { name: "Notifications: 2 unread" });
  await expect(bell).toBeVisible();
  await bell.click();
  const list = page.getByRole("list", { name: "Notifications" });
  await expect(list.locator("li")).toHaveCount(2);
  await expect(list.locator("li").nth(0)).toContainText(`admin rejected your change request #${crNumber} (Index on ORDERS)`);
  await expect(list.locator("li").nth(0)).toContainText("IX_ORDERS_CUST_DATE");
  await expect(list.locator("li").nth(1)).toContainText("admin mentioned you on table ORDERS");
  await expect(list.locator("li").nth(1)).toContainText("appdb");
  for (const theme of ["light", "dark", "contrast"]) {
    await page.evaluate((th) => { document.documentElement.dataset.theme = th; }, theme);
    const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
    expect(r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`), theme).toEqual([]);
  }
  await page.evaluate(() => { delete document.documentElement.dataset.theme; });
  await shot(page, "inbox"); // docs/screenshots/inbox.png

  // open the change request from the notification: it is marked read
  await list.getByRole("button", { name: /rejected your change request/ }).click();
  await expect(page.locator(".topbar").getByRole("button", { name: "Notifications: 1 unread" })).toBeVisible();
  const pane = page.locator(".tab-pane:not(.hidden)");
  await expect(pane).toContainText("IX_ORDERS_CUST_DATE");
  // answer with a completed @mention
  const box = pane.locator("#cr-comment");
  await box.click();
  await box.pressSequentially("Thanks @ad");
  const options = page.getByRole("listbox", { name: "Mention a user" });
  await expect(options.getByRole("option")).toHaveText(["@admin"]);
  await box.press("Enter");
  await expect(box).toHaveValue("Thanks @admin ");
  await box.pressSequentially("I will drop it");
  await pane.getByRole("button", { name: "Send" }).click();
  await expect(pane).toContainText("Thanks @admin I will drop it");
  await expect.poll(async () => (await (await admin.get("/api/inbox")).json()).items.map((n: { title: string }) => n.title))
    .toEqual([`devon mentioned you on change request #${crNumber} (Index on ORDERS)`]);
});
