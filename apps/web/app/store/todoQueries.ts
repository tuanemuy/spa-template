import type { TodoView } from "@repo/core/application/todo/view";
import { eq, useLiveQuery } from "@tanstack/react-db";
import type { TodoCollection } from "./todoCollection";

/**
 * Row ids only, newest first. Projecting to `id` is what keeps the list
 * from re-rendering when a row's fields change: the live query re-emits
 * only when membership or order changes.
 */
export function useTodoIds(collection: TodoCollection) {
  return useLiveQuery((q) =>
    q
      .from({ todo: collection })
      .orderBy(({ todo }) => todo.id, "desc")
      .select(({ todo }) => ({ id: todo.id })),
  );
}

/**
 * What the palette searches: every row's id / title / status, newest
 * first. This re-emits on any row change, so subscribe only while the
 * palette is open.
 */
export function useTodoSummaries(collection: TodoCollection) {
  return useLiveQuery((q) =>
    q
      .from({ todo: collection })
      .orderBy(({ todo }) => todo.id, "desc")
      .select(({ todo }) => ({
        id: todo.id,
        title: todo.title,
        status: todo.status,
      })),
  );
}

/** One row, subscribed by its own id. Only this row's changes re-render. */
export function useTodo(
  collection: TodoCollection,
  id: string,
): TodoView | undefined {
  const { data } = useLiveQuery((q) =>
    q
      .from({ todo: collection })
      .where(({ todo }) => eq(todo.id, id))
      .findOne(),
  );
  return data;
}
