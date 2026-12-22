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
      exclude: ["**/*.spec.ts"],
      thresholds: {
        lines: 80,
        branches: 65,
        functions: 84,
        statements: 77,
        perFile: {
          lines: 61,
          branches: 49,
          functions: 52,
          statements: 63,
        },
      },
    },
  },
});
