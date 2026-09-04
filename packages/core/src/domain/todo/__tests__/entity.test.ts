import {
  isBusinessRuleError,
  isRehydrationError,
} from "@repo/core/domain/error";
import { describe, expect, it } from "vitest";
import { Todo } from "../entity";
import { TodoId, TodoTitle } from "../valueObject";

// Centralised "now" so each test makes its time semantics explicit instead
// of relying on `new Date()` ambient I/O. We use `new Date(0)` (the unix
// epoch) plus delta offsets so the values are stable and easy to reason
// about in failure messages.
const T0 = new Date(0);
// `at(123)` reads as "the instant 123 ms after T0". Named `at` rather than
// `after` because Vitest exposes a global `after` test-hook and Biome flags
// the collision.
const at = (ms: number) => new Date(T0.getTime() + ms);

// Deterministic id helpers — id minting is not a domain concern, so these
// tests pre-mint UUIDv7 strings and pass them in. The fixed prefix keeps
// generated values readable in failure messages.
const ID_BASE = "00000000-0000-7000-8000-";
const id = (n: number): TodoId =>
  TodoId.create(`${ID_BASE}${n.toString(16).padStart(12, "0")}`);
const title = (raw: string): TodoTitle => TodoTitle.create(raw);

describe("Todo.create", () => {
  it("produces an active entity with the supplied value objects", () => {
    const todoId = id(1);
    const { entity } = Todo.create(
      { id: todoId, title: title("Buy milk") },
      T0,
    );
    expect(entity.status).toBe("active");
    expect(entity.id).toBe(todoId);
    expect(entity.title as unknown as string).toBe("Buy milk");
  });

  it("sets createdAt equal to updatedAt at creation time", () => {
    const { entity } = Todo.create(
      { id: id(2), title: title("Write docs") },
      T0,
    );
    expect(entity.createdAt.getTime()).toBe(entity.updatedAt.getTime());
  });

  it("uses the provided `now` for both createdAt and updatedAt", () => {
    const { entity } = Todo.create(
      { id: id(3), title: title("Pinned time") },
      at(123),
    );
    expect(entity.createdAt.getTime()).toBe(at(123).getTime());
    expect(entity.updatedAt.getTime()).toBe(at(123).getTime());
  });

  it("initializes version at 0", () => {
    const { entity } = Todo.create({ id: id(4), title: title("Fresh") }, T0);
    expect(entity.version).toBe(0);
  });

  it("emits a single TodoCreatedEvent draft with matching todoId, title, and occurredAt", () => {
    const { entity, eventDrafts } = Todo.create(
      { id: id(5), title: title("Buy milk") },
      at(7),
    );
    expect(eventDrafts).toHaveLength(1);
    const draft = eventDrafts[0];
    expect(draft).toBeDefined();
    if (!draft) return;
    expect(draft.type).toBe("todo.created");
    if (draft.type !== "todo.created") return;
    expect(draft.payload.todoId).toBe(entity.id);
    expect(draft.payload.title).toBe(entity.title);
    expect(draft.aggregateId).toBe(entity.id);
    expect(draft.occurredAt.getTime()).toBe(at(7).getTime());
  });
});

describe("Todo.setStatus", () => {
  it("completes an active todo, bumps the version and emits statusChanged", () => {
    const { entity: active } = Todo.create(
      { id: id(10), title: title("do it") },
      T0,
    );
    const { entity: completed, eventDrafts } = Todo.setStatus(
      active,
      "completed",
      at(1),
    );
    expect(completed.status).toBe("completed");
    expect(completed.version).toBe(active.version + 1);
    expect(completed.updatedAt.getTime()).toBe(at(1).getTime());
    const draft = eventDrafts[0];
    if (!draft || draft.type !== "todo.statusChanged") {
      expect.fail("expected a todo.statusChanged event");
      return;
    }
    expect(draft.payload.status).toBe("completed");
  });

  it("reopens a completed todo", () => {
    const { entity: active } = Todo.create(
      { id: id(20), title: title("do it") },
      T0,
    );
    const { entity: completed } = Todo.setStatus(active, "completed", at(1));
    const { entity: reopened, eventDrafts } = Todo.setStatus(
      completed,
      "active",
      at(2),
    );
    expect(reopened.status).toBe("active");
    expect(reopened.version).toBe(completed.version + 1);
    expect(eventDrafts[0]?.type).toBe("todo.statusChanged");
  });

  // Set semantics: the same call serves user intent and event replay, so
  // asking for the status the todo already has must be a silent no-op.
  it("is a no-op when the status already matches — same instance, no events", () => {
    const { entity: active } = Todo.create(
      { id: id(30), title: title("same") },
      T0,
    );
    const { entity: same, eventDrafts } = Todo.setStatus(
      active,
      "active",
      at(5),
    );
    expect(same).toBe(active);
    expect(eventDrafts).toHaveLength(0);
  });
});

describe("Todo type guards", () => {
  it("isActive / isCompleted narrow correctly", () => {
    const { entity: active } = Todo.create(
      { id: id(40), title: title("guards") },
      T0,
    );
    expect(Todo.isActive(active)).toBe(true);
    expect(Todo.isCompleted(active)).toBe(false);

    const { entity: completed } = Todo.setStatus(active, "completed", at(1));
    expect(Todo.isActive(completed)).toBe(false);
    expect(Todo.isCompleted(completed)).toBe(true);
  });
});

