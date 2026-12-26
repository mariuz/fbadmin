import { writeFileSync } from "node:fs";
import { expect, type APIRequestContext, type Locator, type Page } from "@playwright/test";

export const FB = {
  host: process.env.FB_HOST ?? "127.0.0.1",
  port: Number(process.env.FB_PORT ?? 3050),
  user: process.env.FB_USER ?? "SYSDBA",
  password: process.env.FB_PASSWORD ?? "masterkey",
  dir: process.env.FB_DB_DIR ?? "/var/lib/firebird/data",
};

export const SCHEMA = `
CREATE TABLE CUSTOMER (
  ID INTEGER NOT NULL PRIMARY KEY,
  NAME VARCHAR(50) NOT NULL,
  CITY VARCHAR(30),
  BALANCE NUMERIC(12,2) DEFAULT 0
);
CREATE INDEX IX_CUSTOMER_CITY ON CUSTOMER (CITY);
CREATE VIEW V_RICH AS SELECT ID, NAME FROM CUSTOMER WHERE BALANCE > 100;
INSERT INTO CUSTOMER VALUES (1, 'Ann', 'Bucharest', 150);
INSERT INTO CUSTOMER VALUES (2, 'Bob', 'Lisbon', 20);
INSERT INTO CUSTOMER VALUES (3, 'Cid', 'Prague', 0);
`;

/** Create a fresh database with SCHEMA through the API (using a temporary registration). */
export async function createTestDatabase(request: APIRequestContext): Promise<string> {
  const path = `${FB.dir}/fbadmin_e2e_${Date.now().toString(36)}.fdb`;
  const srv = await (await request.post("/api/servers", {
    data: { name: "e2e-setup", host: FB.host, port: FB.port, user: FB.user, password: FB.password },
  })).json();
  try {
    const db = await request.post(`/api/servers/${srv.id}/databases/create`, { data: { name: "e2e", path } });
    expect(db.status(), await db.text()).toBe(201);
    const dbId = (await db.json()).id;
    const r = await (await request.post(`/api/servers/${srv.id}/databases/${dbId}/execute`, { data: { sql: SCHEMA } })).json();
    expect(r.error, JSON.stringify(r.error)).toBeNull();
  } finally {
    await request.delete(`/api/servers/${srv.id}`);
  }
  return path;
}

/** Drop a database created by createTestDatabase (best effort). */
export async function dropTestDatabase(request: APIRequestContext, path: string) {
  const srv = await (await request.post("/api/servers", {
    data: { name: "e2e-teardown", host: FB.host, port: FB.port, user: FB.user, password: FB.password },
  })).json();
  try {
    const db = await (await request.post(`/api/servers/${srv.id}/databases`, { data: { name: "drop", path } })).json();
    await request.post(`/api/servers/${srv.id}/databases/${db.id}/drop`);
  } finally {
    await request.delete(`/api/servers/${srv.id}`);
  }
}

/** The input that follows a form label (the dialogs use label + input pairs). */
export function field(scope: Page | Locator, label: string): Locator {
  return scope.locator(`.form label.l:text-is("${label}") + *`);
}

export function treeRow(page: Page, label: string): Locator {
  return page.locator(".tree-row", { has: page.locator(`.label:text-is("${label}")`) }).first();
}

/** Expand a tree node (click its twisty) and wait for children or "No items". */
export async function expand(page: Page, label: string) {
  const row = treeRow(page, label);
  await expect(row).toBeVisible();
  await row.locator(".twisty").click();
}

/** Replace the content of the CodeMirror editor inside ``scope``. */
export async function setEditor(page: Page, scope: Locator, sql: string) {
  const content = scope.locator(".cm-content").first();
  await content.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Delete");
  await page.keyboard.insertText(sql);
}

/**
 * A documentation screenshot, docs/screenshots/<name>.png, when E2E_SHOTS names the directory (otherwise nothing):
 *   E2E_SHOTS=$PWD/../docs/screenshots npx playwright test tests/fleet.spec.ts
 * 1440x900 like the other screenshots, light theme, scrolled to the top (unless keepScroll), without toasts, an
 * autocomplete popup, focus ring or hover; test server names ("E2E Fleet k3j2h1") read "Firebird 5", and dates and
 * clock times outside charts read 12/1/2026 10:30 AM, so screenshots of two runs differ only where they must (the
 * Screenshots workflow compares them). Everything is put back afterwards, so the test continues as before.
 * ``dynamic`` names elements that change with the clock however the test is written (a chart's time axis): where they
 * are is written next to the image (<name>.dynamic.json) and the comparison leaves those areas out.
 */
