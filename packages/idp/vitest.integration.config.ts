import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    globals: true,
    include: ["src/**/*.integration.spec.ts"],
    testTimeout: 30_000,
    pool: "forks",
    coverage: {
      provider: "v8",
      reporter: ["text", "html"],
      include: [
        "src/auth.ts",
        "src/crypto.ts",
        "src/database.ts",
        "src/env.ts",
        "src/tenant.ts",
        "src/token-auth.ts",
        "src/user-policy.ts",
        "src/worker.ts",
        "src/pages/**/*.ts",
      ],
      exclude: ["**/*.spec.ts", "src/test/**", "src/browser/**"],
      thresholds: {
        // Baseline measured on the Miniflare protocol suite; these floors turn
        // worker/auth coverage into a gate.
        lines: 72,
        branches: 64,
        functions: 70,
        statements: 70,
        perFile: {
          "src/worker.ts": {
            lines: 65,
            branches: 50,
            functions: 58,
            statements: 62,
          },
          "src/auth.ts": { lines: 80, functions: 74 },
          "src/token-auth.ts": { lines: 94 },
          "src/user-policy.ts": { lines: 85 },
          "src/env.ts": { lines: 60 },
          "src/crypto.ts": { lines: 75 },
        },
      },
    },
  },
});
