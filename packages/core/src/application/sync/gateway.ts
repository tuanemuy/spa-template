import type { DomainEvent, EventId } from "@repo/core/domain/common/event";

/**
 * Wire protocol version. Every sync endpoint requires
 * `X-Sync-Protocol: <SYNC_PROTOCOL_VERSION>` and answers `426` on a
 * mismatch; the client then reports `outdated` and stops relaying until
 * it has been reloaded onto the new build.
 */
export const SYNC_PROTOCOL_VERSION = 1;

/** At-rest primitive projection of a live todo as the server holds it. */
export type TodoSnapshot = Readonly<{
  id: string;
  title: string;
  status: "active" | "completed";
  createdAt: number;
  updatedAt: number;
}>;

/**
 * The unit of state-based sync: the server's current snapshot of one
 * aggregate, stamped with the monotonically increasing `seq` at which it
 * was last written. `snapshot === null` is a tombstone.
 */
export type SyncChange = Readonly<{
  seq: number;
  aggregateId: string;
  snapshot: TodoSnapshot | null;
}>;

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
 * server or it did not, and `unauthorized` / `outdated` are properties of
 * this client, not of any event.
 */
export type PushOutcome =
  | { readonly kind: "ok"; readonly results: readonly PushResult[] }
  | { readonly kind: "unreachable"; readonly cause: unknown }
  | { readonly kind: "unauthorized" }
  | { readonly kind: "outdated" };

/**
 * Client-side port to the sync server. Implementations translate
 * transport failures into `PushOutcome` variants and never throw; the
 * relay treats a thrown gateway as `unreachable`.
 */
export interface SyncGateway {
  push(events: readonly DomainEvent[]): Promise<PushOutcome>;
}

/**
 * Stand-in for a deployment without a sync server. Every push is
 * `unreachable`, so the outbox accumulates (never failing, never
 * quarantining) and the status indicator reads offline.
 */
export const UnreachableSyncGateway: SyncGateway = {
  push: async () => ({
    kind: "unreachable",
    cause: new Error("No sync server is configured"),
  }),
};
