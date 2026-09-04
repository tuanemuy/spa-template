import type { TodoState } from "@repo/core/domain/todo/applyEvent";
import type { TodoId } from "@repo/core/domain/todo/valueObject";
import type { OutboxEntry } from "./outboxRepository";

/** A local row together with the server `seq` it was last synced at. */
export type ReplicaTodoState = Readonly<{
  state: TodoState;
  /** `null` until the server's snapshot of this aggregate has been applied. */
  syncSeq: number | null;
}>;

/**
 * Everything the replica needs inside one transaction to take a server
 * change on board: the aggregate's local row (tombstones included), the
 * outbox rows still to be pushed for it, and the sync cursor. The
 * transaction spans all three stores so "write the snapshot, fold the
 * pending events on top, advance the cursor" either lands whole or not
 * at all.
 *
 * The same rules as `UnitOfWorkContext` apply: only `await` methods of
 * this context inside `run`.
 */
export interface ReplicaUnitOfWorkContext {
  findState(id: TodoId): Promise<ReplicaTodoState | null>;
  /**
   * Overwrites the aggregate's row. No OCC — the caller is reconciling
   * with the server, which is authoritative. `syncSeq === null` marks a
   * row rebuilt from pending local events alone.
   */
  replaceState(state: TodoState, syncSeq: number | null): Promise<void>;
  /**
   * The aggregate's unprocessed, non-quarantined outbox rows in insertion
   * order — the events to replay on top of the server's snapshot.
   * Quarantined rows are excluded on purpose: they are what a rejection
   * rolls back.
   */
  pendingEvents(aggregateId: string): Promise<readonly OutboxEntry[]>;
  /** Aggregates with at least one pending row, ordered by their first row. */
  pendingAggregateIds(): Promise<readonly string[]>;
  /** Drops every local row (bootstrap rebuilds them from the snapshot). */
  clearStates(): Promise<void>;
  /**
   * Deletes tombstones the server has acknowledged (`syncSeq` set) that
   * have no pending rows and are older than `olderThan`.
   */
  pruneSyncedTombstones(olderThan: Date): Promise<{ deleted: number }>;
  getCursor(): Promise<number | null>;
  setCursor(cursor: number): Promise<void>;
}

export interface ReplicaUnitOfWorkProvider {
  run<T>(fn: (ctx: ReplicaUnitOfWorkContext) => Promise<T>): Promise<T>;
}
