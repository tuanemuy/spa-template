import type { EventId } from "@repo/core/domain/common/event";
import type { TodoState } from "@repo/core/domain/todo/entity";
import type { TodoId } from "@repo/core/domain/todo/valueObject";
import type { SyncChange } from "../sync/change";

/** An aggregate as the server holds it, with the `seq` of its last write. */
export type StoredTodoState = Readonly<{
  state: TodoState;
  syncSeq: number;
}>;

/**
 * What `applyPushedEvent` may touch inside one server transaction. Only
 * `await` methods of this context inside `apply`. Every read and write
 * is scoped to the workspace `apply` was opened for: an aggregate that
 * belongs to another workspace reads as unknown and cannot be written.
 */
export interface SyncApplyContext {
  isProcessed(eventId: EventId): Promise<boolean>;
  markProcessed(eventId: EventId): Promise<void>;
  /** Tombstones included — the server must tell "deleted" from "unknown". */
  findState(aggregateId: TodoId): Promise<StoredTodoState | null>;
  /**
   * Persists `state` at the next `sync_seq` and returns that seq. Throws
   * a `ConflictError` if the aggregate id is taken by another workspace.
   */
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

export type PullArgs = Readonly<{
  workspaceId: string;
  since: number;
  limit: number;
}>;

/**
 * Server-side sync state: one snapshot per aggregate stamped with a
 * monotonically increasing `sync_seq`, plus the set of applied event
 * ids for at-least-once deduplication.
 *
 * `sync_seq` is one counter for the whole server; workspaces partition
 * the rows, not the sequence. A replica's cursor therefore compares
 * against the global head, and a pull filters to the replica's
 * workspace.
 *
 * `apply` is the single writer. Implementations serialise it so `seq`
 * assignment and the row write commit together and in order; the
 * broadcast that follows a commit is the caller's job.
 */
export interface SyncStore {
  apply<T>(
    workspaceId: string,
    fn: (ctx: SyncApplyContext) => Promise<T>,
  ): Promise<T>;
  /** Current change of one aggregate; `null` if the workspace has never seen it. */
  findChange(
    workspaceId: string,
    aggregateId: string,
  ): Promise<SyncChange | null>;
  /**
   * Changes of the workspace with `seq > since` in ascending order.
   * `since === 0` is a bootstrap and omits tombstones — a fresh replica
   * has nothing to delete.
   */
  pull(args: PullArgs): Promise<PullResult>;
  /**
   * Drops tombstones deleted before `olderThan` and remembers the highest
   * pruned `seq`, which is what turns later pulls from before it into
   * `gone`.
   */
  pruneTombstones(olderThan: Date): Promise<{ deleted: number }>;
  pruneProcessedEvents(olderThan: Date): Promise<{ deleted: number }>;
}
