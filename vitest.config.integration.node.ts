import { defineConfig } from "vitest/config";

// Node-pool integration tests for the libSQL adapter, the application
// layer on top of it, and the node worker runner. Each test provisions
// its own temp libSQL file via `createTestContainer()`.
export default defineConfig({
  resolve: {
    tsconfigPaths: true,
  },
  test: {
    globals: true,
    environment: "node",
    include: [
      "packages/core/src/adapters/libsql/__tests__/**/*.integration.test.ts",
      "packages/core/src/adapters/node/__tests__/**/*.integration.test.ts",
      "packages/core/src/application/**/*.integration.test.ts",
      "apps/web/app/worker/node/__tests__/**/*.integration.test.ts",
    ],
    exclude: ["**/node_modules/**", "**/dist/**", "**/.direnv/**"],
  },
});
