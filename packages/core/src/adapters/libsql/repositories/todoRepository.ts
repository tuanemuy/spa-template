import {
  ConflictError,
  SystemError,
  SystemErrorCode,
} from "@repo/core/application/errors";
import type { Clock } from "@repo/core/application/ports/clock";
import type { IdGenerator } from "@repo/core/application/ports/idGenerator";
import type {
  ExpectedVersion,
  Versioned,
} from "@repo/core/domain/common/transactionalRepository";
import { isRehydrationError } from "@repo/core/domain/error";
import { Todo } from "@repo/core/domain/todo/entity";
import type { TodoRepository } from "@repo/core/domain/todo/ports/todoRepository";
import type { TodoId } from "@repo/core/domain/todo/valueObject";
import { and, desc, eq, isNull } from "drizzle-orm";
import type { Database } from "../client";
import type { PendingBatch } from "../pendingBatch";
import { todos } from "../schema";
import { mapDbError } from "./helpers";

type TodoRow = typeof todos.$inferSelect;

const live = isNull(todos.deletedAt);

/**
 * libSQL `TodoRepository`. Reads run immediately; writes register
 * closures on the `PendingBatch` for the surrounding UoW to flush.
 * OCC is enforced via the `ExpectedVersion<Todo>` token returned from
 * `findById` — this file is the only legitimate construction site.
 *
 * Deletion stamps `deleted_at` instead of removing the row (see
 * `domain/todo/applyEvent.ts`); reads exclude tombstones.
 */
export class LibsqlTodoRepository implements TodoRepository {
  constructor(
    private readonly db: Database,
    private readonly pending: PendingBatch,
    private readonly idGenerator: IdGenerator,
    private readonly clock: Clock,
  ) {}

  private toTodo(row: TodoRow): Todo {
    if (!this.idGenerator.validate(row.id)) {
      throw new SystemError(
        SystemErrorCode.DataIntegrityError,
        `Stored todo has malformed id: ${row.id}`,
      );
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

  private toVersioned(row: TodoRow): Versioned<Todo> {
    return {
      entity: this.toTodo(row),
      expectedVersion: row.version as ExpectedVersion<Todo>,
    };
  }

  findById(id: TodoId): Promise<Versioned<Todo> | null> {
    return mapDbError("Failed to find todo", async () => {
      const rows = await this.db
        .select()
        .from(todos)
        .where(and(eq(todos.id, id), live))
        .limit(1);
      const row = rows[0];
      return row ? this.toVersioned(row) : null;
    });
  }

  findAll(): Promise<readonly Todo[]> {
    return mapDbError("Failed to list todos", async () => {
      const rows = await this.db
        .select()
        .from(todos)
        .where(live)
        .orderBy(desc(todos.id));
      return rows.map((row) => this.toTodo(row));
    });
  }

  async insert(todo: Todo): Promise<void> {
    this.pending.add((tx) =>
      tx.insert(todos).values({
        id: todo.id,
        title: todo.title,
        status: todo.status,
        version: todo.version,
        createdAt: todo.createdAt,
        updatedAt: todo.updatedAt,
      }),
    );
  }

  async save(
    todo: Todo,
    expectedVersion: ExpectedVersion<Todo>,
  ): Promise<void> {
    const todoId = todo.id;
    this.pending.addOcc(
      (tx) =>
        tx
          .update(todos)
          .set({
            title: todo.title,
            status: todo.status,
            version: todo.version,
            updatedAt: todo.updatedAt,
          })
          .where(
            and(
              eq(todos.id, todo.id),
              eq(todos.version, expectedVersion as number),
              live,
            ),
          ),
      () => {
        throw new ConflictError(
          "OPTIMISTIC_LOCK_FAILURE",
          `Optimistic lock failure while saving todo ${todoId}: expected version ${expectedVersion}`,
        );
      },
    );
  }

  async delete(
    id: TodoId,
    expectedVersion: ExpectedVersion<Todo>,
  ): Promise<void> {
    const deletedAt = this.clock.now();
    this.pending.addOcc(
      (tx) =>
        tx
          .update(todos)
          .set({ deletedAt, version: (expectedVersion as number) + 1 })
          .where(
            and(
              eq(todos.id, id),
              eq(todos.version, expectedVersion as number),
              live,
            ),
          ),
      () => {
        throw new ConflictError(
          "OPTIMISTIC_LOCK_FAILURE",
          `Optimistic lock failure while deleting todo ${id}: expected version ${expectedVersion}`,
        );
      },
    );
  }
}
