// Runs tests/e2e/suite.cjs inside a real VS Code (downloaded by @vscode/test-electron) against the fbadmin
// at FBADMIN_TEST_URL, which needs a server with a database. On Linux, run it under xvfb-run.
const path = require("node:path");
const { runTests } = require("@vscode/test-electron");

(async () => {
  if (!process.env.FBADMIN_TEST_URL) { console.error("Set FBADMIN_TEST_URL"); process.exit(2); }
  const root = path.resolve(__dirname, "../..");
  try {
    await runTests({
      version: process.env.VSCODE_TEST_VERSION || "stable",
      extensionDevelopmentPath: root,
      extensionTestsPath: path.join(__dirname, "suite.cjs"),
      launchArgs: ["--disable-extensions", "--disable-workspace-trust", "--skip-welcome", "--no-sandbox"],
      extensionTestsEnv: { FBADMIN_TEST_URL: process.env.FBADMIN_TEST_URL },
    });
  } catch (e) {
    console.error("Extension tests failed:", e);
    process.exit(1);
  }
})();
