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
        lines: 37,
        branches: 28,
        functions: 46,
        statements: 36,
        perFile: {
          lines: 30,
          branches: 15,
          functions: 30,
          statements: 30,
        },
        // The 2k-line worker is driven mostly through app.request() specs;
        // hold it to its own floor until integration tests arrive.
        "src/worker.ts": {
          lines: 30,
          branches: 20,
          functions: 35,
          statements: 30,
        },
      },
    },
  },
});
