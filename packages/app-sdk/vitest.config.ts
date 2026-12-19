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
        lines: 58,
        branches: 55,
        functions: 58,
        statements: 55,
        perFile: {
          lines: 40,
          branches: 20,
          functions: 30,
          statements: 40,
        },
      },
    },
  },
});
