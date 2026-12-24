import { expect, test } from "@playwright/test";
import { clickTopbarButton } from "./fixtures";

/** The UI follows the language preference (and the browser language by default). */
test("switches the UI language", async ({ browser }) => {
  for (const [lang, addServer, queryTool] of [
    ["de", "Server hinzufügen", "Abfragewerkzeug"],
    ["ro", "Adăugare server", "Query Tool"],
    ["ru", "Добавить сервер", "Редактор запросов"],
  ]) {
    const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
    const page = await ctx.newPage();
    await page.addInitScript((l) => localStorage.setItem("fbadmin.prefs", JSON.stringify({ language: l })), lang);
    await page.goto("/");
    await expect(page.locator(".topbar")).toContainText(queryTool);
    await clickTopbarButton(page, addServer); // in the bar, or in "⋯" with longer labels: it opens the dialog
    await expect(page.locator(".modal")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator("html")).toHaveAttribute("lang", lang);
    await ctx.close();
  }
});

test("uses the browser language when no preference is set", async ({ browser }) => {
  const ctx = await browser.newContext({ locale: "fr-FR" });
  const page = await ctx.newPage();
  await page.goto("/");
  await expect(page.locator(".topbar")).toContainText("Outil de requête");
  await ctx.close();
});