export async function shot(page: Page, name: string, opts: { keepScroll?: boolean; dynamic?: string[] } = {}) {
  const dir = process.env.E2E_SHOTS;
  if (!dir) return;
  const size = page.viewportSize();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.evaluate((keepScroll) => {
    const undo: (() => void)[] = [];
    const root = document.documentElement;
    root.dataset.theme = "light";
    (document.activeElement as HTMLElement | null)?.blur?.();
    const style = document.createElement("style");
    style.textContent = ".toast, .toasts, .cm-tooltip-autocomplete { display: none !important; }";
    document.head.appendChild(style);
    undo.push(() => style.remove());
    // "E2E Trace capture k3j2h1" (a random suffix, maybe without digits) or "E2E Drift"
    const name = /\bE2E [A-Z][A-Za-z ]*(?: [a-z0-9]{6,10})\b|\bE2E [A-Z][a-z]+\b/g;
    // dates and clock times as the UI formats them (en-US locale, ISO), the longest forms first; not in charts,
    // whose axes need real times
    const times: [RegExp, string][] = [
      [/\b\d{1,2}\/\d{1,2}\/\d{4},? \d{1,2}:\d{2}(?::\d{2})?(?: ?[AP]M)?/g, "12/1/2026, 10:30 AM"],
      [/\b\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?/g, "2026-12-01 10:30"],
      [/\b\d{1,2}\/\d{1,2}\/\d{4}\b/g, "12/1/2026"],
      [/\b\d{4}-\d{2}-\d{2}\b/g, "2026-12-01"],
      [/\b\d{1,2}:\d{2}(?::\d{2})? ?[AP]M\b/g, "10:30 AM"],
      [/\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, "10:30:00"],
    ];
    const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      const text = n.nodeValue ?? "";
      let next = text.replace(name, "Firebird 5");
      name.lastIndex = 0;
      if (!n.parentElement?.closest("svg, canvas")) {
        for (const [re, fixed] of times) next = next.replace(re, fixed);
      }
      if (next !== text) {
        const node = n;
        node.nodeValue = next;
        undo.push(() => { node.nodeValue = text; });
      }
    }
    if (!keepScroll) {
      const pane = document.querySelector(".tab-pane:not(.hidden)");
      for (const el of [pane, ...(pane ? Array.from(pane.querySelectorAll("*")) : [])]) {
        if (el && el.scrollTop > 0) {
          const top = el.scrollTop;
          el.scrollTop = 0;
          undo.push(() => { el.scrollTop = top; });
        }
      }
    }
    (window as unknown as { __shotUndo: (() => void)[] }).__shotUndo = undo;
  }, !!opts.keepScroll);
  await page.mouse.move(0, 0);
  await page.waitForTimeout(400); // layout and charts settle at the new size
  await page.screenshot({ path: `${dir}/${name}.png` });
  if (opts.dynamic?.length) {
    const rects = await page.evaluate((sels) => sels.flatMap((s) => Array.from(document.querySelectorAll(s)).map((el) => {
      const r = el.getBoundingClientRect();
      return { x: Math.floor(r.left), y: Math.floor(r.top), w: Math.ceil(r.width), h: Math.ceil(r.height) };
    })).filter((r) => r.w > 0 && r.h > 0), opts.dynamic);
    writeFileSync(`${dir}/${name}.dynamic.json`, JSON.stringify(rects));
  }
  await page.evaluate(() => {
    const w = window as unknown as { __shotUndo?: (() => void)[] };
    for (const fn of (w.__shotUndo ?? []).reverse()) fn();
    delete w.__shotUndo;
    delete document.documentElement.dataset.theme;
  });
  if (size) await page.setViewportSize(size);
}

/**
 * Click a topbar button: in the bar, or on a window too narrow for it in the "⋯" menu. Retries while the bar
 * settles (buttons that appear later, such as the user menu after a reload or Kubernetes once a cluster is found,
 * can push others into the menu between finding a button and clicking it). Finds buttons by accessible name, so
 * icon-only buttons work too.
 */
export async function clickTopbarButton(page: Page, label: string): Promise<void> {
  const more = page.locator(".topbar .tb-more");
  await expect(async () => {
    const inBar = page.locator(".topbar").getByRole("button", { name: label }).first();
    if (await inBar.count()) {
      await inBar.click({ timeout: 2_000 });
      return;
    }
    if (!(await more.count())) throw new Error(`no topbar button "${label}" yet`);
    await more.click({ timeout: 2_000 });
    const inMenu = page.locator(".topbar-sheet").getByRole("button", { name: label }).first();
    if (await inMenu.count()) {
      await inMenu.click({ timeout: 2_000 });
      return;
    }
    await page.keyboard.press("Escape");
    throw new Error(`no topbar button "${label}" in the menu yet`);
  }).toPass({ timeout: 20_000 });
}
