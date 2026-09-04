import { describe, expect, it } from "vitest";
import { type ApplyResult, applyTodoEvent } from "../applyEvent";
import { Todo, TodoState } from "../entity";
import type { TodoEvent } from "../events";
import { TodoId, TodoTitle } from "../valueObject";

const T0 = new Date(0);
const at = (ms: number) => new Date(T0.getTime() + ms);

const ID = TodoId.create("00000000-0000-7000-8000-000000000001");
const OTHER_ID = TodoId.create("00000000-0000-7000-8000-000000000002");
const EVENT_ID = "00000000-0000-7000-8000-0000000000ee" as TodoEvent["id"];

function event<TType extends TodoEvent["type"]>(
  type: TType,
  payload: Extract<TodoEvent, { type: TType }>["payload"],
): Extract<TodoEvent, { type: TType }> {
  return {
    id: EVENT_ID,
    type,
    payload,
    occurredAt: T0,
    aggregateId: ID,
  } as unknown as Extract<TodoEvent, { type: TType }>;
}

const created = event("todo.created", {
  todoId: ID,
  title: TodoTitle.create("write tests"),
});
const completed = event("todo.statusChanged", {
  todoId: ID,
  status: "completed",
});
const reopened = event("todo.statusChanged", { todoId: ID, status: "active" });
const renamed = event("todo.renamed", {
  todoId: ID,
  title: TodoTitle.create("renamed"),
});
const deleted = event("todo.deleted", { todoId: ID });

function applied(result: ApplyResult) {
  expect(result.kind).toBe("applied");
  if (result.kind !== "applied") throw new Error("unreachable");
  return result;
}

function activeTodo(id = ID): Todo {
  return Todo.create({ id, title: TodoTitle.create("write tests") }, T0).entity;
}

describe("applyTodoEvent: created", () => {
  it("materialises an active todo from nothing", () => {
    const result = applied(applyTodoEvent(null, created, at(5)));
    expect(result.state.status).toBe("active");
    expect(result.state.id).toBe(ID);
    if (TodoState.isLive(result.state)) {
      expect(result.state.title as string).toBe("write tests");
      expect(result.state.createdAt).toEqual(at(5));
    }
    expect(result.eventDrafts.map((d) => d.type)).toEqual(["todo.created"]);
  });

  it("is a noop when the todo already exists", () => {
    expect(applyTodoEvent(activeTodo(), created, at(5))).toEqual({
      kind: "noop",
    });
  });
});

describe("applyTodoEvent: statusChanged", () => {
  it("reports missing when the aggregate has no state yet", () => {
    expect(applyTodoEvent(null, completed, at(1))).toEqual({
      kind: "missing",
    });
  });

  it("completes an active todo and bumps its version", () => {
    const result = applied(applyTodoEvent(activeTodo(), completed, at(1)));
    expect(result.state.status).toBe("completed");
    if (TodoState.isLive(result.state)) {
      expect(result.state.version).toBe(1);
      expect(result.state.updatedAt).toEqual(at(1));
    }
    expect(result.eventDrafts.map((d) => d.type)).toEqual([
      "todo.statusChanged",
    ]);
  });

  it("is a noop when the status already matches (set semantics)", () => {
    expect(applyTodoEvent(activeTodo(), reopened, at(1))).toEqual({
      kind: "noop",
    });
    const done = applied(applyTodoEvent(activeTodo(), completed, at(1)));
    expect(applyTodoEvent(done.state, completed, at(2))).toEqual({
      kind: "noop",
    });
  });
});

describe("applyTodoEvent: renamed", () => {
  it("reports missing when the aggregate has no state yet", () => {
    expect(applyTodoEvent(null, renamed, at(1))).toEqual({ kind: "missing" });
  });

  it("applies a new title", () => {
    const result = applied(applyTodoEvent(activeTodo(), renamed, at(1)));
    if (TodoState.isLive(result.state)) {
      expect(result.state.title as string).toBe("renamed");
      expect(result.state.version).toBe(1);
    }
  });

  it("is a noop for the same title", () => {
    const same = event("todo.renamed", {
      todoId: ID,
      title: TodoTitle.create("write tests"),
    });
    expect(applyTodoEvent(activeTodo(), same, at(1))).toEqual({
      kind: "noop",
    });
  });
});

describe("applyTodoEvent: deleted", () => {
  it("reports missing when the aggregate has no state yet", () => {
    expect(applyTodoEvent(null, deleted, at(1))).toEqual({ kind: "missing" });
  });

  it("replaces the todo with a tombstone", () => {
    const result = applied(applyTodoEvent(activeTodo(), deleted, at(3)));
    expect(result.state).toEqual(TodoState.tombstone(ID, at(3)));
    expect(result.eventDrafts.map((d) => d.type)).toEqual(["todo.deleted"]);
  });

  it("wins over every later event: a tombstone absorbs everything", () => {
    const tombstone = TodoState.tombstone(ID, at(3));
    for (const later of [created, completed, renamed, deleted]) {
      expect(applyTodoEvent(tombstone, later, at(4))).toEqual({
        kind: "noop",
      });
    }
  });
});

describe("applyTodoEvent: different fields commute", () => {
  it("status then rename converges with rename then status", () => {
    const a1 = applied(applyTodoEvent(activeTodo(), completed, at(1)));
    const a2 = applied(applyTodoEvent(a1.state, renamed, at(2)));

    const b1 = applied(applyTodoEvent(activeTodo(), renamed, at(1)));
    const b2 = applied(applyTodoEvent(b1.state, completed, at(2)));

    expect(a2.state.status).toBe("completed");
    expect(b2.state.status).toBe("completed");
    if (TodoState.isLive(a2.state) && TodoState.isLive(b2.state)) {
      expect(a2.state.title).toBe(b2.state.title);
      expect(a2.state.version).toBe(b2.state.version);
    }
  });

  it("does not touch other aggregates' ids", () => {
    const result = applied(
      applyTodoEvent(activeTodo(OTHER_ID), completed, at(1)),
    );
    expect(result.state.id).toBe(OTHER_ID);
  });
});
