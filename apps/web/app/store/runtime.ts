import {
  type BrowserRuntime,
  createBrowserContainer,
} from "@repo/core/application/di/browser";
import type { BrowserContainer } from "@repo/core/application/di/types";
import type { Logger } from "@repo/core/application/ports/logger";
import type { RelayTrigger } from "@repo/core/application/ports/relayTrigger";
import {
  type SyncGateway,
  UnreachableSyncGateway,
} from "@repo/core/application/sync/gateway";
import { createBroadcastTabChannel } from "@/sync/broadcastTabChannel";
import type { LeaderLock, TabChannel, Visibility } from "@/sync/ports";
import { createRelayRunner, type RelayRunner } from "@/sync/relayRunner";
import {
  createSyncStatusStore,
  type SyncStatusStore,
} from "@/sync/statusStore";
import { createWebLocksLeaderLock } from "@/sync/webLocksLeaderLock";
import { createTodoActions, type TodoActions } from "./todoActions";
import { createTodoStore, type TodoStore } from "./todoCollection";

export const DEFAULT_WORKSPACE_ID = "default";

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
   * Deletes the workspace database — but only once every local change
   * has reached the server. With unsynced rows it returns `unsynced` and
   * changes nothing; pass `discardUnsynced` to drop them deliberately.
   */
  logout: (options?: { discardUnsynced?: boolean }) => Promise<LogoutResult>;
  /** Stops the relay and releases the connection; the data stays. */
  close: () => Promise<void>;
}>;

export type BootstrapRuntimeOptions = Readonly<{
  workspaceId?: string;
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
 * the workspace database, wire the container, create the read model that
 * hydrates from it, then join the tab channel and queue for leadership.
 * Nothing here touches the network; the leader's first relay tick is the
 * first request, and with no sync server configured it never leaves the
 * browser.
 */
export async function bootstrapRuntime(
  options: BootstrapRuntimeOptions = {},
): Promise<AppRuntime> {
  requestPersistentStorage();
  const workspaceId = options.workspaceId ?? DEFAULT_WORKSPACE_ID;

  // The unit of work kicks the relay after every commit; the runner that
  // receives the kick is created after the container it belongs to.
  let runnerRef: RelayRunner | null = null;
  const relayTrigger: RelayTrigger = { kick: () => runnerRef?.kick() };

  const browser: BrowserRuntime = await createBrowserContainer({
    workspaceId,
    relayTrigger,
    ...(options.onVersionChange !== undefined
      ? { onVersionChange: options.onVersionChange }
      : {}),
    ...(options.logger !== undefined ? { logger: options.logger } : {}),
  });
  const { container } = browser;

  const channel = options.channel ?? createBroadcastTabChannel(workspaceId);
  const lock = options.lock ?? createWebLocksLeaderLock(workspaceId);
  const status = createSyncStatusStore();
  const todos = createTodoStore(container);

  const runner = createRelayRunner({
    container,
    gateway: options.gateway ?? UnreachableSyncGateway,
    lock,
    channel,
    status,
    visibility: options.visibility ?? documentVisibility,
    onRemoteChanged: todos.refresh,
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
      const counts = await container.outboxRepository.countUnprocessed();
      const unsynced = counts.pending + counts.quarantined;
      if (unsynced > 0 && logoutOptions.discardUnsynced !== true) {
        return { kind: "unsynced", ...counts };
      }
      await teardown();
      await browser.destroy();
      return { kind: "done" };
    },
    close: async () => {
      await teardown();
      browser.close();
    },
  };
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
