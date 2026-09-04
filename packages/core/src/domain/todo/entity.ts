import type { WithEventDrafts } from "@repo/core/domain/common/event";
import { Version } from "@repo/core/domain/common/version";
import { RehydrationError } from "@repo/core/domain/error";
import { type TodoEvent, TodoEvents } from "./events";
import { TodoId, TodoStatus, TodoTitle } from "./valueObject";

type TodoBase = Readonly<{
  id: TodoId;
  title: TodoTitle;
  version: Version;
  createdAt: Date;
  updatedAt: Date;
}>;

export type ActiveTodo = TodoBase & Readonly<{ status: "active" }>;
export type CompletedTodo = TodoBase & Readonly<{ status: "completed" }>;

export type Todo = ActiveTodo | CompletedTodo;

/**
 * Marker left behind when a todo is deleted. Deletion is never a physical
 * removal: the tombstone keeps the aggregate id resolvable so a late event
 * for it (from another client, or a pending local event being rebased) is
 * recognised as "already deleted" instead of "never existed".
 */
export type TodoTombstone = Readonly<{
  status: "deleted";
  id: TodoId;
  deletedAt: Date;
}>;

/** Everything an aggregate id can resolve to: a live todo or its tombstone. */
export type TodoState = Todo | TodoTombstone;

export const TodoState = {
  isTombstone: (state: TodoState): state is TodoTombstone =>
    state.status === "deleted",
  isLive: (state: TodoState): state is Todo => state.status !== "deleted",
  tombstone: (id: TodoId, deletedAt: Date): TodoTombstone => ({
    status: "deleted",
    id,
    deletedAt,
  }),
};

function withStatus<TStatus extends TodoStatus>(
  todo: Todo,
  status: TStatus,
  now: Date,
): TodoBase & Readonly<{ status: TStatus }> {
  return {
    ...todo,
    status,
    version: Version.next(todo.version),
    updatedAt: now,
  };
}

/**
 * Moves the todo to `status`. Set semantics: asking for the status it
 * already has changes nothing and emits nothing, so the same call is what
 * a usecase makes on user intent and what `applyTodoEvent` makes on a
 * replayed event.
 */
function setStatus(
  todo: Todo,
  status: TodoStatus,
  now: Date,
): WithEventDrafts<Todo, TodoEvent> {
  if (todo.status === status) return { entity: todo, eventDrafts: [] };
  const next: Todo =
    status === "completed"
      ? withStatus(todo, "completed", now)
      : withStatus(todo, "active", now);
  return {
    entity: next,
    eventDrafts: [TodoEvents.statusChanged(next.id, status, now)],
  };
}

/** Set semantics as well: renaming to the current title is a no-op. */
function rename(
  todo: Todo,
  title: TodoTitle,
  now: Date,
): WithEventDrafts<Todo, TodoEvent> {
  if (title === todo.title) return { entity: todo, eventDrafts: [] };
  const next: Todo = {
    ...todo,
    title,
    version: Version.next(todo.version),
    updatedAt: now,
  };
  return {
    entity: next,
    eventDrafts: [TodoEvents.renamed(next.id, title, now)],
  };
}

/**
 * The terminal transition. The tombstone is the successor state, so it
 * carries the same `now` the event does — storage and the event stream
 * never disagree about when the todo went away.
 */
function remove(
  todo: Todo,
  now: Date,
): WithEventDrafts<TodoTombstone, TodoEvent> {
  return {
    entity: TodoState.tombstone(todo.id, now),
    eventDrafts: [TodoEvents.deleted(todo.id, now)],
  };
}

// Loose-typed because adapters feed untrusted persistence rows; each field
// is re-validated through its value object inside `reconstruct`.
type ReconstructInput = Readonly<{
  id: string;
  title: string;
  status: string;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}>;

/**
 * Transitions take value objects, not raw input: the caller builds them
 * at its boundary (a usecase from transport input, a decoder from the
 * wire) so a `BusinessRuleError` surfaces before any transaction opens.
 * `reconstruct` is the one entry that takes primitives, because a stored
 * row is exactly what has not been through a value object yet.
 */
export const Todo = {
  isActive: (todo: Todo): todo is ActiveTodo => todo.status === "active",
  isCompleted: (todo: Todo): todo is CompletedTodo =>
    todo.status === "completed",

  create: (
    params: Readonly<{ id: TodoId; title: TodoTitle }>,
    now: Date,
  ): WithEventDrafts<ActiveTodo, TodoEvent> => {
    const todo: ActiveTodo = {
      status: "active",
      id: params.id,
      title: params.title,
      version: Version.initial(),
      createdAt: now,
      updatedAt: now,
    };
    return {
      entity: todo,
      eventDrafts: [TodoEvents.created(todo.id, todo.title, now)],
    };
  },

  // Value objects throw `BusinessRuleError` from their `create` paths to
  // signal "fresh input is invalid" at the usecase boundary. The same
  // failure during rehydration is operationally a different beast — it
  // means stored data has drifted from the schema — so wrap any error
  // here into `RehydrationError`. Adapters translate it to
  // `SystemError(DataIntegrityError)`; usecases never see either.
  reconstruct: (input: ReconstructInput): Todo => {
    try {
      const base = {
        id: TodoId.create(input.id),
        title: TodoTitle.create(input.title),
        version: Version.create(input.version),
        createdAt: input.createdAt,
        updatedAt: input.updatedAt,
      };
      const status = TodoStatus.create(input.status);
      return status === "completed"
        ? ({ ...base, status } satisfies CompletedTodo)
        : ({ ...base, status } satisfies ActiveTodo);
    } catch (error) {
      throw new RehydrationError(
        `Failed to rehydrate Todo (id=${input.id})`,
        error,
      );
    }
  },

  setStatus,

  rename,

  delete: remove,
};
