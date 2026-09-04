// Test harness for the IndexedDB adapter.
//
// `fake-indexeddb/auto` installs an in-memory `indexedDB` on the global,
// so the adapter runs unmodified in Node. Each test opens its own
// workspace database (unique name) and deletes it on `close()`.
import "fake-indexeddb/auto";
import {
  type BrowserRuntime,
  type CreateBrowserContainerOptions,
  createBrowserContainer,
} from "@repo/core/application/di/browser";
import type { BrowserContainer } from "@repo/core/application/di/types";
import { deleteDB } from "idb";
import { afterEach, beforeEach } from "vitest";
import type { IndexedDbDatabase } from "../client";
import { databaseName, type OutboxRow, type TodoStateRow } from "../schema";

export type TestContainer = Readonly<{
  container: BrowserContainer;
  db: IndexedDbDatabase;
  close: () => Promise<void>;
}>;

const USER = "test-user";
let sequence = 0;

export async function createTestContainer(
  options: Omit<CreateBrowserContainerOptions, "userId" | "workspaceId"> = {},
): Promise<TestContainer> {
  sequence += 1;
  const workspaceId = `test-${process.pid}-${Date.now()}-${sequence}`;
  const runtime: BrowserRuntime = await createBrowserContainer({
    ...options,
    userId: USER,
    workspaceId,
  });
  return {
    container: runtime.container,
    db: runtime.db,
    close: async () => {
      runtime.close();
      await deleteDB(databaseName(USER, workspaceId));
    },
  };
}

/**
 * Suite hook that yields a fresh `TestContainer` per test and deletes
 * its database afterwards.
 */
export function setupTestContainer(
  options: Omit<CreateBrowserContainerOptions, "userId" | "workspaceId"> = {},
): () => TestContainer {
  let current: TestContainer | null = null;
  beforeEach(async () => {
    current = await createTestContainer(options);
  });
  afterEach(async () => {
    await current?.close();
    current = null;
  });
  return () => {
    if (current === null) {
      throw new Error(
        "setupTestContainer(): container accessed outside a test",
      );
    }
    return current;
  };
}

/** Raw `todos` rows, tombstones included, in key order. */
export function readTodoRows(
  db: IndexedDbDatabase,
): Promise<readonly TodoStateRow[]> {
  return db.getAll("todos");
}

/** Raw `outbox` rows in `seq` (insertion) order. */
export async function readOutboxRows(
  db: IndexedDbDatabase,
): Promise<readonly OutboxRow[]> {
  const rows = await db.getAll("outbox");
  return rows.map((row) => row as OutboxRow);
}
