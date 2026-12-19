import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

export default defineConfig({
  test: {
    environment: "node",
    globals: true,
    include: ["src/**/*.spec.ts", "scripts/seed-client.spec.ts"],
    exclude: ["node_modules", "dist", "src/**/*.integration.spec.ts"],
    mockReset: true,
    restoreMocks: true,
    clearMocks: true,
    testTimeout: 20_000,
    pool: "forks",
    coverage: {
      provider: "v8",
      reporter: ["text", "html"],
      include: ["src/**/*.ts"],
      exclude: [
        "**/*.spec.ts",
        "src/test/**",
        "src/browser/**",
        // Worker-centric modules are exercised end-to-end; their coverage is
        // enforced by the Miniflare integration lane instead.
        "src/worker.ts",
        "src/tenant.ts",
        "src/database.ts",
        "src/crypto.ts",
        "src/auth.ts",
        "src/pages/**",
      ],
      thresholds: {
        lines: 79,
        branches: 60,
        functions: 78,
        statements: 79,
        // Floors apply to every module the unit lane owns, so new utility
        // code cannot land without a spec.
        perFile: {
          lines: 69,
          branches: 40,
          functions: 55,
          statements: 68,
        },
      },
    },
  },
  resolve: {
    alias: {
      "@": resolve(import.meta.dirname, "src"),
    },
  },
});
