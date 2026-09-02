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
 * The skeleton covers the one-time hydration from IndexedDB; after that
 * the collection stays subscribed and every mutation is applied
 * optimistically before it is persisted.
 */
export function TodoBoard() {
  const { todos } = useRuntime();
  const { data: rows, isReady } = useTodoIds(todos.collection);

  if (!isReady) {
    return <TodoListSkeleton />;
  }

  return (
    <section>
      <h1>Todos ({rows.length})</h1>
      <CreateTodoForm />
      {rows.length === 0 ? (
        <p>まだ Todo がありません。</p>
      ) : (
        <ul>
          {rows.map(({ id }) => (
            <TodoItem key={id} id={id} />
          ))}
        </ul>
      )}
    </section>
  );
}
