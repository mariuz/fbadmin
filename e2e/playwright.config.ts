import { defineConfig, devices } from "@playwright/test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * End-to-end tests: a real browser against a real fbadmin (built UI + backend) and a real
 * Firebird server. See docs/DEVELOPMENT.md.
 *
 * Environment:
 *   E2E_PORT          port for the fbadmin server started by Playwright (default 5106)
 *   E2E_BASE_URL      test an already running fbadmin instead of starting one
 *   FBADMIN_PYTHON    Python with fbadmin's dependencies installed (default "python3")
 *   FB_HOST / FB_PORT / FB_PASSWORD / FB_DB_DIR   the Firebird server (see tests/fixtures.ts)
 *   PW_CHROMIUM_PATH  use this Chromium binary instead of Playwright's download
 */
const port = Number(process.env.E2E_PORT ?? 5106);
const baseURL = process.env.E2E_BASE_URL ?? `http://127.0.0.1:${port}`;
// set once in the main process; the workers, which load this file again, inherit them (tests read E2E_DATA_DIR)
const dataDir = (process.env.E2E_DATA_DIR ??= mkdtempSync(join(tmpdir(), "fbadmin-e2e-")));
// saved passwords are encrypted with a key file kept outside the data directory (docs/SECURITY.md)
if (!process.env.E2E_KEY_FILE) {
  process.env.E2E_KEY_FILE = join(mkdtempSync(join(tmpdir(), "fbadmin-e2e-key-")), "secret.key");
  writeFileSync(process.env.E2E_KEY_FILE, randomBytes(32).toString("base64") + "\n", { mode: 0o600 });
}
const keyFile = process.env.E2E_KEY_FILE;

export default defineConfig({
  testDir: "./tests",
  timeout: 60_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1, // the specs share one fbadmin instance and one Firebird database
  retries: process.env.CI ? 1 : 0,
  forbidOnly: !!process.env.CI,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    viewport: { width: 1400, height: 900 },
    launchOptions: process.env.PW_CHROMIUM_PATH ? { executablePath: process.env.PW_CHROMIUM_PATH } : {},
    // no sheet and drawer animations: axe and screenshots see the finished state, not a half-faded menu
    contextOptions: { reducedMotion: "reduce" },
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"], viewport: { width: 1400, height: 900 } } }],
  webServer: process.env.E2E_BASE_URL
    ? undefined
    : {
        command: `${process.env.FBADMIN_PYTHON ?? "python3"} -m fbadmin --no-browser --host 127.0.0.1 --port ${port} --log-level warning`,
        cwd: resolve(__dirname, "../backend"),
        url: `${baseURL}/api/health`,
        reuseExistingServer: false,
        timeout: 60_000,
        env: { FBADMIN_DATA_DIR: dataDir, FBADMIN_SECRET_KEY_FILE: keyFile, FBADMIN_DISCONNECT_ON_CLOSE: "0",
          FBADMIN_UPLOAD_CHUNK_BYTES: "65536" }, // tests open and close many pages; uploads in several chunks
        stdout: "pipe",
        stderr: "pipe",
      },
});
