import type { DomainEvent, EventId } from "@repo/core/domain/common/event";
import type { SyncChange } from "./change";

/**
 * Per-event verdict from `POST /sync/push`. `retryable` covers "not yet"
 * (the aggregate's `created` has not arrived, a concurrent writer won the
 * row); `rejected` is final and carries the server's current view of the
 * aggregate so the client can roll its optimistic state back onto it.
 */
export type PushResult =
  | { readonly kind: "applied"; readonly id: EventId }
  | { readonly kind: "noop"; readonly id: EventId }
  | {
      readonly kind: "retryable";
      readonly id: EventId;
      readonly reason: string;
    }
  | {
      readonly kind: "rejected";
      readonly id: EventId;
      readonly reason: string;
      readonly change: SyncChange | null;
    };

/**
 * Whole-request outcome of a push. The transport-level variants are
 * deliberately not per-event: the request as a whole either reached the
 * server or it did not, and `unauthorized` (no session), `forbidden`
 * (not a member of this workspace) and `outdated` are properties of this
 * client, not of any event.
 */
export type PushOutcome =
  | { readonly kind: "ok"; readonly results: readonly PushResult[] }
  | { readonly kind: "unreachable"; readonly cause: unknown }
  | { readonly kind: "unauthorized" }
  | { readonly kind: "forbidden" }
  | { readonly kind: "outdated" };

export type PullArgs = Readonly<{
  /** Highest `seq` this replica has applied; `0` asks for a full snapshot. */
  since: number;
  limit?: number;
}>;

/**
 * One page of `GET /sync/pull`. `gone` means the server has pruned
 * tombstones newer than `since`, so the replica can no longer catch up
 * incrementally and must bootstrap again.
 */
export type PullOutcome =
  | {
      readonly kind: "ok";
      readonly changes: readonly SyncChange[];
      readonly cursor: number;
      readonly hasMore: boolean;
    }
  | { readonly kind: "gone" }
  | { readonly kind: "unreachable"; readonly cause: unknown }
  | { readonly kind: "unauthorized" }
  | { readonly kind: "forbidden" }
  | { readonly kind: "outdated" };

export type SubscribeHandlers = Readonly<{
  /**
   * The server registered this connection. Every commit from now on
   * reaches `onChange`; anything earlier has to be pulled.
   */
  onReady: () => void;
  onChange: (change: SyncChange) => void;
  /** The connection dropped, or never opened. Called at most once. */
  onClose: () => void;
}>;

export type SyncSubscription = Readonly<{
  close(): void;
}>;

/**
 * Client-side port to the sync server. Implementations translate
 * transport failures into the outcome variants and never throw; the
 * relay treats a thrown gateway as `unreachable`.
 */
export interface SyncGateway {
  push(events: readonly DomainEvent[]): Promise<PushOutcome>;
  pull(args: PullArgs): Promise<PullOutcome>;
  subscribe(handlers: SubscribeHandlers): SyncSubscription;
}

/**
 * Stand-in for a deployment without a sync server. Every push and pull
 * is `unreachable` and a subscription closes immediately, so the outbox
 * accumulates (never failing, never quarantining) and the status
 * indicator reads offline.
 */
export const UnreachableSyncGateway: SyncGateway = {
  push: async () => ({
    kind: "unreachable",
    cause: new Error("No sync server is configured"),
  }),
  pull: async () => ({
    kind: "unreachable",
    cause: new Error("No sync server is configured"),
  }),
  subscribe: (handlers) => {
    let closed = false;
    queueMicrotask(() => {
      if (closed) return;
      closed = true;
      handlers.onClose();
    });
    return {
      close: () => {
        closed = true;
      },
    };
  },
};
