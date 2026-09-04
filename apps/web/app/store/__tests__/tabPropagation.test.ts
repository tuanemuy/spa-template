import "fake-indexeddb/auto";
import {
  deleteIndexedDb,
  listIndexedDbWorkspaces,
} from "@repo/core/adapters/indexeddb/client";
import type { Logger } from "@repo/core/application/ports/logger";
import { afterEach, describe, expect, it } from "vitest";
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

/**
 * Two full runtimes ("tabs") over one workspace database, joined by the
 * fake bus and lock. This is the Phase 3 acceptance check: a mutation in
 * one tab shows up in the other tab's read model without either touching
 * the network.
 */
async function openTabs(): Promise<[AppRuntime, AppRuntime]> {
  sequence += 1;
  // One user per test: `logout` sweeps every database of the user, so
  // sharing one across tests would let them see each other's outboxes.
  const userId = `tabs-user-${Date.now()}-${sequence}`;
  const workspaceId = `tabs-test-${Date.now()}-${sequence}`;
  const bus = createFakeTabBus();
  const locks = createFakeLockManager();
  const open = () =>
    bootstrapRuntime({
      userId,
      workspaceId,
      logger: silentLogger,
      channel: bus.connect(),
      lock: locks.lock,
      visibility: () => "visible",
      pollIntervalMs: 60_000,
    });
  const a = await open();
  const b = await open();
  cleanups.push(async () => {
    await a.close();
    await b.close();
    await deleteIndexedDb(userId, workspaceId);
  });
  await Promise.all([
    a.todos.collection.preload(),
    b.todos.collection.preload(),
  ]);
  return [a, b];
}

describe("mutations propagate between tabs", () => {
  it("add, rename, toggle and delete in tab A are reflected in tab B", async () => {
    const [a, b] = await openTabs();

    const { id, transaction } = a.actions.createTodo("shared");
    await transaction.isPersisted.promise;
    await waitFor(() => b.todos.collection.has(id), 2_000, "B to see the add");
    expect(b.todos.collection.get(id)?.title).toBe("shared");

    await a.actions.renameTodo(id, "renamed").isPersisted.promise;
    await waitFor(
      () => b.todos.collection.get(id)?.title === "renamed",
      2_000,
      "B to see the rename",
    );

    await a.actions.setTodoStatus(id, "completed").isPersisted.promise;
    await waitFor(
      () => b.todos.collection.get(id)?.status === "completed",
      2_000,
      "B to see the toggle",
    );

    await a.actions.deleteTodo(id).isPersisted.promise;
    await waitFor(
      () => !b.todos.collection.has(id),
      2_000,
      "B to see the delete",
    );
    expect(a.todos.collection.has(id)).toBe(false);
  });

  it("both tabs report the unsynced count, and logout refuses while it is non-zero", async () => {
    const [a, b] = await openTabs();

    await a.actions.createTodo("unsynced").transaction.isPersisted.promise;

    await waitFor(
      () =>
        a.sync.status.get().pending === 1 && b.sync.status.get().pending === 1,
      2_000,
      "pending count on both tabs",
    );
    expect(a.sync.status.get().state).toBe("offline");

    const refused = await b.logout();
    expect(refused).toEqual({ kind: "unsynced", pending: 1, quarantined: 0 });
    // Nothing was torn down: B still reads the row.
    expect(b.todos.collection.size).toBe(1);
  });

  it("logout counts and deletes every workspace database of the user, not only the current one", async () => {
    sequence += 1;
    const userId = `tabs-user-${Date.now()}-${sequence}`;
    const open = (workspaceId: string) =>
      bootstrapRuntime({
        userId,
        workspaceId,
        logger: silentLogger,
        channel: createFakeTabBus().connect(),
        lock: createFakeLockManager().lock,
        visibility: () => "visible",
        pollIntervalMs: 60_000,
      });
    const first = await open("first");
    await first.actions.createTodo("left behind").transaction.isPersisted
      .promise;
    await first.close();
    const second = await open("second");
    cleanups.push(async () => {
      for (const workspaceId of await listIndexedDbWorkspaces(userId)) {
        await deleteIndexedDb(userId, workspaceId);
      }
    });

    expect(await listIndexedDbWorkspaces(userId)).toEqual(["first", "second"]);
    expect(await second.logout()).toEqual({
      kind: "unsynced",
      pending: 1,
      quarantined: 0,
    });
    expect(await second.logout({ discardUnsynced: true })).toEqual({
      kind: "done",
    });
    expect(await listIndexedDbWorkspaces(userId)).toEqual([]);
  });

  it("requeue and discard of a quarantined aggregate are visible to the other tab", async () => {
    const [a, b] = await openTabs();
    const { container } = a;
    const { id, transaction } = a.actions.createTodo("held");
    await transaction.isPersisted.promise;

    // Quarantine the aggregate by hand (the null gateway never fails).
    const [claimed] = await container.outboxRepository.claimPending({
      limit: 10,
      now: new Date(),
      workerId: "test",
      leaseMs: 1_000,
    });
    if (claimed === undefined) throw new Error("expected a claimed row");
    await container.outboxRepository.finalize({
      processed: [],
      failures: [{ id: claimed.id, error: "rejected", nextAttemptAt: null }],
      released: [],
      now: new Date(),
    });
    a.sync.kick();
    await waitFor(
      () => b.sync.status.get().quarantined.length === 1,
      2_000,
      "B to see the quarantine",
    );
    expect(b.sync.status.get().quarantined[0]?.aggregateId).toBe(id);

    await b.sync.requeueQuarantined(id);
    await waitFor(
      () =>
        a.sync.status.get().quarantined.length === 0 &&
        a.sync.status.get().pending === 1,
      2_000,
      "A to see the requeue",
    );

    await container.outboxRepository.finalize({
      processed: [],
      failures: [
        { id: claimed.id, error: "rejected again", nextAttemptAt: null },
      ],
      released: [],
      now: new Date(),
    });
    await a.sync.discardQuarantined(id);
    await waitFor(
      () =>
        b.sync.status.get().quarantined.length === 0 &&
        b.sync.status.get().pending === 0,
      2_000,
      "B to see the discard",
    );
    expect(await container.outboxRepository.countUnprocessed()).toEqual({
      pending: 0,
      quarantined: 0,
    });
  });
});
