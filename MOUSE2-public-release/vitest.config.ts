import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import path from "path";

// Client unit and component tests (jsdom). Server and safety tests run under
// node:test (`npm test`); this config only picks up client/src/**/*.test.ts(x).
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "client", "src"),
      "@shared": path.resolve(import.meta.dirname, "shared"),
      "@assets": path.resolve(import.meta.dirname, "attached_assets"),
    },
  },
  test: {
    environment: "jsdom",
    include: ["client/src/**/*.test.{ts,tsx}"],
    setupFiles: ["client/src/test/setup.ts"],
    css: false,
    restoreMocks: true,
    // The largest panels (Settings, Mission Planning) take 1-3 s per test on
    // an idle machine and went past the 5 s default under load.
    testTimeout: 20_000,
    // Only used with --coverage (`npm run test:client:coverage`). Output goes
    // to coverage/client, which is gitignored.
    coverage: {
      provider: "v8",
      include: ["client/src/**/*.{ts,tsx}"],
      exclude: ["client/src/**/*.test.{ts,tsx}", "client/src/test/**"],
      reporter: ["text-summary", "json-summary", "text"],
      reportsDirectory: "coverage/client",
    },
  },
});
