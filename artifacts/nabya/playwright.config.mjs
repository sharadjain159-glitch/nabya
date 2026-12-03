import { defineConfig, devices } from "@playwright/test";
import { execFileSync } from "node:child_process";

const baseURL = process.env.NABYA_E2E_BASE_URL || "http://127.0.0.1:80";
const parsedBaseURL = new URL(baseURL);
const isLoopback = ["localhost", "127.0.0.1", "::1"].includes(
  parsedBaseURL.hostname,
);
const isKnownProductionHost =
  parsedBaseURL.hostname.endsWith(".replit.app") ||
  parsedBaseURL.hostname.endsWith(".repl.co") ||
  parsedBaseURL.hostname.endsWith(".replit.com") ||
  process.env.NABYA_E2E_ENV === "production";
let systemChromium;
try {
  systemChromium = execFileSync("which", ["chromium"], {
    encoding: "utf8",
  }).trim();
} catch {
  systemChromium = undefined;
}

if (isKnownProductionHost) {
  throw new Error(
    "NABYA browser tests refuse production targets. Use a disposable local or staging environment.",
  );
}

if (!isLoopback && process.env.NABYA_E2E_ENV !== "staging") {
  throw new Error(
    "Remote NABYA browser targets must set NABYA_E2E_ENV=staging. Production is never an accepted value.",
  );
}

export default defineConfig({
  testDir: "./e2e",
  timeout: 60_000,
  expect: {
    timeout: 10_000,
  },
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  reporter: process.env.CI ? [["line"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL,
    ...devices["Desktop Chrome"],
    launchOptions: {
      executablePath:
        process.env.NABYA_E2E_BROWSER_PATH || systemChromium || undefined,
    },
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "retain-on-failure",
  },
});