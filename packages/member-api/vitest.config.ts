import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.spec.ts"],
    mockReset: true,
    restoreMocks: true,
    coverage: {
      provider: "v8",
      reporter: ["text", "html"],
      include: ["src/**/*.ts"],
      exclude: ["**/*.spec.ts", "worker-configuration.d.ts"],
      thresholds: {
        lines: 70,
        branches: 59,
        functions: 79,
        statements: 66,
        perFile: {
          lines: 61,
          branches: 42,
          functions: 69,
          statements: 56,
        },
        // The 2k-line worker is driven mostly through app.request() specs;
        // hold it to its own floor until integration tests arrive.
        "src/worker.ts": {
          lines: 67,
          branches: 57,
          functions: 71,
          statements: 64,
        },
      },
    },
  },
});
