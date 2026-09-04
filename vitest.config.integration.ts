import { defineConfig } from "vitest/config";

// Integration tests: the libSQL adapter (each test provisions its own temp
// database file), the IndexedDB adapter (run in Node against
// `fake-indexeddb`), the application layer on top of them, the sync
// server, and the browser runtime talking to an in-process sync server.
export default defineConfig({
  resolve: {
    tsconfigPaths: true,
  },
  test: {
    globals: true,
    environment: "node",
    include: [
      "packages/core/src/adapters/libsql/__tests__/**/*.integration.test.ts",
      "packages/core/src/adapters/indexeddb/__tests__/**/*.integration.test.ts",
      "packages/core/src/adapters/node/__tests__/**/*.integration.test.ts",
      "packages/core/src/application/**/*.integration.test.ts",
      "apps/sync-server/src/**/*.integration.test.ts",
      "apps/web/app/**/*.integration.test.ts",
    ],
    exclude: ["**/node_modules/**", "**/dist/**", "**/.direnv/**"],
  },
});
