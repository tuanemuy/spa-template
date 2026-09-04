import "fake-indexeddb/auto";
import { deleteIndexedDb } from "@repo/core/adapters/indexeddb/client";
import {
  type BrowserRuntime,
  createBrowserContainer,
} from "@repo/core/application/di/browser";
import type { Logger } from "@repo/core/application/ports/logger";
import type { RelayTrigger } from "@repo/core/application/ports/relayTrigger";
import {
  type PushOutcome,
  type SyncGateway,
  UnreachableSyncGateway,
} from "@repo/core/application/sync/gateway";
import { createTodo } from "@repo/core/application/todo/createTodo";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Visibility } from "../ports";
import { createRelayRunner, type RelayRunner } from "../relayRunner";
import { createSyncStatusStore, type SyncStatusStore } from "../statusStore";
import { createFakeLockManager, createFakeTabBus, waitFor } from "./fakes";

const silentLogger: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

type Tab = Readonly<{
  runtime: BrowserRuntime;
  runner: RelayRunner;
  status: SyncStatusStore;
  onRemoteChanged: ReturnType<typeof vi.fn>;
  setVisibility: (v: Visibility) => void;
}>;

const USER = "relay-user";
let sequence = 0;
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/**
 * One "tab": its own IndexedDB connection to the shared workspace database,
 * its own runner / status store, wired to the shared bus and lock.
 */
async function openTab(
  workspaceId: string,
  shared: {
    bus: ReturnType<typeof createFakeTabBus>;
    locks: ReturnType<typeof createFakeLockManager>;
    gateway: SyncGateway;
  },
  visibility: Visibility = "visible",
): Promise<Tab> {
  let runnerRef: RelayRunner | null = null;
  const relayTrigger: RelayTrigger = { kick: () => runnerRef?.kick() };
  const runtime = await createBrowserContainer({
    userId: USER,
    workspaceId,
    relayTrigger,
    logger: silentLogger,
  });
  const status = createSyncStatusStore();
  const onRemoteChanged = vi.fn(async () => {});
  let current = visibility;
  const channel = shared.bus.connect();
  const runner = createRelayRunner({
    container: runtime.container,
    gateway: shared.gateway,
    lock: shared.locks.lock,
    channel,
    status,
    visibility: () => current,
    onRemoteChanged,
    onResync: async () => {},
    pollIntervalMs: 60_000,
  });
  runnerRef = runner;
  runner.start();
  cleanups.push(async () => {
    await runner.stop();
    channel.close();
    runtime.close();
  });
  return {
    runtime,
    runner,
    status,
    onRemoteChanged,
    setVisibility: (v) => {
      current = v;
      runner.onVisibilityChange();
    },
  };
}

function workspace(): string {
  sequence += 1;
  const id = `relay-test-${Date.now()}-${sequence}`;
  cleanups.push(() => deleteIndexedDb(USER, id));
  return id;
}

function spyGateway(outcome: PushOutcome): SyncGateway & {
  push: ReturnType<typeof vi.fn>;
} {
  return { ...UnreachableSyncGateway, push: vi.fn(async () => outcome) };
}

