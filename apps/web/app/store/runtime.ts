import {
  deleteIndexedDb,
  listIndexedDbWorkspaces,
} from "@repo/core/adapters/indexeddb/client";
import {
  type BrowserRuntime,
  createBrowserContainer,
} from "@repo/core/application/di/browser";
import type { BrowserContainer } from "@repo/core/application/di/types";
import type { Logger } from "@repo/core/application/ports/logger";
import type { UnprocessedCounts } from "@repo/core/application/ports/outboxRepository";
import type { RelayTrigger } from "@repo/core/application/ports/relayTrigger";
import { bootstrap } from "@repo/core/application/sync/bootstrap";
import {
  type SyncGateway,
  UnreachableSyncGateway,
} from "@repo/core/application/sync/gateway";
import { createBroadcastTabChannel } from "@/sync/broadcastTabChannel";
import type {
  LeaderLock,
  SyncState,
  TabChannel,
  Visibility,
} from "@/sync/ports";
import { createRelayRunner, type RelayRunner } from "@/sync/relayRunner";
import {
  createSyncStatusStore,
  type SyncStatusStore,
} from "@/sync/statusStore";
import { createWebLocksLeaderLock } from "@/sync/webLocksLeaderLock";
import { createTodoActions, type TodoActions } from "./todoActions";
import { createTodoStore, type TodoStore } from "./todoCollection";

export type SyncControls = Readonly<{
  status: SyncStatusStore;
  /** Wake the relay (e.g. on the `online` event). */
  kick: () => void;
  /** Forward `visibilitychange` so leadership follows the visible tab. */
  onVisibilityChange: () => void;
  requeueQuarantined: (aggregateId: string) => Promise<void>;
  discardQuarantined: (aggregateId: string) => Promise<void>;
}>;

export type LogoutResult =
  | { kind: "done" }
  | { kind: "unsynced"; pending: number; quarantined: number };

export type AppRuntime = Readonly<{
  container: BrowserContainer;
  todos: TodoStore;
  actions: TodoActions;
  sync: SyncControls;
  /**
   * Deletes every workspace database this user has on this browser — but
   * only once every local change in all of them has reached the server.
   * With unsynced rows anywhere it returns `unsynced` and changes
   * nothing; pass `discardUnsynced` to drop them deliberately.
   */
  logout: (options?: { discardUnsynced?: boolean }) => Promise<LogoutResult>;
  /** Stops the relay and releases the connection; the data stays. */
  close: () => Promise<void>;
}>;

export type BootstrapRuntimeOptions = Readonly<{
  /**
   * Together they name the workspace database to open
   * (`spa-template:<userId>:<workspaceId>`). The gateway carries the
   * same two ids to the server; they are one value each in the app and
   * only differ in tests that fake several browsers.
   */
  userId: string;
  workspaceId: string;
  onVersionChange?: () => void;
  logger?: Logger;
  gateway?: SyncGateway;
  lock?: LeaderLock;
  channel?: TabChannel;
  visibility?: () => Visibility;
  pollIntervalMs?: number;
}>;

/**
 * Startup, steps 2–7 of the sequence in `docs/architecture_spa.md`: open
 * the workspace database, wire the container, pull the initial snapshot
 * if this replica has never synced (a cursor means "we have something to
 * show" and skips the network entirely), create the read model that
 * hydrates from the local store, then join the tab channel and queue for
 * leadership. A first start that cannot reach the server proceeds with
 * an empty store; the leader bootstraps once the server is reachable.
 * A first start the server refuses (`401` / `403`) also proceeds with an
 * empty store and reports it in the status, so the route guard can send
 * the user to sign in or pick another workspace.
 */
