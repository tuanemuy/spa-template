import type {
  RelayContainer,
  ReplicaContainer,
} from "@repo/core/application/di/types";
import type { UnprocessedCounts } from "@repo/core/application/ports/outboxRepository";
import { applyRemoteChange } from "@repo/core/application/sync/applyRemoteChange";
import type { SyncChange } from "@repo/core/application/sync/change";
import { createDownlink } from "@repo/core/application/sync/downlink";
import type { SyncGateway } from "@repo/core/application/sync/gateway";
import {
  createRelayDispatcher,
  type TransportState,
} from "@repo/core/application/sync/relayDispatcher";
import {
  type PermanentFailure,
  processOutboxEvents,
} from "@repo/core/application/workers/eventRelayWorker";
import {
  DEFAULT_OUTBOX_RETENTION_MS,
  pruneOutbox,
} from "@repo/core/application/workers/outboxPrune";
import type {
  LeaderLease,
  LeaderLock,
  TabChannel,
  TabMessage,
  Visibility,
} from "./ports";
import type { SyncStatusStore } from "./statusStore";

export type RelayRunnerDeps = Readonly<{
  container: RelayContainer & ReplicaContainer;
  gateway: SyncGateway;
  lock: LeaderLock;
  channel: TabChannel;
  status: SyncStatusStore;
  visibility: () => Visibility;
  /** These aggregates changed locally (another tab, or the server); re-read them into the read model. */
  onRemoteChanged: (aggregateIds: readonly string[]) => Promise<void>;
  /** The local store was rebuilt from a server snapshot; re-hydrate everything. */
  onResync: () => Promise<void>;
  /** How long the leader idles between ticks when nothing kicks it. */
  pollIntervalMs?: number;
  pruneIntervalMs?: number;
  retentionMs?: number;
}>;

export type RelayRunner = Readonly<{
  start(): void;
  stop(): Promise<void>;
  /** Wakes the leader's relay loop — locally if this tab leads, else over the channel. */
  kick(): void;
  /** Call on `visibilitychange`; a newly visible follower asks the leader to hand off. */
  onVisibilityChange(): void;
  /** Re-reads outbox counts and the quarantine list into the status store. */
  refreshStatus(): Promise<void>;
}>;

export const DEFAULT_POLL_INTERVAL_MS = 15_000;
const DEFAULT_PRUNE_INTERVAL_MS = 60 * 60 * 1000;

type LoopExit = "stopped" | "handoff" | "halted" | "lost";

/**
 * Per-tab sync coordinator.
 *
 * Every tab subscribes to the `TabChannel` and queues for the
 * `LeaderLock`; only the tab holding the lock runs the relay loop
 * (`processOutboxEvents` → `SyncGateway.push` → `finalize`), keeps the
 * downlink (subscription + catch-up pulls) open, and publishes `status`.
 * A tick runs right after acquiring the lock, on every `kick`, and on a
 * fallback poll; while the subscription is down, each tick also pulls.
 * `unauthorized` / `forbidden` / `outdated` halt the loop and release the lock; a
 * hidden leader that receives a `handoff` finishes its tick, releases,
 * and re-queues behind the visible tab.
 *
 * Changes the server sends back — live commits, catch-up pages, and the
 * snapshots riding along `rejected` push results — are applied through
 * `applyRemoteChange` and announced to the other tabs as `changed`, the
 * same message a local mutation sends.
 *
 * DOM-free by construction (visibility and the channel/lock are ports),
 * so the whole coordination runs under Node with fakes.
 */
