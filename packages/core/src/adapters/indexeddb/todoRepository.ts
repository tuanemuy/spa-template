import {
  ConflictError,
  SystemError,
  SystemErrorCode,
} from "@repo/core/application/errors";
import type { Clock } from "@repo/core/application/ports/clock";
import type { IdGenerator } from "@repo/core/application/ports/idGenerator";
import type { TodoReader } from "@repo/core/application/ports/todoReader";
import type {
  ExpectedVersion,
  Versioned,
} from "@repo/core/domain/common/transactionalRepository";
import { isRehydrationError } from "@repo/core/domain/error";
import { TodoState } from "@repo/core/domain/todo/applyEvent";
import { Todo } from "@repo/core/domain/todo/entity";
import type { TodoRepository } from "@repo/core/domain/todo/ports/todoRepository";
import { TodoId } from "@repo/core/domain/todo/valueObject";
import type { IDBPObjectStore } from "idb";
import type { IndexedDbDatabase } from "./client";
import { mapIdbError, parseRow } from "./helpers";
import {
  type AppDbSchema,
  type LiveTodoRow,
  type StoreName,
  type TodoStateRow,
  todoStateRowSchema,
} from "./schema";

type TodoWriteStore = IDBPObjectStore<
  AppDbSchema,
  readonly StoreName[],
  "todos",
  "readwrite"
>;

function assertValidId(id: string, idGenerator: IdGenerator): void {
  if (!idGenerator.validate(id)) {
    throw new SystemError(
      SystemErrorCode.DataIntegrityError,
      `Stored todo has malformed id: ${id}`,
    );
  }
}

