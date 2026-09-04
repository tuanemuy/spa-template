import * as schema from "@repo/core/adapters/libsql/schema";
import { isBusinessRuleError } from "@repo/core/domain/error";
import { Todo } from "@repo/core/domain/todo/entity";
import { TodoId } from "@repo/core/domain/todo/valueObject";
import { describe, expect, it } from "vitest";
import { FakeIdGenerator } from "../../__tests__/fakes";
import { setupTestContainer } from "../../__tests__/helpers";
import { isConflictError, isNotFoundError } from "../../errors";
import { changeTodoStatus } from "../changeTodoStatus";
import { createTodo } from "../createTodo";
import { deleteTodo } from "../deleteTodo";

// Todo ids are minted by the caller (the store, in the browser), so the
// tests pre-mint deterministic UUIDv7-shaped ids here.
const ids = new FakeIdGenerator();

describe("createTodo integration", () => {
  const getContainer = setupTestContainer();

  it("rejects an id that does not match the deployment's id format", async () => {
    const container = getContainer();

    let caught: unknown;
    try {
      await createTodo({
        container,
        input: { id: "not-a-uuid", title: "bad id" },
      });
    } catch (error) {
      caught = error;
    }
    expect(isBusinessRuleError(caught)).toBe(true);
    if (isBusinessRuleError(caught)) {
      expect(caught.code).toBe("TODO_INVALID_ID");
    }

    const rows = await container.db.select().from(schema.todos);
    expect(rows).toHaveLength(0);
  });

  it("commits todo + outbox entry in the same transaction", async () => {
    const container = getContainer();

    const { todo } = await createTodo({
      container,
      input: { id: ids.next(), title: "atomic" },
    });

    const rows = await container.db.select().from(schema.todos);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(todo.id);

    const outbox = await container.db.select().from(schema.outboxEvents);
    expect(outbox).toHaveLength(1);
    expect(outbox[0]?.eventType).toBe("todo.created");
    expect(outbox[0]?.processedAt).toBeNull();
  });
});

describe("concurrent deleteTodo", () => {
  const getContainer = setupTestContainer();

  it("only one concurrent delete succeeds; the other rejects with a NotFound or Conflict error", async () => {
    const container = getContainer();
    const { todo } = await createTodo({
      container,
      input: { id: ids.next(), title: "race" },
    });

    const results = await Promise.allSettled([
      deleteTodo({ container, input: { id: todo.id } }),
      deleteTodo({ container, input: { id: todo.id } }),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const rejection = rejected[0];
    if (rejection && rejection.status === "rejected") {
      // The deferred-batch UoW lets both UoWs see the row at find time,
      // then surfaces the racing loser one of two ways depending on
      // batch interleaving:
      //   - the loser's UoW finds nothing  → NotFoundError surfaced
      //     by the usecase                   (interleaving A);
      //   - the loser hits the OCC guard   → ConflictError on the
      //     `_occ_guard` CHECK violation     (interleaving B).
      // Both indicate "the row was already deleted by the racing peer".
      // The non-determinism is inherent to the deferred-batch model
      // (no interactive transactions); the OCC token contract still
      // holds — both UoWs go through `findById` and the loser
      // is caught either before or at flush time.
      const reason = rejection.reason;
      expect(isNotFoundError(reason) || isConflictError(reason)).toBe(true);
    }

    const rows = await container.db.select().from(schema.todos);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.deletedAt).not.toBeNull();
  });
});

describe("concurrent changeTodoStatus", () => {
  const getContainer = setupTestContainer();

  it("two concurrent change-status commands either both succeed or one raises ConflictError", async () => {
    const container = getContainer();
    const { todo } = await createTodo({
      container,
      input: { id: ids.next(), title: "race-status" },
    });

    const results = await Promise.allSettled([
      changeTodoStatus({
        container,
        input: { id: todo.id, status: "completed" },
      }),
      changeTodoStatus({
        container,
        input: { id: todo.id, status: "completed" },
      }),
    ]);

    // Without an OCC retry layer, one writer may lose to optimistic-lock; the
    // other must always succeed and the row must end up completed.
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    expect(fulfilled.length).toBeGreaterThanOrEqual(1);

    const rows = await container.db.select().from(schema.todos);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("completed");
    expect(rows[0]?.version).toBe(1);
  });

  it("repository rejects with ConflictError when saving with a stale captured token", async () => {
    const container = getContainer();
    const { todo: created } = await createTodo({
      container,
      input: { id: ids.next(), title: "stale-read" },
    });

    const staleId = TodoId.create(created.id);
    const stale = await container.unitOfWorkProvider.run(
      async ({ todoRepository }) => {
        const found = await todoRepository.findById(staleId);
        if (!found) throw new Error("expected todo to exist");
        return found;
      },
    );
    expect(stale.entity.version).toBe(0);
    expect(stale.expectedVersion).toBe(0);

    await changeTodoStatus({
      container,
      input: { id: created.id, status: "completed" },
    });

    if (!Todo.isActive(stale.entity)) {
      expect.fail("expected stale read to still be active");
      return;
    }
    const { entity: staleMutation } = Todo.complete(
      stale.entity,
      new Date("2026-01-01T00:00:00.000Z"),
    );

    let caught: unknown;
    let resolved = false;
    try {
      await container.unitOfWorkProvider.run(async ({ todoRepository }) => {
        await todoRepository.save(staleMutation, stale.expectedVersion);
      });
      resolved = true;
    } catch (error) {
      caught = error;
    }
    if (resolved) expect.fail("stale save should have thrown");
    expect(isConflictError(caught)).toBe(true);
    if (isConflictError(caught)) {
      expect(caught.code).toBe("OPTIMISTIC_LOCK_FAILURE");
    }

    const rows = await container.db.select().from(schema.todos);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("completed");
    expect(rows[0]?.version).toBe(1);
  });
});

describe("findAll through the unit of work", () => {
  const getContainer = setupTestContainer();

  it("returns todos newest first by id and does not produce outbox events", async () => {
    const container = getContainer();

    const first = ids.next();
    const second = ids.next();
    await createTodo({ container, input: { id: first, title: "first" } });
    await createTodo({ container, input: { id: second, title: "second" } });

    const beforeRows = await container.db.select().from(schema.outboxEvents);
    const beforeCount = beforeRows.length;

    const all = await container.unitOfWorkProvider.run(({ todoRepository }) =>
      todoRepository.findAll(),
    );
    expect(all.map((todo) => todo.id)).toEqual([second, first]);

    const afterRows = await container.db.select().from(schema.outboxEvents);
    expect(afterRows).toHaveLength(beforeCount);
  });
});
