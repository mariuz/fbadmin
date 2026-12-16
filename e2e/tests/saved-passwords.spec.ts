import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { shot } from "./fixtures";

/**
 * Saved passwords (user menu → Saved passwords…): where each server's password is kept and how the key is
 * protected - here a key file outside the data directory (FBADMIN_SECRET_KEY_FILE, see playwright.config.ts) -
 * and key rotation. Nothing secret reaches the page.
 */
const tag = Date.now().toString(36);
const names = { saved: `E2E SP saved ${tag}`, session: `E2E SP session ${tag}`, none: `E2E SP none ${tag}` };
const ids: string[] = [];

test.beforeAll(async ({ request }) => {
  for (const [name, body] of [
    [names.saved, { password: "sp-secret-saved" }],
    [names.session, { password: "sp-secret-session", save_password: false }],
    [names.none, {}],
  ] as const) {
    const r = await request.post("/api/servers", { data: { name, host: "db.example", port: 3051, user: "APP", ...body } });
    expect(r.status(), await r.text()).toBe(201);
    ids.push((await r.json()).id);
  }
});

test.afterAll(async ({ request }) => {
  for (const id of ids) await request.delete(`/api/servers/${id}`);
});

test("lists where each password is kept, and rotates the key", async ({ page }) => {
  await page.goto("/");
  await page.locator(".user-menu > button.tb").click();
  await page.locator(".user-menu-pop button", { hasText: "Saved passwords…" }).click();
  const panel = page.locator(".saved-passwords");
  await expect(panel).toContainText("key file outside fbadmin's data folder");
  const row = (name: string) => panel.locator("tr", { hasText: name });
  await expect(row(names.saved).locator(".pill")).toHaveText("encrypted");
  await expect(row(names.session).locator(".pill")).toHaveText("this session only");
  await expect(row(names.none).locator(".pill")).toHaveText("not saved");
  await expect(panel).not.toContainText("sp-secret");
  const r = await new AxeBuilder({ page }).include(".saved-passwords").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  expect(r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`)).toEqual([]);
  await shot(page, "saved-passwords");

  // rotation: every saved password encrypted again with a new key, which the key file protects in turn
  const servers = () => readFileSync(`${process.env.E2E_DATA_DIR}/servers.json`, "utf8");
  const before = servers();
  expect(before).not.toContain("sp-secret-saved");
  await panel.getByRole("button", { name: "Rotate the key…" }).click();
  await panel.getByRole("button", { name: "Rotate", exact: true }).click();
  await expect(page.locator(".toasts")).toContainText("saved password(s) encrypted again");
  const after = servers();
  expect(after).not.toEqual(before);
  expect(after).not.toContain("sp-secret-saved");
  await expect(row(names.saved).locator(".pill")).toHaveText("encrypted");
});