function toTodo(row: LiveTodoRow, idGenerator: IdGenerator): Todo {
  assertValidId(row.id, idGenerator);
  try {
    return Todo.reconstruct({
      id: row.id,
      title: row.title,
      status: row.status,
      version: row.version,
      createdAt: new Date(row.createdAt),
      updatedAt: new Date(row.updatedAt),
    });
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

/** Row → domain state, tombstones included. */
export function rowToTodoState(
  row: TodoStateRow,
  idGenerator: IdGenerator,
): TodoState {
  if (row.status !== "deleted") return toTodo(row, idGenerator);
  assertValidId(row.id, idGenerator);
  return TodoState.tombstone(TodoId.create(row.id), new Date(row.deletedAt));
}

/**
 * Domain state → row. `syncSeq` is carried separately because the
 * domain does not know about it; pass the row's previous value to keep
 * it, or the server's `seq` when applying a change.
 */
export function todoStateToRow(
  state: TodoState,
  syncSeq: number | undefined,
): TodoStateRow {
  const stamp = syncSeq !== undefined ? { syncSeq } : {};
  if (TodoState.isTombstone(state)) {
    return {
      id: state.id,
      status: "deleted",
      deletedAt: state.deletedAt.getTime(),
      ...stamp,
    };
  }
  return {
    id: state.id,
    status: state.status,
    title: state.title,
    version: state.version,
    createdAt: state.createdAt.getTime(),
    updatedAt: state.updatedAt.getTime(),
    ...stamp,
  };
}

export function parseTodoStateRow(raw: unknown): TodoStateRow {
  return parseRow((r) => todoStateRowSchema.safeParse(r), raw, "todo row");
}

// Ids are UUIDv7 strings of equal length, so plain string comparison is
// creation order. Descending = newest first.
function byIdDesc(a: Todo, b: Todo): number {
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

/** Live todos, newest first, excluding tombstones. */
function liveTodos(rows: readonly unknown[], idGenerator: IdGenerator): Todo[] {
  const todos: Todo[] = [];
  for (const raw of rows) {
    const row = parseTodoStateRow(raw);
    if (row.status === "deleted") continue;
    todos.push(toTodo(row, idGenerator));
  }
  return todos.sort(byIdDesc);
}

/**
 * IndexedDB `TodoRepository` bound to the surrounding unit of work's
 * `readwrite` transaction. Every method is a single IDB request on that
 * transaction, so the "no foreign `await` inside `run`" rule of the UoW
 * holds as long as callers only await repository methods.
 *
 * OCC is enforced by re-reading the row in the same transaction and
 * comparing `version` before the write. IndexedDB serialises `readwrite`
 * transactions on overlapping stores, so the read-compare-write is atomic
 * with respect to other tabs as well.
 *
 * Deletion writes a tombstone in place of the row (see
 * `domain/todo/applyEvent.ts`); reads treat a tombstone as absent. The
 * row's `syncSeq` survives every write here — it belongs to the sync
 * layer, which is the only thing that moves it.
 */
export class IndexedDbTodoRepository implements TodoRepository {
  constructor(
    private readonly store: TodoWriteStore,
    private readonly clock: Clock,
    private readonly idGenerator: IdGenerator,
  ) {}

  findById(id: TodoId): Promise<Versioned<Todo> | null> {
    return mapIdbError("Failed to find todo", async () => {
      const raw = await this.store.get(id);
      if (raw === undefined) return null;
      const row = parseTodoStateRow(raw);
      if (row.status === "deleted") return null;
      return {
        entity: toTodo(row, this.idGenerator),
        expectedVersion: row.version as ExpectedVersion<Todo>,
      };
    });
  }

  findAll(): Promise<readonly Todo[]> {
    return mapIdbError("Failed to list todos", async () =>
      liveTodos(await this.store.getAll(), this.idGenerator),
    );
  }

  insert(todo: Todo): Promise<void> {
    return mapIdbError("Failed to insert todo", async () => {
      await this.store.add(todoStateToRow(todo, undefined));
    });
  }

  save(todo: Todo, expectedVersion: ExpectedVersion<Todo>): Promise<void> {
    return mapIdbError("Failed to save todo", async () => {
      const current = await this.assertVersion(
        todo.id,
        expectedVersion,
        "saving",
      );
      await this.store.put(todoStateToRow(todo, current.syncSeq));
    });
  }

  delete(id: TodoId, expectedVersion: ExpectedVersion<Todo>): Promise<void> {
    return mapIdbError("Failed to delete todo", async () => {
      const current = await this.assertVersion(id, expectedVersion, "deleting");
      await this.store.put(
        todoStateToRow(
          TodoState.tombstone(id, this.clock.now()),
          current.syncSeq,
        ),
      );
    });
  }

  private async assertVersion(
    id: TodoId,
    expectedVersion: ExpectedVersion<Todo>,
    verb: "saving" | "deleting",
  ): Promise<LiveTodoRow> {
    const raw = await this.store.get(id);
    const row = raw === undefined ? undefined : parseTodoStateRow(raw);
    if (
      row === undefined ||
      row.status === "deleted" ||
      row.version !== (expectedVersion as number)
    ) {
      throw new ConflictError(
        "OPTIMISTIC_LOCK_FAILURE",
        `Optimistic lock failure while ${verb} todo ${id}: expected version ${expectedVersion}`,
      );
    }
    return row;
  }
}

/**
 * `TodoReader` outside any unit of work — the read model hydrates and
 * re-reads from this. Each call opens its own `readonly` transaction so
 * it never contends with a writer's OCC read-compare-write.
 */
export function createTodoReader(
  db: IndexedDbDatabase,
  idGenerator: IdGenerator,
): TodoReader {
  return {
    findAll: () =>
      mapIdbError("Failed to list todos", async () =>
        liveTodos(await db.getAll("todos"), idGenerator),
      ),
    findStates: (ids) =>
      mapIdbError("Failed to read todos", async () => {
        if (ids.length === 0) return [];
        const tx = db.transaction("todos", "readonly");
        const states: TodoState[] = [];
        for (const id of ids) {
          const raw = await tx.store.get(id);
          if (raw === undefined) continue;
          states.push(rowToTodoState(parseTodoStateRow(raw), idGenerator));
        }
        await tx.done;
        return states;
      }),
  };
}
