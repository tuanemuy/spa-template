import { isConflictError, isSystemError } from "@repo/core/application/errors";
import type { ExpectedVersion } from "@repo/core/domain/common/transactionalRepository";
import { Todo } from "@repo/core/domain/todo/entity";
import { TodoId, TodoTitle } from "@repo/core/domain/todo/valueObject";
import { describe, expect, it } from "vitest";
import { FakeIdGenerator } from "../../../application/__tests__/fakes";
import { readTodoRows, setupTestContainer } from "./helpers";

const ids = new FakeIdGenerator();
const T0 = new Date("2026-01-01T00:00:00.000Z");
const T1 = new Date("2026-02-02T00:00:00.000Z");

const make = (title: string) =>
  Todo.create(
    { id: TodoId.create(ids.next()), title: TodoTitle.create(title) },
    T0,
  ).entity;

describe("IndexedDbTodoRepository", () => {
  const get = setupTestContainer();

  it("round-trips an inserted todo through findById with its version token", async () => {
    const { container } = get();
    const todo = make("round-trip");

    await container.unitOfWorkProvider.run(async ({ todoRepository }) => {
      await todoRepository.insert(todo);
    });

    const found = await container.unitOfWorkProvider.run(({ todoRepository }) =>
      todoRepository.findById(todo.id),
    );
    expect(found).not.toBeNull();
    expect(found?.entity).toEqual(todo);
    expect(found?.expectedVersion).toBe(0);
  });

  it("rejects a duplicate insert with a unique-violation conflict", async () => {
    const { container } = get();
    const todo = make("dup");

    await container.unitOfWorkProvider.run(async ({ todoRepository }) => {
      await todoRepository.insert(todo);
    });

    let caught: unknown;
    try {
      await container.unitOfWorkProvider.run(async ({ todoRepository }) => {
        await todoRepository.insert(todo);
      });
    } catch (error) {
      caught = error;
    }
    expect(isConflictError(caught)).toBe(true);
    if (isConflictError(caught)) {
      expect(caught.code).toBe("UNIQUE_VIOLATION");
    }
  });

  it("findAll lists live todos newest first and hides tombstones", async () => {
    const { container } = get();
    const a = make("a");
    const b = make("b");
    const c = make("c");

    await container.unitOfWorkProvider.run(async ({ todoRepository }) => {
      await todoRepository.insert(a);
      await todoRepository.insert(b);
      await todoRepository.insert(c);
    });
    await container.unitOfWorkProvider.run(async ({ todoRepository }) => {
      const found = await todoRepository.findById(b.id);
      if (!found) throw new Error("expected b");
      const { entity: tombstone } = Todo.delete(found.entity, T1);
      await todoRepository.delete(tombstone, found.expectedVersion);
    });

    const viaUow = await container.unitOfWorkProvider.run(
      ({ todoRepository }) => todoRepository.findAll(),
    );
    expect(viaUow.map((t) => t.title)).toEqual(["c", "a"]);

    const viaReader = await container.todoReader.findAll();
    expect(viaReader).toEqual(viaUow);
  });

  it("delete writes the domain's tombstone in place of the row", async () => {
    const { container, db } = get();
    const todo = make("bye");

    await container.unitOfWorkProvider.run(async ({ todoRepository }) => {
      await todoRepository.insert(todo);
    });
    await container.unitOfWorkProvider.run(async ({ todoRepository }) => {
      const found = await todoRepository.findById(todo.id);
      if (!found) throw new Error("expected todo");
      const { entity: tombstone } = Todo.delete(found.entity, T1);
      await todoRepository.delete(tombstone, found.expectedVersion);
    });

    const rows = await readTodoRows(db);
    expect(rows).toEqual([
      { id: todo.id, status: "deleted", deletedAt: T1.getTime() },
    ]);

    const found = await container.unitOfWorkProvider.run(({ todoRepository }) =>
      todoRepository.findById(todo.id),
    );
    expect(found).toBeNull();
  });

  it("save and delete reject a stale version token", async () => {
    const { container } = get();
    const todo = make("stale");

    await container.unitOfWorkProvider.run(async ({ todoRepository }) => {
      await todoRepository.insert(todo);
    });

    const stale = 7 as ExpectedVersion<Todo>;
    const { entity: tombstone } = Todo.delete(todo, T1);
    for (const op of ["save", "delete"] as const) {
      let caught: unknown;
      try {
        await container.unitOfWorkProvider.run(async ({ todoRepository }) => {
          if (op === "save") await todoRepository.save(todo, stale);
          else await todoRepository.delete(tombstone, stale);
        });
      } catch (error) {
        caught = error;
      }
      expect(isConflictError(caught)).toBe(true);
    }
  });

  it("surfaces a malformed stored row as a data-integrity system error", async () => {
    const { container, db } = get();
    await db.put("todos", {
      id: ids.next(),
      status: "active",
      title: 42,
    } as never);

    let caught: unknown;
    try {
      await container.todoReader.findAll();
    } catch (error) {
      caught = error;
    }
    expect(isSystemError(caught)).toBe(true);
    if (isSystemError(caught)) {
      expect(caught.code).toBe("DATA_INTEGRITY_ERROR");
    }
  });
});