describe("createRelayRunner", () => {
  it("elects one leader; a follower's commit kicks the leader, which publishes status to every tab", async () => {
    const id = workspace();
    const gateway = spyGateway({
      kind: "unreachable",
      cause: new Error("offline"),
    });
    const shared = {
      bus: createFakeTabBus(),
      locks: createFakeLockManager(),
      gateway,
    };
    const a = await openTab(id, shared);
    const b = await openTab(id, shared);

    await waitFor(() => a.status.get().leader, 2_000, "A to lead");
    expect(b.status.get().leader).toBe(false);

    // A commit on the follower reaches the leader through the channel.
    await createTodo({
      container: b.runtime.container,
      input: { id: b.runtime.container.idGenerator.next(), title: "from B" },
    });

    await waitFor(() => gateway.push.mock.calls.length >= 1, 2_000, "push");
    const pushed = gateway.push.mock.calls[0]?.[0] as readonly {
      type: string;
    }[];
    expect(pushed.map((e) => e.type)).toEqual(["todo.created"]);

    await waitFor(
      () => a.status.get().pending === 1 && b.status.get().pending === 1,
      2_000,
      "status to propagate",
    );
    expect(a.status.get().state).toBe("offline");
    expect(b.status.get().state).toBe("offline");

    // Unreachable spends no retry budget: the row is untouched.
    const rows = await a.runtime.db.getAll("outbox");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.attempts).toBe(0);
    expect(rows[0]?.claimedAt).toBeNull();
  });

  it("delivers changed notifications to the other tabs only", async () => {
    const id = workspace();
    const shared = {
      bus: createFakeTabBus(),
      locks: createFakeLockManager(),
      gateway: UnreachableSyncGateway,
    };
    const a = await openTab(id, shared);
    const b = await openTab(id, shared);

    shared.bus.connect().post({ type: "changed", aggregateIds: ["x", "y"] });

    await waitFor(
      () => b.onRemoteChanged.mock.calls.length === 1,
      2_000,
      "B to be notified",
    );
    expect(b.onRemoteChanged).toHaveBeenCalledWith(["x", "y"]);
    expect(a.onRemoteChanged).toHaveBeenCalledWith(["x", "y"]);
  });

  it("a hidden leader hands leadership to the tab that became visible", async () => {
    const id = workspace();
    const shared = {
      bus: createFakeTabBus(),
      locks: createFakeLockManager(),
      gateway: UnreachableSyncGateway,
    };
    const a = await openTab(id, shared, "hidden");
    await waitFor(() => a.status.get().leader, 2_000, "A to lead");
    const b = await openTab(id, shared, "hidden");
    await waitFor(() => shared.locks.waiting === 1, 2_000, "B to queue");

    b.setVisibility("visible");

    await waitFor(() => b.status.get().leader, 2_000, "B to lead");
    expect(a.status.get().leader).toBe(false);
    // A re-queued behind B rather than dropping out.
    await waitFor(() => shared.locks.waiting === 1, 2_000, "A to re-queue");
  });

  it("stays leader when a handoff arrives while it is visible", async () => {
    const id = workspace();
    const shared = {
      bus: createFakeTabBus(),
      locks: createFakeLockManager(),
      gateway: UnreachableSyncGateway,
    };
    const a = await openTab(id, shared, "visible");
    await waitFor(() => a.status.get().leader, 2_000, "A to lead");
    const b = await openTab(id, shared, "hidden");

    b.setVisibility("visible");
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(a.status.get().leader).toBe(true);
    expect(b.status.get().leader).toBe(false);
  });

  it("halts on unauthorized: reports the state and stops relaying", async () => {
    const id = workspace();
    const gateway = spyGateway({ kind: "unauthorized" });
    const shared = {
      bus: createFakeTabBus(),
      locks: createFakeLockManager(),
      gateway,
    };
    const a = await openTab(id, shared);
    await waitFor(() => a.status.get().leader, 2_000, "A to lead");

    await createTodo({
      container: a.runtime.container,
      input: { id: a.runtime.container.idGenerator.next(), title: "x" },
    });

    await waitFor(
      () => a.status.get().state === "unauthorized",
      2_000,
      "unauthorized",
    );
    await waitFor(() => !a.status.get().leader, 2_000, "A to release");
    expect(gateway.push).toHaveBeenCalledTimes(1);

    a.runner.kick();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(gateway.push).toHaveBeenCalledTimes(1);
    expect(shared.locks.held).toBe(false);
  });

  it("halts on forbidden: the workspace is closed to this user, so nothing is retried", async () => {
    const id = workspace();
    const gateway = spyGateway({ kind: "forbidden" });
    const shared = {
      bus: createFakeTabBus(),
      locks: createFakeLockManager(),
      gateway,
    };
    const a = await openTab(id, shared);
    await waitFor(() => a.status.get().leader, 2_000, "A to lead");

    await createTodo({
      container: a.runtime.container,
      input: { id: a.runtime.container.idGenerator.next(), title: "x" },
    });

    await waitFor(
      () => a.status.get().state === "forbidden",
      2_000,
      "forbidden",
    );
    await waitFor(() => !a.status.get().leader, 2_000, "A to release");
    a.runner.kick();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(gateway.push).toHaveBeenCalledTimes(1);
    expect(shared.locks.held).toBe(false);
  });

  it("halts on outdated: reports the state and releases the lock", async () => {
    const id = workspace();
    const gateway = spyGateway({ kind: "outdated" });
    const shared = {
      bus: createFakeTabBus(),
      locks: createFakeLockManager(),
      gateway,
    };
    const a = await openTab(id, shared);
    await waitFor(() => a.status.get().leader, 2_000, "A to lead");

    await createTodo({
      container: a.runtime.container,
      input: { id: a.runtime.container.idGenerator.next(), title: "x" },
    });

    await waitFor(() => a.status.get().state === "outdated", 2_000, "outdated");
    await waitFor(() => !a.status.get().leader, 2_000, "A to release");
    expect(shared.locks.held).toBe(false);
    expect(gateway.push).toHaveBeenCalledTimes(1);
  });

  it("stop() releases the lock and stops listening", async () => {
    const id = workspace();
    const shared = {
      bus: createFakeTabBus(),
      locks: createFakeLockManager(),
      gateway: UnreachableSyncGateway,
    };
    const a = await openTab(id, shared);
    await waitFor(() => a.status.get().leader, 2_000, "A to lead");

    await a.runner.stop();

    expect(shared.locks.held).toBe(false);
    expect(a.status.get().leader).toBe(false);
    shared.bus.connect().post({ type: "changed", aggregateIds: ["x"] });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(a.onRemoteChanged).not.toHaveBeenCalled();
  });

  it("refreshStatus surfaces quarantined aggregates from the outbox", async () => {
    const id = workspace();
    const shared = {
      bus: createFakeTabBus(),
      locks: createFakeLockManager(),
      gateway: UnreachableSyncGateway,
    };
    const a = await openTab(id, shared);
    const { container } = a.runtime;
    const todoId = container.idGenerator.next();
    await createTodo({ container, input: { id: todoId, title: "held" } });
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

    await a.runner.refreshStatus();

    const { quarantined, pending } = a.status.get();
    expect(pending).toBe(0);
    expect(quarantined.map((g) => g.aggregateId)).toEqual([todoId]);
    expect(quarantined[0]?.entries[0]?.lastError).toBe("rejected");
  });
});