describe("Todo.rename", () => {
  it("updates the title and advances updatedAt with a TodoRenamedEvent draft", () => {
    const { entity: original } = Todo.create(
      { id: id(50), title: title("Old name") },
      T0,
    );
    const { entity: next, eventDrafts } = Todo.rename(
      original,
      title("New"),
      at(2),
    );

    expect(next.title as unknown as string).toBe("New");
    expect(next.id).toBe(original.id);
    expect(next.createdAt.getTime()).toBe(original.createdAt.getTime());
    expect(next.updatedAt.getTime()).toBeGreaterThan(
      original.updatedAt.getTime(),
    );

    expect(eventDrafts).toHaveLength(1);
    const draft = eventDrafts[0];
    expect(draft).toBeDefined();
    if (!draft) return;
    expect(draft.type).toBe("todo.renamed");
    if (draft.type !== "todo.renamed") return;
    expect(draft.payload.todoId).toBe(original.id);
    expect(draft.payload.title).toBe(next.title);
  });

  it("increments version by 1 when the title actually changes", () => {
    const { entity: original } = Todo.create(
      { id: id(60), title: title("Before") },
      T0,
    );
    const { entity: next } = Todo.rename(original, title("After"), at(1));
    expect(next.version).toBe(original.version + 1);
  });

  it("is idempotent when the new title equals the current title", () => {
    const { entity: original } = Todo.create(
      { id: id(70), title: title("Stable") },
      T0,
    );
    // Even when called with a later "now", the no-op renaming must return
    // the same instance and not advance updatedAt — that's the contract that
    // protects against spurious outbox traffic. `TodoTitle.create` trims,
    // so padding is already gone by the time the entity sees the value.
    const { entity: same, eventDrafts } = Todo.rename(
      original,
      title("  Stable  "),
      at(5),
    );

    expect(same).toBe(original);
    expect(same.version).toBe(original.version);
    expect(same.updatedAt.getTime()).toBe(original.updatedAt.getTime());
    expect(eventDrafts).toHaveLength(0);
  });

  it("preserves the status variant when renaming a completed todo", () => {
    const { entity: active } = Todo.create(
      { id: id(80), title: title("A") },
      T0,
    );
    const { entity: completed } = Todo.setStatus(active, "completed", at(1));
    const { entity: renamed } = Todo.rename(completed, title("B"), at(2));
    expect(renamed.status).toBe("completed");
    expect(renamed.title as unknown as string).toBe("B");
  });
});

describe("Todo.delete", () => {
  it("returns the tombstone and the deleted draft stamped with the same instant", () => {
    const { entity: todo } = Todo.create(
      { id: id(85), title: title("bye") },
      T0,
    );
    const { entity: tombstone, eventDrafts } = Todo.delete(todo, at(3));
    expect(tombstone).toEqual({
      status: "deleted",
      id: todo.id,
      deletedAt: at(3),
    });
    expect(eventDrafts).toHaveLength(1);
    const draft = eventDrafts[0];
    if (!draft || draft.type !== "todo.deleted") {
      expect.fail("expected a todo.deleted event");
      return;
    }
    expect(draft.payload.todoId).toBe(todo.id);
    expect(draft.occurredAt.getTime()).toBe(tombstone.deletedAt.getTime());
  });
});

describe("Todo.reconstruct", () => {
  const validRow = () => ({
    id: `${ID_BASE}${(100).toString(16).padStart(12, "0")}`,
    title: "rehydrated",
    status: "active",
    version: 3,
    createdAt: T0,
    updatedAt: at(1),
  });

  it("rebuilds an entity from a well-formed persistence row", () => {
    const row = validRow();
    const todo = Todo.reconstruct(row);
    expect(todo.id as unknown as string).toBe(row.id);
    expect(todo.title as unknown as string).toBe("rehydrated");
    expect(todo.status).toBe("active");
    expect(todo.version).toBe(3);
  });

  // Rehydration must not surface as `BusinessRuleError`: a stored row that
  // violates an invariant is a data-integrity issue, not a user-input
  // failure. Adapters depend on this distinction to translate cleanly into
  // `SystemError(DataIntegrityError)`.
  it("throws RehydrationError (not BusinessRuleError) when stored title is empty", () => {
    try {
      Todo.reconstruct({ ...validRow(), title: "   " });
      expect.fail("should have thrown");
    } catch (error) {
      expect(isRehydrationError(error)).toBe(true);
      expect(isBusinessRuleError(error)).toBe(false);
      if (isRehydrationError(error)) {
        expect(isBusinessRuleError(error.cause)).toBe(true);
      }
    }
  });

  it("throws RehydrationError when stored status is unknown", () => {
    try {
      Todo.reconstruct({ ...validRow(), status: "archived" });
      expect.fail("should have thrown");
    } catch (error) {
      expect(isRehydrationError(error)).toBe(true);
    }
  });

  it("throws RehydrationError when stored version is negative", () => {
    try {
      Todo.reconstruct({ ...validRow(), version: -1 });
      expect.fail("should have thrown");
    } catch (error) {
      expect(isRehydrationError(error)).toBe(true);
    }
  });
});
