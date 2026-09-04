import type { EventId } from "@repo/core/domain/common/event";
import type { TodoState } from "@repo/core/domain/todo/applyEvent";
import type { TodoId } from "@repo/core/domain/todo/valueObject";
import type { SyncChange } from "../sync/change";

/** An aggregate as the server holds it, with the `seq` of its last write. */
export type StoredTodoState = Readonly<{
  state: TodoState;
  syncSeq: number;
}>;

/**
 * What `applyPushedEvent` may touch inside one server transaction. Only
 * `await` methods of this context inside `apply`.
 */
export interface SyncApplyContext {
  isProcessed(eventId: EventId): Promise<boolean>;
  markProcessed(eventId: EventId): Promise<void>;
  /** Tombstones included — the server must tell "deleted" from "unknown". */
  findState(aggregateId: TodoId): Promise<StoredTodoState | null>;
  /** Persists `state` at the next `sync_seq` and returns that seq. */
  writeState(state: TodoState): Promise<number>;
}

export type PullPage = Readonly<{
  changes: readonly SyncChange[];
  /**
   * Where the next pull should start. The server's head when the page is
   * the last one, so a replica that catches up lands exactly on the head.
   */
  cursor: number;
  hasMore: boolean;
}>;

export type PullResult =
  | ({ readonly kind: "page" } & PullPage)
  /** `since` predates a pruned tombstone; the replica must bootstrap. */
  | { readonly kind: "gone" };

/**
 * Server-side sync state: one snapshot per aggregate stamped with a
 * monotonically increasing `sync_seq`, plus the set of applied event
 * ids for at-least-once deduplication.
 *
 * `apply` is the single writer. Implementations serialise it so `seq`
 * assignment and the row write commit together and in order; the
 * broadcast that follows a commit is the caller's job.
 */
export interface SyncStore {
  apply<T>(fn: (ctx: SyncApplyContext) => Promise<T>): Promise<T>;
  /** Current change of one aggregate; `null` if the server has never seen it. */
  findChange(aggregateId: string): Promise<SyncChange | null>;
  /**
   * Changes with `seq > since` in ascending order. `since === 0` is a
   * bootstrap and omits tombstones — a fresh replica has nothing to
   * delete.
   */
  pull(args: { since: number; limit: number }): Promise<PullResult>;
  /**
   * Drops tombstones deleted before `olderThan` and remembers the highest
   * pruned `seq`, which is what turns later pulls from before it into
   * `gone`.
   */
  pruneTombstones(olderThan: Date): Promise<{ deleted: number }>;
  pruneProcessedEvents(olderThan: Date): Promise<{ deleted: number }>;
}