export function createRelayRunner(deps: RelayRunnerDeps): RelayRunner {
  const { container, channel, lock, status } = deps;
  const { logger, outboxRepository } = container;
  const pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const pruneIntervalMs = deps.pruneIntervalMs ?? DEFAULT_PRUNE_INTERVAL_MS;
  const retentionMs = deps.retentionMs ?? DEFAULT_OUTBOX_RETENTION_MS;

  let stopped = false;
  let leadership: Promise<void> | null = null;
  let acquisition: AbortController | null = null;
  let unsubscribe: (() => void) | null = null;

  let transport: TransportState = "offline";
  let kicked = false;
  let handoffRequested = false;
  let wake: (() => void) | null = null;
  let lastPrunedAt: number | null = null;

  const onTransport = (state: TransportState): void => {
    transport = state;
  };

  // `unauthorized` / `forbidden` / `outdated` are properties of this
  // client, not of a request: nothing will succeed until the user signs
  // in again, picks another workspace, or reloads the build, so the loop
  // stops instead of retrying.
  const halted = (): boolean =>
    transport === "unauthorized" ||
    transport === "forbidden" ||
    transport === "outdated";

  const announceChanged = (aggregateIds: readonly string[]): void => {
    if (aggregateIds.length === 0) return;
    channel.post({ type: "changed", aggregateIds: [...aggregateIds] });
    deps.onRemoteChanged(aggregateIds).catch((cause: unknown) => {
      logger.error("[relay] failed to refresh changed rows", { cause });
    });
  };

  const dispatch = createRelayDispatcher({
    gateway: deps.gateway,
    onTransport,
  });

  const downlink = createDownlink({
    container,
    gateway: deps.gateway,
    onTransport,
    onApplied: announceChanged,
    onResync: () => {
      channel.post({ type: "resync" });
      deps.onResync().catch((cause: unknown) => {
        logger.error("[relay] failed to re-hydrate after resync", { cause });
      });
    },
  });

  const signal = (): void => {
    kicked = true;
    wake?.();
  };

  const waitForWake = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const timer = Number.isFinite(ms) ? setTimeout(() => wake?.(), ms) : null;
      wake = () => {
        if (timer !== null) clearTimeout(timer);
        wake = null;
        resolve();
      };
    });

  async function readStatus(): Promise<UnprocessedCounts> {
    const counts = await outboxRepository.countUnprocessed();
    const quarantined = await outboxRepository.listQuarantined();
    status.set({ pending: counts.pending, quarantined });
    return counts;
  }

  // The leader's version of `readStatus`: it also owns the transport
  // state and tells the other tabs.
  async function publishStatus(): Promise<void> {
    const counts = await readStatus();
    status.set({ state: transport });
    channel.post({ type: "status", state: transport, ...counts });
  }

  async function refreshStatus(): Promise<void> {
    await readStatus();
  }

  async function maybePrune(now: number): Promise<void> {
    if (lastPrunedAt !== null && now - lastPrunedAt < pruneIntervalMs) return;
    lastPrunedAt = now;
    await pruneOutbox(container, { retentionMs });
    const cutoff = new Date(now - retentionMs);
    await container.replicaUnitOfWorkProvider.run((ctx) =>
      ctx.pruneSyncedTombstones(cutoff),
    );
  }

  // The snapshot that rides along a `rejected` verdict is the server's
  // view of the aggregate; applying it with the cursor pinned rolls the
  // optimistic state back without claiming earlier seqs were seen.
  async function rollBackRejected(
    permanent: readonly PermanentFailure<SyncChange | null>[],
  ): Promise<void> {
    const changed: string[] = [];
    for (const failure of permanent) {
      const change = failure.detail;
      if (change === null) continue;
      const result = await applyRemoteChange(container, change, {
        advanceCursor: false,
      });
      if (result.kind === "applied") changed.push(change.aggregateId);
    }
    announceChanged(changed);
  }

  async function tick(): Promise<void> {
    try {
      await processOutboxEvents(container, dispatch, {
        onFinalized: async ({ permanent }) => {
          if (permanent.length === 0) return;
          await rollBackRejected(permanent);
        },
      });
      if (!halted() && !downlink.isConnected()) {
        await downlink.connect();
        if (!halted() && !downlink.isConnected()) await downlink.catchUp();
      }
      await maybePrune(container.clock.now().getTime());
    } catch (cause) {
      logger.error("[relay] tick failed", { cause });
    }
    try {
      await publishStatus();
    } catch (cause) {
      logger.error("[relay] status publish failed", { cause });
    }
  }

  async function leaderLoop(lease: LeaderLease): Promise<LoopExit> {
    status.set({ leader: true });
    try {
      while (true) {
        if (stopped) return "stopped";
        if (!lease.isHeld()) return "lost";
        kicked = false;
        await tick();
        if (halted()) return "halted";
        // `stop()` during the tick found no waiter to wake.
        if (stopped) return "stopped";
        if (handoffRequested && deps.visibility() === "hidden") {
          handoffRequested = false;
          return "handoff";
        }
        if (kicked) continue;
        await waitForWake(pollIntervalMs);
      }
    } finally {
      downlink.disconnect();
      status.set({ leader: false });
    }
  }

  async function runLeadership(): Promise<void> {
    while (!stopped) {
      acquisition = new AbortController();
      let lease: LeaderLease;
      try {
        lease = await lock.acquire(acquisition.signal);
      } catch {
        return;
      }
      acquisition = null;
      const exit = await leaderLoop(lease);
      lease.release();
      if (exit === "halted") return;
      // `handoff` / `lost` / `stopped`: re-queue unless stopping.
    }
  }

  function onMessage(message: TabMessage): void {
    switch (message.type) {
      case "kick":
        signal();
        break;
      case "changed":
        deps.onRemoteChanged(message.aggregateIds).catch((cause: unknown) => {
          logger.error("[relay] failed to apply remote change", { cause });
        });
        break;
      case "resync":
        deps.onResync().catch((cause: unknown) => {
          logger.error("[relay] failed to re-hydrate after resync", { cause });
        });
        break;
      case "status":
        status.set({ state: message.state, pending: message.pending });
        refreshStatus().catch((cause: unknown) => {
          logger.error("[relay] status refresh failed", { cause });
        });
        break;
      case "handoff":
        if (status.get().leader && deps.visibility() === "hidden") {
          handoffRequested = true;
          wake?.();
        }
        break;
    }
  }

  return {
    start: () => {
      if (leadership !== null) return;
      unsubscribe = channel.subscribe(onMessage);
      refreshStatus().catch((cause: unknown) => {
        logger.error("[relay] initial status read failed", { cause });
      });
      leadership = runLeadership();
    },
    stop: async () => {
      stopped = true;
      acquisition?.abort(new Error("relay runner stopped"));
      wake?.();
      await leadership;
      unsubscribe?.();
      unsubscribe = null;
    },
    kick: () => {
      channel.post({ type: "kick" });
      signal();
    },
    onVisibilityChange: () => {
      if (deps.visibility() === "visible" && !status.get().leader) {
        channel.post({ type: "handoff" });
      }
    },
    refreshStatus,
  };
}
