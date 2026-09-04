import {
  ConflictError,
  SystemError,
  SystemErrorCode,
} from "@repo/core/application/errors";
import type { Clock } from "@repo/core/application/ports/clock";
import type { IdGenerator } from "@repo/core/application/ports/idGenerator";
import type {
  PullArgs,
  PullResult,
  StoredTodoState,
  SyncApplyContext,
  SyncStore,
} from "@repo/core/application/ports/syncStore";
import type { SyncChange } from "@repo/core/application/sync/change";
import type { EventId } from "@repo/core/domain/common/event";
import { isRehydrationError } from "@repo/core/domain/error";
import { Todo, TodoState } from "@repo/core/domain/todo/entity";
import { TodoId } from "@repo/core/domain/todo/valueObject";
import { and, asc, eq, gt, isNotNull, isNull, lt } from "drizzle-orm";
import type { Database } from "../client";
import {
  processedEvents,
  SYNC_STATE_PRUNED_SEQ,
  SYNC_STATE_SEQ,
  syncState,
  todos,
} from "../schema";
import { withWriteLock } from "../writeLock";
import { mapDbError } from "./helpers";

type TodoRow = typeof todos.$inferSelect;

/**
 * Common surface of the Drizzle handle and a `LibSQLTransaction`, so the
 * same query helpers run inside `apply`'s transaction and outside it.
 */
type TxExecutor = Pick<Database, "select" | "insert" | "update" | "delete">;

function rowToState(row: TodoRow, idGenerator: IdGenerator): TodoState {
  if (!idGenerator.validate(row.id)) {
    throw new SystemError(
      SystemErrorCode.DataIntegrityError,
      `Stored todo has malformed id: ${row.id}`,
    );
  }
  if (row.deletedAt !== null) {
    return TodoState.tombstone(TodoId.create(row.id), row.deletedAt);
  }
  try {
    return Todo.reconstruct(row);
  } catch (error) {
    if (isRehydrationError(error)) {
      throw new SystemError(
        SystemErrorCode.DataIntegrityError,
        "Stored todo violates invariants",
        error,
      );
    }
    throw error;
  }
}

function rowToChange(row: TodoRow, idGenerator: IdGenerator): SyncChange {
  const state = rowToState(row, idGenerator);
  return {
    seq: row.syncSeq,
    aggregateId: row.id,
    snapshot: TodoState.isLive(state)
      ? {
          id: state.id,
          title: state.title,
          status: state.status,
          createdAt: state.createdAt.getTime(),
          updatedAt: state.updatedAt.getTime(),
        }
      : null,
  };
}

async function readCounter(executor: TxExecutor, key: string): Promise<number> {
  const [row] = await executor
    .select({ value: syncState.value })
    .from(syncState)
    .where(eq(syncState.key, key))
    .limit(1);
  return row?.value ?? 0;
}

async function writeCounter(
  executor: TxExecutor,
  key: string,
  value: number,
): Promise<void> {
  await executor
    .insert(syncState)
    .values({ key, value })
    .onConflictDoUpdate({ target: syncState.key, set: { value } });
}

class LibsqlSyncApplyContext implements SyncApplyContext {
  constructor(
    private readonly tx: TxExecutor,
    private readonly workspaceId: string,
    private readonly idGenerator: IdGenerator,
    private readonly clock: Clock,
  ) {}

  isProcessed(eventId: EventId): Promise<boolean> {
    return mapDbError("Failed to look up processed event", async () => {
      const rows = await this.tx
        .select({ id: processedEvents.id })
        .from(processedEvents)
        .where(eq(processedEvents.id, eventId))
        .limit(1);
      return rows.length > 0;
    });
  }

  markProcessed(eventId: EventId): Promise<void> {
    return mapDbError("Failed to record processed event", async () => {
      await this.tx
        .insert(processedEvents)
        .values({ id: eventId, processedAt: this.clock.now() });
    });
  }

  findState(aggregateId: TodoId): Promise<StoredTodoState | null> {
    return mapDbError("Failed to read aggregate", async () => {
      const [row] = await this.tx
        .select()
        .from(todos)
        .where(
          and(
            eq(todos.id, aggregateId),
            eq(todos.workspaceId, this.workspaceId),
          ),
        )
        .limit(1);
      if (row === undefined) return null;
      return { state: rowToState(row, this.idGenerator), syncSeq: row.syncSeq };
    });
  }

