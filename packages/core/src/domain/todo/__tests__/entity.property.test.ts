import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { Todo, type Todo as TodoType } from "../entity";
import { TodoId, TodoTitle } from "../valueObject";

/**
 * Property-based tests for Todo aggregate behaviour.
 *
 * These cover invariants that would be tedious to enumerate with example-
 * based tests: status round trips, rename's effect on the title, state
 * transitions always emitting exactly one auditable event.
 */

// fast-check arbitrary for a valid title (trimmed length in 1..140). Use
// lowercase letters so we never hit the whitespace / length branches
// accidentally.
const titleArb = fc
  .stringMatching(/^[a-z]{1,140}$/)
  .map((raw) => TodoTitle.create(raw));

// Single fixed instant for every property invocation. Using a constant rather
// than `fc.date()` keeps the property focused on the structural invariant
// without conflating it with timestamp behaviour.
const NOW = new Date(0);

// Stable id helpers — the domain does not mint ids itself, so each property
// supplies its own. The fixed prefix keeps the values readable in fast-check
// shrinking output.
const ID_BASE = "00000000-0000-7000-8000-";
let counter = 0;
const nextTodoId = (): TodoId => {
  counter += 1;
  return TodoId.create(`${ID_BASE}${counter.toString(16).padStart(12, "0")}`);
};

const opposite = (todo: TodoType) =>
  todo.status === "active" ? "completed" : "active";

describe("Todo.setStatus (property)", () => {
  it("complete then reopen restores the original status", () => {
    fc.assert(
      fc.property(titleArb, (title) => {
        const { entity: initial } = Todo.create(
          { id: nextTodoId(), title },
          NOW,
        );
        const { entity: completed } = Todo.setStatus(initial, "completed", NOW);
        const { entity: reopened } = Todo.setStatus(completed, "active", NOW);
        expect(reopened.status).toBe(initial.status);
      }),
    );
  });

  it("each real transition increments version by 1 and emits one statusChanged draft", () => {
    fc.assert(
      fc.property(titleArb, fc.boolean(), (title, completeFirst) => {
        const { entity: created } = Todo.create(
          { id: nextTodoId(), title },
          NOW,
        );
        const initial = completeFirst
          ? Todo.setStatus(created, "completed", NOW).entity
          : created;

        const target = opposite(initial);
        const { entity: after, eventDrafts } = Todo.setStatus(
          initial,
          target,
          NOW,
        );
        expect(after.status).toBe(target);
        expect(after.version).toBe(initial.version + 1);
        expect(eventDrafts).toHaveLength(1);
        const draft = eventDrafts[0];
        if (!draft || draft.type !== "todo.statusChanged") {
          expect.fail("expected a single todo.statusChanged draft");
          return;
        }
        expect(draft.payload.status).toBe(target);
        expect(draft.payload.todoId).toBe(initial.id);
      }),
    );
  });

  it("setting the current status is a no-op", () => {
    fc.assert(
      fc.property(titleArb, fc.boolean(), (title, completeFirst) => {
        const { entity: created } = Todo.create(
          { id: nextTodoId(), title },
          NOW,
        );
        const initial = completeFirst
          ? Todo.setStatus(created, "completed", NOW).entity
          : created;
        const { entity: same, eventDrafts } = Todo.setStatus(
          initial,
          initial.status,
          NOW,
        );
        expect(same).toBe(initial);
        expect(eventDrafts).toHaveLength(0);
      }),
    );
  });
});

describe("Todo.rename (property)", () => {
  it("produces an entity whose title equals the new title", () => {
    fc.assert(
      fc.property(titleArb, titleArb, (initial, next) => {
        const { entity: created } = Todo.create(
          { id: nextTodoId(), title: initial },
          NOW,
        );
        const { entity: renamed } = Todo.rename(created, next, NOW);
        expect(renamed.title).toBe(next);
      }),
    );
  });

  it("version is bumped iff the title actually changed", () => {
    fc.assert(
      fc.property(titleArb, titleArb, (a, b) => {
        const { entity: created } = Todo.create(
          { id: nextTodoId(), title: a },
          NOW,
        );
        const { entity: renamed, eventDrafts } = Todo.rename(created, b, NOW);
        if (a === b) {
          expect(renamed).toBe(created);
          expect(eventDrafts).toHaveLength(0);
        } else {
          expect(renamed.version).toBe(created.version + 1);
          expect(eventDrafts).toHaveLength(1);
          expect(eventDrafts[0]?.type).toBe("todo.renamed");
        }
      }),
    );
  });
});

describe("Todo state transitions (property)", () => {
  it("every state-changing operation emits exactly one audit draft", () => {
    // Model state transitions as a small DSL and check that each
    // non-idempotent step produces exactly one draft. This guards against
    // accidental dropped events in future refactors. Deletion is terminal:
    // the walk stops there.
    const opArb = fc.constantFrom(
      "toggle" as const,
      "rename" as const,
      "delete" as const,
    );

    fc.assert(
      fc.property(
        titleArb,
        fc.array(fc.tuple(opArb, titleArb), { minLength: 1, maxLength: 6 }),
        (initialTitle, ops) => {
          const { entity: created, eventDrafts: createDrafts } = Todo.create(
            { id: nextTodoId(), title: initialTitle },
            NOW,
          );
          expect(createDrafts).toHaveLength(1);
          expect(createDrafts[0]?.type).toBe("todo.created");

          let current: TodoType = created;
          for (const [op, newTitle] of ops) {
            switch (op) {
              case "delete": {
                const { entity, eventDrafts } = Todo.delete(current, NOW);
                expect(entity.status).toBe("deleted");
                expect(eventDrafts).toHaveLength(1);
                expect(eventDrafts[0]?.type).toBe("todo.deleted");
                return;
              }
              case "toggle": {
                const { entity, eventDrafts } = Todo.setStatus(
                  current,
                  opposite(current),
                  NOW,
                );
                expect(eventDrafts).toHaveLength(1);
                expect(eventDrafts[0]?.type).toBe("todo.statusChanged");
                current = entity;
                break;
              }
              case "rename": {
                const changed = newTitle !== current.title;
                const { entity, eventDrafts } = Todo.rename(
                  current,
                  newTitle,
                  NOW,
                );
                expect(eventDrafts).toHaveLength(changed ? 1 : 0);
                current = entity;
                break;
              }
            }
          }
        },
      ),
    );
  });
});
