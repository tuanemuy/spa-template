import type { IdGenerator } from "@repo/core/application/ports/idGenerator";
import type { OutboxEntry } from "@repo/core/application/ports/outboxRepository";
import type {
  ReplicaTodoState,
  ReplicaUnitOfWorkContext,
  ReplicaUnitOfWorkProvider,
} from "@repo/core/application/ports/replicaUnitOfWork";
import type { TodoState } from "@repo/core/domain/todo/applyEvent";
import type { TodoId } from "@repo/core/domain/todo/valueObject";
import type { IDBPTransaction } from "idb";
import type { IndexedDbDatabase } from "./client";
import { mapIdbError } from "./helpers";
import {
  isUnprocessed,
  parseOutboxRow,
  toOutboxEntry,
} from "./outboxRepository";
import { type AppDbSchema, META_CURSOR_KEY, type OutboxRow } from "./schema";
import {
  parseTodoStateRow,
  rowToTodoState,
  todoStateToRow,
} from "./todoRepository";

const STORES = ["todos", "outbox", "meta"] as const;

type ReplicaTransaction = IDBPTransaction<
  AppDbSchema,
  ["todos", "outbox", "meta"],
  "readwrite"
>;

function isPending(row: OutboxRow): boolean {
  return isUnprocessed(row) && row.failedAt === null;
}

class IndexedDbReplicaUnitOfWorkContext implements ReplicaUnitOfWorkContext {
  constructor(
    private readonly tx: ReplicaTransaction,
    private readonly idGenerator: IdGenerator,
  ) {}

  findState(id: TodoId): Promise<ReplicaTodoState | null> {
    return mapIdbError("Failed to read todo", async () => {
      const raw = await this.tx.objectStore("todos").get(id);
      if (raw === undefined) return null;
      const row = parseTodoStateRow(raw);
      return {
        state: rowToTodoState(row, this.idGenerator),
        syncSeq: row.syncSeq ?? null,
      };
    });
  }

  replaceState(state: TodoState, syncSeq: number | null): Promise<void> {
    return mapIdbError("Failed to write todo", async () => {
      await this.tx
        .objectStore("todos")
        .put(todoStateToRow(state, syncSeq ?? undefined));
    });
  }

  pendingEvents(aggregateId: string): Promise<readonly OutboxEntry[]> {
    return mapIdbError("Failed to read pending outbox events", async () => {
      const rows = await this.tx
        .objectStore("outbox")
        .index("byAggregateId")
        .getAll(aggregateId);
      // The index yields rows in primary-key (`seq`) order, i.e. insertion order.
      return rows
        .map(parseOutboxRow)
        .filter(isPending)
        .map((row) => toOutboxEntry(row, this.idGenerator));
    });
  }

  pendingAggregateIds(): Promise<readonly string[]> {
    return mapIdbError("Failed to list pending aggregates", async () => {
      const ids: string[] = [];
      const seen = new Set<string>();
      let cursor = await this.tx.objectStore("outbox").openCursor();
      while (cursor !== null) {
        const row = parseOutboxRow(cursor.value);
        if (isPending(row) && !seen.has(row.aggregateId)) {
          seen.add(row.aggregateId);
          ids.push(row.aggregateId);
        }
        cursor = await cursor.continue();
      }
      return ids;
    });
  }

  clearStates(): Promise<void> {
    return mapIdbError("Failed to clear todos", async () => {
      await this.tx.objectStore("todos").clear();
    });
  }

  pruneSyncedTombstones(olderThan: Date): Promise<{ deleted: number }> {
    const cutoff = olderThan.getTime();
    return mapIdbError("Failed to prune tombstones", async () => {
      const byAggregateId = this.tx
        .objectStore("outbox")
        .index("byAggregateId");
      let deleted = 0;
      let cursor = await this.tx.objectStore("todos").openCursor();
      while (cursor !== null) {
        const row = parseTodoStateRow(cursor.value);
        if (
          row.status === "deleted" &&
          row.syncSeq !== undefined &&
          row.deletedAt < cutoff
        ) {
          const outbox = await byAggregateId.getAll(row.id);
          if (!outbox.map(parseOutboxRow).some(isUnprocessed)) {
            await cursor.delete();
            deleted += 1;
          }
        }
        cursor = await cursor.continue();
      }
      return { deleted };
    });
  }

  getCursor(): Promise<number | null> {
    return mapIdbError("Failed to read sync cursor", async () => {
      const row = await this.tx.objectStore("meta").get(META_CURSOR_KEY);
      return row?.value ?? null;
    });
  }

  setCursor(cursor: number): Promise<void> {
    return mapIdbError("Failed to write sync cursor", async () => {
      await this.tx
        .objectStore("meta")
        .put({ key: META_CURSOR_KEY, value: cursor });
    });
  }
}

/**
 * IndexedDB `ReplicaUnitOfWorkProvider`: one `readwrite` transaction over
 * `todos`, `outbox` and `meta`. Same contract as the mutation unit of
 * work — only `await` context methods inside `run`, a throw aborts the
 * transaction — but no OCC: the server is authoritative on this path.
 */
export class IndexedDbReplicaUnitOfWorkProvider
  implements ReplicaUnitOfWorkProvider
{
  constructor(
    private readonly db: IndexedDbDatabase,
    private readonly idGenerator: IdGenerator,
  ) {}

  async run<T>(fn: (ctx: ReplicaUnitOfWorkContext) => Promise<T>): Promise<T> {
    const tx = this.db.transaction(STORES, "readwrite");
    const done = tx.done;
    done.catch(() => {});

    let result: T;
    try {
      result = await fn(
        new IndexedDbReplicaUnitOfWorkContext(tx, this.idGenerator),
      );
    } catch (error) {
      try {
        tx.abort();
      } catch {
        // already finished
      }
      throw error;
    }
    await mapIdbError("Failed to commit replica unit of work", () => done);
    return result;
  }
}
