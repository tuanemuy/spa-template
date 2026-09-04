import {
  isConflictError,
  isNotFoundError,
  isSystemError,
} from "@repo/core/application/errors";
import type { RelayTrigger } from "@repo/core/application/ports/relayTrigger";
import { changeTodoStatus } from "@repo/core/application/todo/changeTodoStatus";
import { createTodo } from "@repo/core/application/todo/createTodo";
import { deleteTodo } from "@repo/core/application/todo/deleteTodo";
import type { ExpectedVersion } from "@repo/core/domain/common/transactionalRepository";
import { Todo } from "@repo/core/domain/todo/entity";
import { TodoEvents } from "@repo/core/domain/todo/events";
import { TodoId, TodoTitle } from "@repo/core/domain/todo/valueObject";
import { describe, expect, it, vi } from "vitest";
import { FakeIdGenerator } from "../../../application/__tests__/fakes";
import {
  createTestContainer,
  readOutboxRows,
  readTodoRows,
  setupTestContainer,
} from "./helpers";

const ids = new FakeIdGenerator();
const T0 = new Date("2026-01-01T00:00:00.000Z");

describe("IndexedDbUnitOfWorkProvider", () => {
  const get = setupTestContainer();

  it("commits the aggregate write and the outbox append together", async () => {
    const { container, db } = get();
    const id = ids.next();

    await createTodo({ container, input: { id, title: "atomic" } });

    const todos = await readTodoRows(db);
    expect(todos).toHaveLength(1);
    expect(todos[0]?.id).toBe(id);

    const outbox = await readOutboxRows(db);
    expect(outbox).toHaveLength(1);
    expect(outbox[0]?.type).toBe("todo.created");
    expect(outbox[0]?.aggregateId).toBe(id);
    expect(outbox[0]?.processedAt).toBeNull();
  });

  it("aborts the transaction when fn throws: neither todos nor outbox is written", async () => {
    const { container, db } = get();
    const { entity, eventDrafts } = Todo.create(
      { id: TodoId.create(ids.next()), title: TodoTitle.create("doomed") },
      T0,
    );
    const boom = new Error("boom");

    let caught: unknown;
    try {
      await container.unitOfWorkProvider.run(
        async ({ todoRepository, collectEvents }) => {
          await todoRepository.insert(entity);
          collectEvents(eventDrafts);
          throw boom;
        },
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(boom);

    expect(await readTodoRows(db)).toHaveLength(0);
    expect(await readOutboxRows(db)).toHaveLength(0);
  });

  it("assigns outbox seq in insertion order across unit of works", async () => {
    const { container, db } = get();
    const a = ids.next();
    const b = ids.next();

    await createTodo({ container, input: { id: a, title: "a" } });
    await createTodo({ container, input: { id: b, title: "b" } });
    await changeTodoStatus({
      container,
      input: { id: a, status: "completed" },
    });

    const outbox = await readOutboxRows(db);
    expect(outbox.map((row) => [row.type, row.aggregateId])).toEqual([
      ["todo.created", a],
      ["todo.created", b],
      ["todo.statusChanged", a],
    ]);
    const seqs = outbox.map((row) => row.seq);
    for (let i = 1; i < seqs.length; i++) {
      expect(seqs[i]).toBeGreaterThan(seqs[i - 1] ?? 0);
    }
  });

  it("keeps events collected in one run in the order they were collected", async () => {
    const { container, db } = get();
    const id = TodoId.create(ids.next());

    await container.unitOfWorkProvider.run(async ({ collectEvents }) => {
      collectEvents([TodoEvents.created(id, "x" as never, T0)]);
      collectEvents([
        TodoEvents.statusChanged(id, "completed", T0),
        TodoEvents.deleted(id, T0),
      ]);
    });

    const outbox = await readOutboxRows(db);
    expect(outbox.map((row) => row.type)).toEqual([
      "todo.created",
      "todo.statusChanged",
      "todo.deleted",
    ]);
  });

  it("surfaces a stale version as ConflictError and writes nothing", async () => {
    const { container, db } = get();
    const id = ids.next();
    await createTodo({ container, input: { id, title: "stale" } });
    await changeTodoStatus({ container, input: { id, status: "completed" } });

    const todoId = TodoId.create(id);
    let caught: unknown;
    try {
      await container.unitOfWorkProvider.run(async ({ todoRepository }) => {
        const found = await todoRepository.findById(todoId);
        if (!found) throw new Error("expected todo");
        const { entity } = Todo.rename(
          found.entity,
          TodoTitle.create("renamed"),
          T0,
        );
        await todoRepository.save(entity, 0 as ExpectedVersion<Todo>);
      });
    } catch (error) {
      caught = error;
    }
    expect(isConflictError(caught)).toBe(true);
    if (isConflictError(caught)) {
      expect(caught.code).toBe("OPTIMISTIC_LOCK_FAILURE");
    }

    const todos = await readTodoRows(db);
    expect(todos).toHaveLength(1);
    const row = todos[0];
    expect(row?.status).toBe("completed");
    if (row?.status !== "deleted") {
      expect(row?.title).toBe("stale");
      expect(row?.version).toBe(1);
    }
    expect(await readOutboxRows(db)).toHaveLength(2);
  });

  it("kicks the relay trigger only after a committed run that collected events", async () => {
    const kick = vi.fn();
    const trigger: RelayTrigger = { kick };
    const test = await createTestContainer({ relayTrigger: trigger });
    try {
      const { container } = test;
      const id = ids.next();

      await container.unitOfWorkProvider.run(async () => {});
      expect(kick).not.toHaveBeenCalled();

      await createTodo({ container, input: { id, title: "kick" } });
      expect(kick).toHaveBeenCalledTimes(1);

      let caught: unknown;
      try {
        await container.unitOfWorkProvider.run(async ({ collectEvents }) => {
          collectEvents([TodoEvents.deleted(TodoId.create(ids.next()), T0)]);
          throw new Error("no kick");
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(kick).toHaveBeenCalledTimes(1);
    } finally {
      await test.close();
    }
  });

  it("runs the full usecase set through the same transaction shape", async () => {
    const { container, db } = get();
    const id = ids.next();

    await createTodo({ container, input: { id, title: "lifecycle" } });
    await changeTodoStatus({ container, input: { id, status: "completed" } });
    await deleteTodo({ container, input: { id } });

    const todos = await readTodoRows(db);
    expect(todos).toHaveLength(1);
    expect(todos[0]?.status).toBe("deleted");

    let caught: unknown;
    try {
      await changeTodoStatus({ container, input: { id, status: "active" } });
    } catch (error) {
      caught = error;
    }
    expect(isNotFoundError(caught)).toBe(true);

    const outbox = await readOutboxRows(db);
    expect(outbox.map((row) => row.type)).toEqual([
      "todo.created",
      "todo.statusChanged",
      "todo.deleted",
    ]);
  });

  it("fails loudly when fn awaits something that is not an IDB request", async () => {
    const { container, db } = get();
    const { entity } = Todo.create(
      { id: TodoId.create(ids.next()), title: TodoTitle.create("late") },
      T0,
    );

    let caught: unknown;
    try {
      await container.unitOfWorkProvider.run(async ({ todoRepository }) => {
        // The transaction auto-commits while this timer is pending.
        await new Promise((resolve) => setTimeout(resolve, 10));
        await todoRepository.insert(entity);
      });
    } catch (error) {
      caught = error;
    }
    expect(isSystemError(caught)).toBe(true);
    expect(await readTodoRows(db)).toHaveLength(0);
  });
});
