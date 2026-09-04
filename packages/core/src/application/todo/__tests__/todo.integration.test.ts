// The usecases over the browser runtime: `fake-indexeddb` gives the real
// adapter, so what is pinned here is the unit of work's behaviour under
// the usecase (atomic todo + outbox, OCC) rather than the usecase alone.
import {
  readOutboxRows,
  readTodoRows,
  setupTestContainer,
} from "@repo/core/adapters/indexeddb/__tests__/helpers";
import { isBusinessRuleError } from "@repo/core/domain/error";
import { Todo } from "@repo/core/domain/todo/entity";
import { TodoId } from "@repo/core/domain/todo/valueObject";
import { describe, expect, it } from "vitest";
import { FakeIdGenerator } from "../../__tests__/fakes";
import { isConflictError, isNotFoundError } from "../../errors";
import { changeTodoStatus } from "../changeTodoStatus";
import { createTodo } from "../createTodo";
import { deleteTodo } from "../deleteTodo";

// Todo ids are minted by the caller (the store, in the browser), so the
// tests pre-mint deterministic UUIDv7-shaped ids here.
const ids = new FakeIdGenerator();

describe("createTodo integration", () => {
  const get = setupTestContainer();

  it("rejects an id that does not match the deployment's id format", async () => {
    const { container, db } = get();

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

    expect(await readTodoRows(db)).toHaveLength(0);
  });

  it("commits todo + outbox entry in the same transaction", async () => {
    const { container, db } = get();

    const { todo } = await createTodo({
      container,
      input: { id: ids.next(), title: "atomic" },
    });

    const rows = await readTodoRows(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(todo.id);

    const outbox = await readOutboxRows(db);
    expect(outbox).toHaveLength(1);
    expect(outbox[0]?.type).toBe("todo.created");
    expect(outbox[0]?.processedAt).toBeNull();
  });
});

describe("concurrent deleteTodo", () => {
  const get = setupTestContainer();

  it("only one concurrent delete succeeds; the other finds the tombstone", async () => {
    const { container, db } = get();
    const { todo } = await createTodo({
      container,
      input: { id: ids.next(), title: "race" },
    });

    // IndexedDB serialises `readwrite` transactions over the same stores,
    // so the second unit of work runs after the first committed and its
    // `findById` sees the tombstone as "absent".
    const results = await Promise.allSettled([
      deleteTodo({ container, input: { id: todo.id } }),
      deleteTodo({ container, input: { id: todo.id } }),
    ]);

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.filter((r) => r.status === "rejected");
    expect(rejected).toHaveLength(1);
    expect(isNotFoundError(rejected[0]?.reason)).toBe(true);

    const rows = await readTodoRows(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("deleted");
  });
});

describe("concurrent changeTodoStatus", () => {
  const get = setupTestContainer();

  it("two concurrent identical status changes both succeed and write one transition", async () => {
    const { container, db } = get();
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

    // The second one observes the first's result and is a no-op.
    expect(results.every((r) => r.status === "fulfilled")).toBe(true);

    const rows = await readTodoRows(db);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row?.status).toBe("completed");
    if (row?.status !== "deleted") expect(row?.version).toBe(1);
    expect(await readOutboxRows(db)).toHaveLength(2);
  });

  it("repository rejects with ConflictError when saving with a stale captured token", async () => {
    const { container, db } = get();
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

    const { entity: staleMutation } = Todo.setStatus(
      stale.entity,
      "completed",
      new Date("2026-01-01T00:00:00.000Z"),
    );

    let caught: unknown;
    try {
      await container.unitOfWorkProvider.run(async ({ todoRepository }) => {
        await todoRepository.save(staleMutation, stale.expectedVersion);
      });
      expect.fail("stale save should have thrown");
    } catch (error) {
      caught = error;
    }
    expect(isConflictError(caught)).toBe(true);
    if (isConflictError(caught)) {
      expect(caught.code).toBe("OPTIMISTIC_LOCK_FAILURE");
    }

    const rows = await readTodoRows(db);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row?.status).toBe("completed");
    if (row?.status !== "deleted") expect(row?.version).toBe(1);
  });
});

describe("findAll through the unit of work", () => {
  const get = setupTestContainer();

  it("returns todos newest first by id and does not produce outbox events", async () => {
    const { container, db } = get();

    const first = ids.next();
    const second = ids.next();
    await createTodo({ container, input: { id: first, title: "first" } });
    await createTodo({ container, input: { id: second, title: "second" } });

    const before = (await readOutboxRows(db)).length;

    const all = await container.unitOfWorkProvider.run(({ todoRepository }) =>
      todoRepository.findAll(),
    );
    expect(all.map((todo) => todo.id)).toEqual([second, first]);

    expect(await readOutboxRows(db)).toHaveLength(before);
  });
});
