import type { RelayContainer } from "@repo/core/application/di/types";
import type {
  SyncChange,
  SyncGateway,
} from "@repo/core/application/sync/gateway";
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
  container: RelayContainer;
  gateway: SyncGateway;
  lock: LeaderLock;
  channel: TabChannel;
  status: SyncStatusStore;
  visibility: () => Visibility;
  /** Another tab committed these aggregates; re-read them into the read model. */
  onRemoteChanged: (aggregateIds: readonly string[]) => Promise<void>;
  /** Server-side rejections with the server's snapshot, per finalized batch. */
  onPermanent?: (
    permanent: readonly PermanentFailure<SyncChange | null>[],
  ) => Promise<void>;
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
 * (`processOutboxEvents` → `SyncGateway.push` → `finalize`) and
 * publishes `status`. A tick runs right after acquiring the lock, on
 * every `kick`, and on a fallback poll. `unauthorized` / `outdated`
 * halt the loop and release the lock; a hidden leader that receives a
 * `handoff` finishes its tick, releases, and re-queues behind the
 * visible tab.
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
  let halted = false;
  let kicked = false;
  let handoffRequested = false;
  let wake: (() => void) | null = null;
  let lastPrunedAt: number | null = null;

  const dispatch = createRelayDispatcher({
    gateway: deps.gateway,
    onTransport: (state) => {
      transport = state;
      if (state === "unauthorized" || state === "outdated") halted = true;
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

  async function refreshStatus(): Promise<void> {
    const counts = await outboxRepository.countUnprocessed();
    const quarantined = await outboxRepository.listQuarantined();
    status.set({ pending: counts.pending, quarantined });
  }

  async function publishStatus(): Promise<void> {
    const counts = await outboxRepository.countUnprocessed();
    const quarantined = await outboxRepository.listQuarantined();
    status.set({ state: transport, pending: counts.pending, quarantined });
    channel.post({
      type: "status",
      state: transport,
      pending: counts.pending,
      quarantined: counts.quarantined,
    });
  }

  async function maybePrune(now: number): Promise<void> {
    if (lastPrunedAt !== null && now - lastPrunedAt < pruneIntervalMs) return;
    lastPrunedAt = now;
    await pruneOutbox(container, { retentionMs });
  }

  async function tick(): Promise<void> {
    try {
      await processOutboxEvents(container, dispatch, {
        onFinalized: async ({ permanent }) => {
          if (permanent.length === 0) return;
          await deps.onPermanent?.(permanent);
        },
      });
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
        if (halted) return "halted";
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
