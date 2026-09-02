import type { EventDraft } from "@repo/core/domain/common/event";
import { Todo } from "./entity";
import { type TodoEvent, TodoEvents } from "./events";
import type { TodoId } from "./valueObject";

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

export type ApplyResult =
  | {
      readonly kind: "applied";
      readonly state: TodoState;
      readonly eventDrafts: readonly EventDraft<TodoEvent>[];
    }
  | { readonly kind: "noop" }
  | { readonly kind: "missing" };

/**
 * Applies one event to the current state of its aggregate.
 *
 * Events carry *intent* with set semantics, so applying the same event
 * twice — or applying an event whose outcome the state already reflects —
 * is a `noop`, never an error. This is what lets the sync server and every
 * client replay events in whatever order they arrive and still converge:
 * same-field conflicts resolve to whichever event is applied last (the
 * server's `sync_seq` order), different fields commute, and a tombstone
 * wins over everything that follows it.
 *
 * `missing` is reported when a non-`created` event targets an aggregate
 * that has no state yet; the caller decides whether to retry later (its
 * `created` may still be in flight) or to drop the event.
 *
 * Pure: the only clock is `now`, which stamps `updatedAt` / `deletedAt`.
 */
export function applyTodoEvent(
  current: TodoState | null,
  event: TodoEvent,
  now: Date,
): ApplyResult {
  if (current !== null && TodoState.isTombstone(current)) {
    return { kind: "noop" };
  }

  switch (event.type) {
    case "todo.created": {
      if (current !== null) return { kind: "noop" };
      const { entity, eventDrafts } = Todo.create(
        { id: event.payload.todoId, title: event.payload.title },
        now,
      );
      return { kind: "applied", state: entity, eventDrafts };
    }
    case "todo.toggled": {
      if (current === null) return { kind: "missing" };
      if (event.payload.completed) {
        if (Todo.isCompleted(current)) return { kind: "noop" };
        const { entity, eventDrafts } = Todo.complete(current, now);
        return { kind: "applied", state: entity, eventDrafts };
      }
      if (Todo.isActive(current)) return { kind: "noop" };
      const { entity, eventDrafts } = Todo.reopen(current, now);
      return { kind: "applied", state: entity, eventDrafts };
    }
    case "todo.renamed": {
      if (current === null) return { kind: "missing" };
      const { entity, eventDrafts } = Todo.rename(
        current,
        event.payload.title,
        now,
      );
      if (eventDrafts.length === 0) return { kind: "noop" };
      return { kind: "applied", state: entity, eventDrafts };
    }
    case "todo.deleted": {
      if (current === null) return { kind: "missing" };
      return {
        kind: "applied",
        state: TodoState.tombstone(current.id, now),
        eventDrafts: [TodoEvents.deleted(current.id, now)],
      };
    }
  }
}
