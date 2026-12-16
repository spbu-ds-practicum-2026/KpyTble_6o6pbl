import { defineConfig } from "@playwright/test";
import { fileURLToPath } from "node:url";

const externalURL = process.env.PLOTINA_TEST_URL;
const baseURL = externalURL || "http://127.0.0.1:5178";

export default defineConfig({
  testDir: ".",
  testIgnore: process.env.PLOTINA_LIVE ? undefined : "**/live.spec.ts",
  reporter: [["list"], ["html", { open: "never" }]],
  use: { baseURL, browserName: "chromium", trace: "retain-on-failure" },
  webServer: externalURL ? undefined : {
    command: "npm run dev -- --host 127.0.0.1 --port 5178 --strictPort",
    cwd: fileURLToPath(new URL("../services/web-client/", import.meta.url)),
    url: baseURL,
    reuseExistingServer: false
  }
});
