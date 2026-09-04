import type { EventDraft } from "@repo/core/domain/common/event";
import { Todo, type TodoState } from "./entity";
import type { TodoEvent } from "./events";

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
 * Each arm is the entity transition of the same name, so the semantics
 * live in exactly one place. Pure: the only clock is `now`, which stamps
 * `updatedAt` / `deletedAt`.
 */
export function applyTodoEvent(
  current: TodoState | null,
  event: TodoEvent,
  now: Date,
): ApplyResult {
  if (current !== null && current.status === "deleted") {
    return { kind: "noop" };
  }

  switch (event.type) {
    case "todo.created": {
      if (current !== null) return { kind: "noop" };
      return applied(
        Todo.create(
          { id: event.payload.todoId, title: event.payload.title },
          now,
        ),
      );
    }
    case "todo.statusChanged": {
      if (current === null) return { kind: "missing" };
      return applied(Todo.setStatus(current, event.payload.status, now));
    }
    case "todo.renamed": {
      if (current === null) return { kind: "missing" };
      return applied(Todo.rename(current, event.payload.title, now));
    }
    case "todo.deleted": {
      if (current === null) return { kind: "missing" };
      return applied(Todo.delete(current, now));
    }
  }
}

function applied(transition: {
  entity: TodoState;
  eventDrafts: readonly EventDraft<TodoEvent>[];
}): ApplyResult {
  if (transition.eventDrafts.length === 0) return { kind: "noop" };
  return {
    kind: "applied",
    state: transition.entity,
    eventDrafts: transition.eventDrafts,
  };
}
