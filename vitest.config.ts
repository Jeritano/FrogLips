import { defineConfig } from "vitest/config";

// Four worker threads. Test files stay isolated (the default), so module-level
// state from one suite cannot leak into the next.
export default defineConfig({
  test: {
    // jsdom, not happy-dom (2026-12, v0.14.36): DOMPurify >= 3.4.11 does
    // realm/instanceof checks that happy-dom fails, so the sanitizer looked
    // broken under test (javascript: hrefs kept, <p> stripped) while real
    // browsers + jsdom were correct. That blocked every DOMPurify security
    // update since v0.14.17. jsdom matches the browser here.
    environment: "jsdom",
    setupFiles: ["./vitest.setup.ts"],
    globals: true,
    include: [
      "src/**/__tests__/**/*.test.ts",
      "src/**/*.test.ts",
      "src/**/__tests__/**/*.test.tsx",
      "src/**/*.test.tsx",
    ],
    pool: "threads",
    maxWorkers: 4,
    // Audit LOW (2026-05-27): report slow tests so the dev loop has a
    // visible signal when a single test starts dominating wall-clock.
    // Threshold = 250ms slow / 500ms heavy. Local 461-test suite
    // currently runs in ~1s, so anything >250ms is an outlier.
    slowTestThreshold: 250,
    reporters: process.env.CI ? ["default", "junit"] : ["default"],
    outputFile: { junit: "test-results/junit.xml" },
  },
});
