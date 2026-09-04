import "fake-indexeddb/auto";
import { deleteIndexedDb } from "@repo/core/adapters/indexeddb/client";
import type { Logger } from "@repo/core/application/ports/logger";
import type { SyncGateway } from "@repo/core/application/sync/gateway";
import { createInProcessSyncGateway } from "@repo/sync-server/testing/inProcessGateway";
import {
  createTestSyncServer,
  type TestSyncServer,
} from "@repo/sync-server/testing/testServer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createFakeLockManager,
  createFakeTabBus,
  waitFor,
} from "@/sync/__tests__/fakes";
import { type AppRuntime, bootstrapRuntime } from "../runtime";

const silentLogger: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

let sequence = 0;
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const WORKSPACE = "workspace-shared";
const ALICE = "alice";
const BOB = "bob";

/**
 * Phase 4 acceptance: two independent "browsers" (separate local
 * databases, buses and locks) joined only through an in-process sync
 * server, so a change made in one shows up in the other by way of push →
 * commit → broadcast → apply. Both act as members of one server-side
 * workspace; their local database names differ only because they share
 * one `fake-indexeddb`.
 */
describe("sync round trip through the server", () => {
  let server: TestSyncServer;
  let reachable = true;
  let rejectPushes = false;

  beforeEach(async () => {
    server = await createTestSyncServer();
    await server.seedWorkspace({ id: WORKSPACE, members: [ALICE] });
    await server.seedWorkspace({ id: "workspace-other", members: [BOB] });
    reachable = true;
    rejectPushes = false;
    cleanups.push(async () => server.close());
  });

  async function openBrowser(
    label: string,
    options: { protocolVersion?: number; userId?: string | null } = {},
  ): Promise<AppRuntime> {
    sequence += 1;
    const workspaceId = `round-trip-${Date.now()}-${sequence}-${label}`;
    const inner = createInProcessSyncGateway({
      app: server.app,
      hub: server.hub,
      userId: options.userId === undefined ? ALICE : options.userId,
      workspaceId: WORKSPACE,
      reachable: () => reachable,
      ...(options.protocolVersion !== undefined
        ? { protocolVersion: options.protocolVersion }
        : {}),
    });
    // The server shares the client's domain, so nothing a usecase accepts
    // is refused by it; a rejection is simulated at the gateway, answering
    // with the server's real view of the aggregate.
    const gateway: SyncGateway = {
      ...inner,
      push: async (events) => {
        if (!rejectPushes) return inner.push(events);
        const results = [];
        for (const event of events) {
          results.push({
            kind: "rejected" as const,
            id: event.id,
            reason: "business: TEST_REJECTION",
            change: await server.container.syncStore.findChange(
              WORKSPACE,
              event.aggregateId,
            ),
          });
        }
        return { kind: "ok", results };
      },
    };
    const runtime = await bootstrapRuntime({
      userId: ALICE,
      workspaceId,
      logger: silentLogger,
      gateway,
      channel: createFakeTabBus().connect(),
      lock: createFakeLockManager().lock,
      visibility: () => "visible",
      pollIntervalMs: 50,
    });
    cleanups.push(async () => {
      await runtime.close();
      await deleteIndexedDb(ALICE, workspaceId);
    });
    await runtime.todos.collection.preload();
    return runtime;
  }

  it("propagates add / rename / toggle / delete from browser A to browser B", async () => {
    const a = await openBrowser("a");
    const b = await openBrowser("b");
    await waitFor(
      () => a.sync.status.get().state === "online",
      2_000,
      "A online",
    );

    const { id, transaction } = a.actions.createTodo("shared");
    await transaction.isPersisted.promise;
    await waitFor(() => b.todos.collection.has(id), 3_000, "B to see the add");
    expect(b.todos.collection.get(id)?.title).toBe("shared");
    await waitFor(() => a.sync.status.get().pending === 0, 2_000, "A drained");

    await a.actions.renameTodo(id, "renamed").isPersisted.promise;
    await waitFor(
      () => b.todos.collection.get(id)?.title === "renamed",
      3_000,
      "B to see the rename",
    );

    await b.actions.setTodoStatus(id, "completed").isPersisted.promise;
    await waitFor(
      () => a.todos.collection.get(id)?.status === "completed",
      3_000,
      "A to see B's toggle",
    );

    await a.actions.deleteTodo(id).isPersisted.promise;
    await waitFor(
      () => !b.todos.collection.has(id),
      3_000,
      "B to see the delete",
    );

    // Both replicas ended at the server's head with nothing left to push.
    await waitFor(
      () =>
        a.sync.status.get().pending === 0 && b.sync.status.get().pending === 0,
      2_000,
      "both drained",
    );
    const [ca, cb] = await Promise.all([
      a.container.syncMetaRepository.getCursor(),
      b.container.syncMetaRepository.getCursor(),
    ]);
    expect(ca).toBe(4);
    expect(cb).toBe(4);
  });

  it("works offline on first start and syncs pending edits once the server is reachable", async () => {
    reachable = false;
    const a = await openBrowser("a");
    expect(a.sync.status.get().state).toBe("offline");
    expect(await a.container.syncMetaRepository.getCursor()).toBeNull();

    const { id, transaction } = a.actions.createTodo("made offline");
    await transaction.isPersisted.promise;
    expect(a.todos.collection.get(id)?.title).toBe("made offline");
    await waitFor(() => a.sync.status.get().pending === 1, 2_000, "pending");

    reachable = true;
    a.sync.kick();
    await waitFor(
      () =>
        a.sync.status.get().state === "online" &&
        a.sync.status.get().pending === 0,
      3_000,
      "A to sync",
    );
    expect(a.todos.collection.get(id)?.title).toBe("made offline");
    expect(
      await server.container.syncStore.findChange(WORKSPACE, id),
    ).toMatchObject({
      snapshot: { title: "made offline" },
    });
    expect(await a.container.syncMetaRepository.getCursor()).toBe(1);

    const b = await openBrowser("b");
    expect(b.todos.collection.get(id)?.title).toBe("made offline");
  });

  it("quarantines a rejected event and rolls the row back to the server's view without moving the cursor", async () => {
    const a = await openBrowser("a");
    const { id, transaction } = a.actions.createTodo("server");
    await transaction.isPersisted.promise;
    // Synced = the server's echo has come back and stamped the row.
    await vi.waitFor(async () => {
      expect(await a.container.syncMetaRepository.getCursor()).toBe(1);
    });
    const cursorBefore = 1;

    rejectPushes = true;
    await a.actions.renameTodo(id, "local only").isPersisted.promise;
    expect(a.todos.collection.get(id)?.title).toBe("local only");

    await waitFor(
      () => a.sync.status.get().quarantined.length === 1,
      3_000,
      "quarantine",
    );
    await waitFor(
      () => a.todos.collection.get(id)?.title === "server",
      2_000,
      "rollback",
    );
    expect(a.sync.status.get().quarantined[0]?.entries[0]?.lastError).toMatch(
      /TEST_REJECTION/,
    );
    expect(await a.container.syncMetaRepository.getCursor()).toBe(cursorBefore);
  });

  it("reports `unauthorized` without a session and keeps the local data", async () => {
    const a = await openBrowser("a", { userId: null });
    expect(a.sync.status.get().state).toBe("unauthorized");

    const { id, transaction } = a.actions.createTodo("kept locally");
    await transaction.isPersisted.promise;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(a.todos.collection.get(id)?.title).toBe("kept locally");
    expect(a.sync.status.get().pending).toBe(1);
    expect(a.sync.status.get().leader).toBe(false);
  });

  it("reports `forbidden` to a non-member and stops relaying", async () => {
    const a = await openBrowser("a", { userId: BOB });
    expect(a.sync.status.get().state).toBe("forbidden");

    await a.actions.createTodo("not mine").transaction.isPersisted.promise;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(a.sync.status.get().pending).toBe(1);
    expect(a.sync.status.get().leader).toBe(false);
    expect(await a.container.syncMetaRepository.getCursor()).toBeNull();
  });

  it("stops relaying and reports `outdated` on a protocol mismatch", async () => {
    const a = await openBrowser("a", { protocolVersion: 0 });
    expect(a.sync.status.get().state).toBe("outdated");

    await a.actions.createTodo("stuck").transaction.isPersisted.promise;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(a.sync.status.get().pending).toBe(1);
    expect(a.sync.status.get().leader).toBe(false);
    expect(await a.container.syncMetaRepository.getCursor()).toBeNull();
  });
});