  writeState(state: TodoState): Promise<number> {
    return mapDbError("Failed to write aggregate", async () => {
      const seq = (await readCounter(this.tx, SYNC_STATE_SEQ)) + 1;
      await writeCounter(this.tx, SYNC_STATE_SEQ, seq);
      const scoped = and(
        eq(todos.id, state.id),
        eq(todos.workspaceId, this.workspaceId),
      );
      if (TodoState.isTombstone(state)) {
        const result = await this.tx
          .update(todos)
          .set({ deletedAt: state.deletedAt, syncSeq: seq })
          .where(scoped);
        if (result.rowsAffected === 0) throw foreignAggregate(state.id);
        return seq;
      }
      const values = {
        title: state.title,
        status: state.status,
        version: state.version,
        updatedAt: state.updatedAt,
        deletedAt: null,
        syncSeq: seq,
      };
      // The upsert only applies to a row of this workspace; a conflict on
      // an id owned by another workspace changes nothing and is refused.
      const result = await this.tx
        .insert(todos)
        .values({
          id: state.id,
          workspaceId: this.workspaceId,
          createdAt: state.createdAt,
          ...values,
        })
        .onConflictDoUpdate({
          target: todos.id,
          set: values,
          setWhere: eq(todos.workspaceId, this.workspaceId),
        });
      if (result.rowsAffected === 0) throw foreignAggregate(state.id);
      return seq;
    });
  }
}

function foreignAggregate(aggregateId: string): ConflictError {
  return new ConflictError(
    "AGGREGATE_FOREIGN",
    `Aggregate ${aggregateId} belongs to another workspace`,
  );
}

/**
 * libSQL `SyncStore`. `apply` runs its callback inside one interactive
 * transaction under the process-wide write lock, which is what makes
 * the server a single writer: `seq` assignment, the row write and the
 * `processed_events` insert commit together, and two pushes can never
 * interleave.
 */
export class LibsqlSyncStore implements SyncStore {
  constructor(
    private readonly db: Database,
    private readonly idGenerator: IdGenerator,
    private readonly clock: Clock,
  ) {}

  apply<T>(
    workspaceId: string,
    fn: (ctx: SyncApplyContext) => Promise<T>,
  ): Promise<T> {
    // Not wrapped in `mapDbError`: the callback's own errors (a
    // `BusinessRuleError` from the domain) must reach the caller as they
    // are; each context method maps its own driver failures.
    return withWriteLock(this.db, () =>
      this.db.transaction((tx) =>
        fn(
          new LibsqlSyncApplyContext(
            tx,
            workspaceId,
            this.idGenerator,
            this.clock,
          ),
        ),
      ),
    );
  }

  findChange(
    workspaceId: string,
    aggregateId: string,
  ): Promise<SyncChange | null> {
    return mapDbError("Failed to read aggregate", async () => {
      const [row] = await this.db
        .select()
        .from(todos)
        .where(
          and(eq(todos.id, aggregateId), eq(todos.workspaceId, workspaceId)),
        )
        .limit(1);
      return row === undefined ? null : rowToChange(row, this.idGenerator);
    });
  }

  pull(args: PullArgs): Promise<PullResult> {
    const { workspaceId, since, limit } = args;
    return mapDbError("Failed to pull changes", async () => {
      const prunedSeq = await readCounter(this.db, SYNC_STATE_PRUNED_SEQ);
      if (since > 0 && since < prunedSeq) return { kind: "gone" };

      const rows = await this.db
        .select()
        .from(todos)
        .where(
          and(
            eq(todos.workspaceId, workspaceId),
            gt(todos.syncSeq, since),
            since === 0 ? isNull(todos.deletedAt) : undefined,
          ),
        )
        .orderBy(asc(todos.syncSeq))
        .limit(limit + 1);
      const hasMore = rows.length > limit;
      const page = hasMore ? rows.slice(0, limit) : rows;
      const last = page[page.length - 1];
      const cursor =
        hasMore && last !== undefined
          ? last.syncSeq
          : Math.max(since, await readCounter(this.db, SYNC_STATE_SEQ));
      return {
        kind: "page",
        changes: page.map((row) => rowToChange(row, this.idGenerator)),
        cursor,
        hasMore,
      };
    });
  }

  pruneTombstones(olderThan: Date): Promise<{ deleted: number }> {
    return mapDbError("Failed to prune tombstones", async () =>
      withWriteLock(this.db, () =>
        this.db.transaction(async (tx) => {
          const rows = await tx
            .delete(todos)
            .where(
              and(isNotNull(todos.deletedAt), lt(todos.deletedAt, olderThan)),
            )
            .returning({ syncSeq: todos.syncSeq });
          if (rows.length === 0) return { deleted: 0 };
          const highest = Math.max(...rows.map((row) => row.syncSeq));
          const pruned = await readCounter(tx, SYNC_STATE_PRUNED_SEQ);
          if (highest > pruned) {
            await writeCounter(tx, SYNC_STATE_PRUNED_SEQ, highest);
          }
          return { deleted: rows.length };
        }),
      ),
    );
  }

  pruneProcessedEvents(olderThan: Date): Promise<{ deleted: number }> {
    return mapDbError("Failed to prune processed events", async () => {
      const rows = await withWriteLock(this.db, () =>
        this.db
          .delete(processedEvents)
          .where(lt(processedEvents.processedAt, olderThan))
          .returning({ id: processedEvents.id }),
      );
      return { deleted: rows.length };
    });
  }
}
