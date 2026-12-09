import { defineConfig } from "@playwright/test";

const url = process.env.STOREFRONT_TEST_URL ?? "http://127.0.0.1:3000";

export default defineConfig({
  testDir: "./e2e",
  outputDir: "../../test-results/storefront",
  use: { baseURL: url, trace: "retain-on-failure" },
  projects: [{ name: "chromium", use: { browserName: "chromium" } }],
  webServer: {
    command: "npm run start",
    url,
    timeout: 30_000,
    env: { PORT: new URL(url).port || "3000", NEXT_TELEMETRY_DISABLED: "1" },
  },
});