export async function bootstrapRuntime(
  options: BootstrapRuntimeOptions,
): Promise<AppRuntime> {
  requestPersistentStorage();
  const { userId, workspaceId } = options;
  const gateway = options.gateway ?? UnreachableSyncGateway;

  // The unit of work kicks the relay after every commit; the runner that
  // receives the kick is created after the container it belongs to.
  let runnerRef: RelayRunner | null = null;
  const relayTrigger: RelayTrigger = { kick: () => runnerRef?.kick() };

  const browser: BrowserRuntime = await createBrowserContainer({
    userId,
    workspaceId,
    relayTrigger,
    ...(options.onVersionChange !== undefined
      ? { onVersionChange: options.onVersionChange }
      : {}),
    ...(options.logger !== undefined ? { logger: options.logger } : {}),
  });
  const { container } = browser;

  const status = createSyncStatusStore();
  if ((await container.syncMetaRepository.getCursor()) === null) {
    const outcome = await bootstrap(container, gateway);
    status.set({ state: initialState(outcome.kind) });
  }

  const channel = options.channel ?? createBroadcastTabChannel(workspaceId);
  const lock = options.lock ?? createWebLocksLeaderLock(workspaceId);
  const todos = createTodoStore(container);

  const runner = createRelayRunner({
    container,
    gateway,
    lock,
    channel,
    status,
    visibility: options.visibility ?? documentVisibility,
    onRemoteChanged: todos.refresh,
    onResync: todos.reload,
    ...(options.pollIntervalMs !== undefined
      ? { pollIntervalMs: options.pollIntervalMs }
      : {}),
  });
  runnerRef = runner;

  const actions = createTodoActions({
    container,
    todos,
    onCommitted: (aggregateIds) =>
      channel.post({ type: "changed", aggregateIds: [...aggregateIds] }),
  });

  runner.start();

  const teardown = async (): Promise<void> => {
    await runner.stop();
    channel.close();
    await todos.collection.cleanup();
  };

  const afterOutboxChange = async (): Promise<void> => {
    runner.kick();
    await runner.refreshStatus();
  };

  return {
    container,
    todos,
    actions,
    sync: {
      status,
      kick: () => runner.kick(),
      onVisibilityChange: () => runner.onVisibilityChange(),
      requeueQuarantined: async (aggregateId) => {
        await container.outboxRepository.requeueQuarantined(aggregateId);
        await afterOutboxChange();
      },
      discardQuarantined: async (aggregateId) => {
        await container.outboxRepository.discardQuarantined(aggregateId);
        await afterOutboxChange();
      },
    },
    logout: async (logoutOptions = {}) => {
      // The other workspaces this user switched away from are still on
      // disk; they go too, and their outboxes count the same as ours.
      const others = (await listIndexedDbWorkspaces(userId)).filter(
        (other) => other !== workspaceId,
      );
      const counts = {
        ...(await container.outboxRepository.countUnprocessed()),
      };
      for (const other of others) {
        const there = await countUnprocessedIn(userId, other, options.logger);
        counts.pending += there.pending;
        counts.quarantined += there.quarantined;
      }
      if (
        counts.pending + counts.quarantined > 0 &&
        logoutOptions.discardUnsynced !== true
      ) {
        return { kind: "unsynced", ...counts };
      }
      await teardown();
      await browser.destroy();
      for (const other of others) await deleteIndexedDb(userId, other);
      return { kind: "done" };
    },
    close: async () => {
      await teardown();
      browser.close();
    },
  };
}

function initialState(
  outcome: "done" | "unreachable" | "unauthorized" | "forbidden" | "outdated",
): SyncState {
  switch (outcome) {
    case "done":
      return "online";
    case "unreachable":
      return "offline";
    case "unauthorized":
    case "forbidden":
    case "outdated":
      return outcome;
  }
}

async function countUnprocessedIn(
  userId: string,
  workspaceId: string,
  logger: Logger | undefined,
): Promise<UnprocessedCounts> {
  const other = await createBrowserContainer({
    userId,
    workspaceId,
    ...(logger !== undefined ? { logger } : {}),
  });
  try {
    return await other.container.outboxRepository.countUnprocessed();
  } finally {
    other.close();
  }
}

function documentVisibility(): Visibility {
  if (typeof document === "undefined") return "visible";
  return document.visibilityState === "hidden" ? "hidden" : "visible";
}

// Best effort: without persistence the browser may evict the database
// under storage pressure. The outcome is advisory only — a denied request
// changes nothing about how the app behaves.
function requestPersistentStorage(): void {
  if (typeof navigator === "undefined") return;
  const storage = navigator.storage;
  if (storage === undefined || typeof storage.persist !== "function") return;
  storage.persist().catch(() => {});
}
