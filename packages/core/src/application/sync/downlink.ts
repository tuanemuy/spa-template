import { createSerialQueue } from "@repo/core/lib/serialQueue";
import type { ReplicaContainer } from "../di/types";
import type { EventDecoderRegistry } from "../events/registry";
import { applyRemoteChange } from "./applyRemoteChange";
import { bootstrap } from "./bootstrap";
import type { SyncChange } from "./change";
import type { SyncGateway, SyncSubscription } from "./gateway";
import type { TransportState } from "./relayDispatcher";
import { PULL_DEFAULT_LIMIT } from "./wire";

export type DownlinkDeps = Readonly<{
  container: ReplicaContainer;
  gateway: SyncGateway;
  onTransport: (state: TransportState) => void;
  /** Local rows of these aggregates changed; the read model should re-read them. */
  onApplied: (aggregateIds: readonly string[]) => void;
  /** The local store was rebuilt from a full snapshot. */
  onResync: () => void;
  pageSize?: number;
  decoderRegistry?: EventDecoderRegistry;
}>;

export type Downlink = Readonly<{
  /**
   * Opens the subscription and catches up behind it. Resolves once the
   * catch-up finished, or once the connection failed to open.
   */
  connect(): Promise<void>;
  /**
   * One catch-up over HTTP: a bootstrap when there is no cursor, an
   * incremental pull otherwise. What the leader runs while the
   * subscription is down.
   */
  catchUp(): Promise<void>;
  disconnect(): void;
  isConnected(): boolean;
}>;

/**
 * The server → replica half of sync.
 *
 * Changes arrive on two paths — the subscription for live commits and
 * `pull` for everything committed while the replica was not listening —
 * and the two are joined so nothing is lost or reordered: the
 * subscription is opened first, changes it delivers are buffered until
 * the pull that starts after `ready` has been applied, then the buffer
 * drains in `seq` order. A change that arrives on both paths is applied
 * once (`applyRemoteChange` ignores a `seq` the row already has).
 *
 * `gone` on a pull (the server pruned past the cursor) and a missing
 * cursor both fall back to `bootstrap`.
 */
export function createDownlink(deps: DownlinkDeps): Downlink {
  const { container, gateway } = deps;
  const pageSize = deps.pageSize ?? PULL_DEFAULT_LIMIT;
  const applyOptions = {
    advanceCursor: true,
    ...(deps.decoderRegistry !== undefined
      ? { decoderRegistry: deps.decoderRegistry }
      : {}),
  };
  const bootstrapOptions = {
    pageSize,
    ...(deps.decoderRegistry !== undefined
      ? { decoderRegistry: deps.decoderRegistry }
      : {}),
  };
  const applies = createSerialQueue();

  let subscription: SyncSubscription | null = null;
  let ready = false;
  let buffer: SyncChange[] | null = null;

  async function applyOne(change: SyncChange): Promise<void> {
    const result = await applyRemoteChange(container, change, applyOptions);
    if (result.kind === "applied") deps.onApplied([change.aggregateId]);
  }

  const enqueue = (change: SyncChange): Promise<void> =>
    applies
      .run(() => applyOne(change))
      .catch((cause: unknown) => {
        container.logger.error("[sync] failed to apply remote change", {
          seq: change.seq,
          aggregateId: change.aggregateId,
          cause,
        });
      });

  async function runBootstrap(): Promise<boolean> {
    const outcome = await bootstrap(container, gateway, bootstrapOptions);
    switch (outcome.kind) {
      case "done":
        deps.onTransport("online");
        deps.onResync();
        return true;
      case "unreachable":
        deps.onTransport("offline");
        return false;
      case "unauthorized":
      case "forbidden":
      case "outdated":
        deps.onTransport(outcome.kind);
        return false;
    }
  }

  async function pullFrom(cursor: number): Promise<boolean> {
    let since = cursor;
    while (true) {
      const page = await gateway.pull({ since, limit: pageSize });
      switch (page.kind) {
        case "unreachable":
          deps.onTransport("offline");
          return false;
        case "unauthorized":
        case "forbidden":
        case "outdated":
          deps.onTransport(page.kind);
          return false;
        case "gone":
          return runBootstrap();
        case "ok":
          break;
      }
      deps.onTransport("online");
      for (const change of page.changes) await applyOne(change);
      // An empty page still moves the cursor to the server's head.
      const current = await container.syncMetaRepository.getCursor();
      if (current === null || page.cursor > current) {
        await container.syncMetaRepository.setCursor(page.cursor);
      }
      if (!page.hasMore) return true;
      since = page.cursor;
    }
  }

  // Runs inside the apply queue, so it applies directly rather than
  // enqueueing (which would wait on itself).
  async function catchUpOnce(): Promise<void> {
    const cursor = await container.syncMetaRepository.getCursor();
    if (cursor === null) {
      await runBootstrap();
      return;
    }
    await pullFrom(cursor);
  }

  // Serialised through the apply queue so a catch-up never interleaves
  // with a live change already being applied.
  const catchUp = (): Promise<void> =>
    applies
      .run(async () => {
        await catchUpOnce();
      })
      .catch((cause: unknown) => {
        container.logger.error("[sync] catch-up failed", { cause });
      });

  // Enqueues every buffered change in one synchronous sweep so a live
  // change arriving mid-drain lands behind them, not between them.
  function drainBuffer(): Promise<void> {
    const buffered = buffer ?? [];
    buffer = null;
    buffered.sort((a, b) => a.seq - b.seq);
    return Promise.all(buffered.map(enqueue)).then(() => {});
  }

  function connect(): Promise<void> {
    if (subscription !== null) return catchUp();
    return new Promise<void>((resolve) => {
      let settled = false;
      const settle = (): void => {
        if (settled) return;
        settled = true;
        resolve();
      };
      buffer = [];
      const handle = gateway.subscribe({
        onReady: () => {
          ready = true;
          deps.onTransport("online");
          catchUp().then(drainBuffer).finally(settle);
        },
        onChange: (change) => {
          if (buffer !== null) {
            buffer.push(change);
            return;
          }
          void enqueue(change);
        },
        onClose: () => {
          if (subscription === handle) subscription = null;
          ready = false;
          buffer = null;
          deps.onTransport("offline");
          settle();
        },
      });
      subscription = handle;
    });
  }

  return {
    connect,
    catchUp,
    disconnect: () => {
      const current = subscription;
      subscription = null;
      ready = false;
      buffer = null;
      current?.close();
    },
    isConnected: () => subscription !== null && ready,
  };
}
