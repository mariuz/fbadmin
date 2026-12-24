import { expect, test, type Page } from "@playwright/test";

/**
 * Roadmap 2.7 - the desktop topbar on narrower windows: the buttons that do not fit move into the "⋯" menu, least
 * used first, instead of being cut off at the window's edge; they come back when the window grows.
 */

/** The rightmost topbar button ends inside the window. */
async function nothingCutOff(page: Page) {
  const r = await page.evaluate(() => {
    const bar = document.querySelector(".topbar")!;
    return { right: Math.max(...[...bar.querySelectorAll("button")].map((b) => b.getBoundingClientRect().right)), width: bar.clientWidth };
  });
  expect(r.right).toBeLessThanOrEqual(r.width);
}

test("buttons that do not fit move into the More menu and come back", async ({ page }) => {
  await page.setViewportSize({ width: 1700, height: 800 });
  await page.goto("/");
  const bar = page.locator(".topbar");
  const more = bar.getByRole("button", { name: "More", exact: true });
  await expect(bar.locator("button", { hasText: "Library" })).toBeVisible();
  await expect(more).toHaveCount(0);
  await nothingCutOff(page);

  await page.setViewportSize({ width: 1100, height: 800 });
  await expect(more).toBeVisible();
  await nothingCutOff(page);
  // the least used went first, the everyday ones stayed
  await expect(bar.locator("button", { hasText: "Library" })).toHaveCount(0);
  await expect(bar.locator("button", { hasText: "Query Tool" })).toBeVisible();
  await expect(bar.locator("button", { hasText: "Processes" })).toBeVisible();

  await more.click();
  const sheet = page.locator(".topbar-sheet");
  await expect(sheet.locator("button", { hasText: "Library" })).toBeVisible();
  await sheet.locator("button", { hasText: "Add server" }).click(); // a button in the menu does its job
  await expect(sheet).toHaveCount(0);
  await expect(page.locator(".modal", { hasText: "Register server" })).toBeVisible();
  await page.keyboard.press("Escape");

  await page.setViewportSize({ width: 1700, height: 800 });
  await expect(more).toHaveCount(0);
  await expect(bar.locator("button", { hasText: "Library" })).toBeVisible();
});
