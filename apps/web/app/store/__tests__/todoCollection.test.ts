import type { TodoReader } from "@repo/core/application/ports/todoReader";
import type { TodoView } from "@repo/core/application/todo/view";
import {
  TodoState as State,
  type TodoState,
} from "@repo/core/domain/todo/applyEvent";
import { Todo } from "@repo/core/domain/todo/entity";
import { TodoId } from "@repo/core/domain/todo/valueObject";
import { createLiveQueryCollection, eq } from "@tanstack/db";
import { describe, expect, it } from "vitest";
import { createTodoStore } from "../todoCollection";

const T0 = new Date("2026-01-01T00:00:00.000Z");
const ID_A = "00000000-0000-7000-8000-00000000000a";
const ID_B = "00000000-0000-7000-8000-00000000000b";
const ID_C = "00000000-0000-7000-8000-00000000000c";

const seed = [
  Todo.create({ id: TodoId.create(ID_A), title: "a" }, T0).entity,
  Todo.create({ id: TodoId.create(ID_B), title: "b" }, T0).entity,
];

/** In-memory `TodoReader` whose `findStates` answers from `states`. */
function makeReader(states: Map<string, TodoState>): TodoReader {
  return {
    findAll: async () => seed,
    findStates: async (ids) =>
      ids.flatMap((id) => {
        const state = states.get(id);
        return state === undefined ? [] : [state];
      }),
  };
}

async function makeStore(states = new Map<string, TodoState>()) {
  const store = createTodoStore({ todoRepository: makeReader(states) });
  await store.collection.preload();
  return store;
}

function view(overrides: Partial<TodoView> & { id: string }): TodoView {
  return {
    title: "",
    status: "active",
    createdAt: T0.toISOString(),
    updatedAt: T0.toISOString(),
    ...overrides,
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("createTodoStore", () => {
  it("hydrates the collection from the repository", async () => {
    const store = await makeStore();
    expect(store.collection.toArray.map((t) => t.id).sort()).toEqual([
      ID_A,
      ID_B,
    ]);
  });

  it("confirm upserts committed rows into the synced layer", async () => {
    const store = await makeStore();

    store.confirm([
      view({ id: ID_A, title: "a", status: "completed" }),
      view({ id: ID_C, title: "c" }),
    ]);
    await settle();

    expect(store.collection.get(ID_A)?.status).toBe("completed");
    expect(store.collection.get(ID_C)?.title).toBe("c");
    expect(store.collection.size).toBe(3);
  });

  it("confirmDeleted removes committed deletes from the synced layer", async () => {
    const store = await makeStore();

    store.confirmDeleted([ID_A]);
    await settle();

    expect(store.collection.has(ID_A)).toBe(false);
    expect(store.collection.size).toBe(1);
  });

  it("refresh re-reads the given ids: live rows upsert, tombstones and unknown ids delete", async () => {
    const states = new Map<string, TodoState>([
      [
        ID_A,
        Todo.create({ id: TodoId.create(ID_A), title: "a (renamed)" }, T0)
          .entity,
      ],
      [ID_B, State.tombstone(TodoId.create(ID_B), T0)],
      [ID_C, Todo.create({ id: TodoId.create(ID_C), title: "c" }, T0).entity],
    ]);
    const store = await makeStore(states);
    const NEVER = "00000000-0000-7000-8000-00000000000d";

    await store.refresh([ID_A, ID_B, ID_C, NEVER]);
    await settle();

    expect(store.collection.get(ID_A)?.title).toBe("a (renamed)");
    expect(store.collection.has(ID_B)).toBe(false);
    expect(store.collection.get(ID_C)?.title).toBe("c");
    expect(store.collection.has(NEVER)).toBe(false);
    expect(store.collection.size).toBe(2);
  });

  it("an id-only projection does not re-emit when a row's title changes", async () => {
    const store = await makeStore();
    const ids = createLiveQueryCollection((q) =>
      q
        .from({ todo: store.collection })
        .orderBy(({ todo }) => todo.id, "desc")
        .select(({ todo }) => ({ id: todo.id })),
    );
    await ids.preload();
    expect(ids.toArray.map((row) => row.id)).toEqual([ID_B, ID_A]);

    let emissions = 0;
    const subscription = ids.subscribeChanges(() => {
      emissions += 1;
    });

    store.confirm([view({ id: ID_A, title: "renamed" })]);
    await settle();
    expect(emissions).toBe(0);

    // Membership changes still propagate.
    store.confirm([view({ id: ID_C })]);
    await settle();
    expect(emissions).toBe(1);
    expect(ids.toArray).toHaveLength(3);

    subscription.unsubscribe();
  });

  it("a row query only emits for its own row", async () => {
    const store = await makeStore();
    const rowB = createLiveQueryCollection((q) =>
      q
        .from({ todo: store.collection })
        .where(({ todo }) => eq(todo.id, ID_B))
        .findOne(),
    );
    await rowB.preload();

    let emissions = 0;
    const subscription = rowB.subscribeChanges(() => {
      emissions += 1;
    });

    store.confirm([view({ id: ID_A, title: "a", status: "completed" })]);
    await settle();
    expect(emissions).toBe(0);

    store.confirm([view({ id: ID_B, title: "b", status: "completed" })]);
    await settle();
    expect(emissions).toBe(1);
    expect(rowB.toArray[0]?.status).toBe("completed");

    subscription.unsubscribe();
  });
});
