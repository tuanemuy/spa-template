import { useCallback, useState } from "react";
import { displayError } from "@/presentation/errorDisplay";
import {
  type SerializedError,
  serializeError,
} from "@/presentation/serializedError";
import { useRuntime } from "@/store/context";
import { useTodoIds } from "@/store/todoQueries";
import { CreateTodoForm } from "../CreateTodoForm";
import { TodoItem } from "../TodoItem";
import { TodoListSkeleton } from "../TodoListSkeleton";

/**
 * The list. It subscribes to the *ids* of the todo collection only, so a
 * field change on one row (toggle, rename) never re-renders the list or
 * its other rows — each `TodoItem` subscribes to its own row by id.
 *
 * Delete is a list-membership change and runs here: the optimistic
 * removal unmounts the row before the write settles, so a row-owned
 * delete would lose its own error UI. The callback is stable so `memo`
 * on the rows keeps working.
 *
 * The skeleton covers the one-time hydration from IndexedDB; after that
 * the collection stays subscribed and every mutation is applied
 * optimistically before it is persisted.
 */
export function TodoBoard() {
  const { todos, actions } = useRuntime();
  const { data: rows, isReady } = useTodoIds(todos.collection);
  const [error, setError] = useState<SerializedError | null>(null);

  const onDelete = useCallback(
    (id: string) => {
      setError(null);
      actions.deleteTodo(id).isPersisted.promise.catch((cause: unknown) => {
        setError(serializeError(cause));
      });
    },
    [actions],
  );

  if (!isReady) {
    return <TodoListSkeleton />;
  }

  return (
    <section>
      <h1>Todos ({rows.length})</h1>
      <CreateTodoForm />
      <p className="text-red-500" aria-live="polite">
        {error !== null ? displayError(error) : ""}
      </p>
      {rows.length === 0 ? (
        <p>まだ Todo がありません。</p>
      ) : (
        <ul>
          {rows.map(({ id }) => (
            <TodoItem key={id} id={id} onDelete={onDelete} />
          ))}
        </ul>
      )}
    </section>
  );
}
