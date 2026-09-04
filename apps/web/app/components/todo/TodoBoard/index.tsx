import { useCallback, useEffect, useRef, useState } from "react";
import { useCommands } from "@/commands/context";
import { displayError } from "@/presentation/errorDisplay";
import {
  type SerializedError,
  serializeError,
} from "@/presentation/serializedError";
import { useRuntime } from "@/store/context";
import { useTodoIntent, useTodoListUi } from "@/store/todoListUi";
import { useTodoIds } from "@/store/todoQueries";
import { CreateTodoForm } from "../CreateTodoForm";
import { TodoItem } from "../TodoItem";
import { TodoListSkeleton } from "../TodoListSkeleton";

const NO_IDS: readonly string[] = [];

/**
 * The list. It subscribes to the *ids* of the todo collection only, so a
 * field change on one row (toggle, rename) never re-renders the list or
 * its other rows — each `TodoItem` subscribes to its own row by id.
 *
 * Delete is a list-membership change and runs here: the optimistic
 * removal unmounts the row before the write settles, so a row-owned
 * delete would lose its own error UI. The callback is stable so `memo`
 * on the rows keeps working. Deleting the selected row hands the
 * selection to its neighbour, so `⌫ ⌫ ⌫` clears rows one after another.
 *
 * The list also owns the keyboard selection (`j` / `k`), reading the id
 * order through a ref so the row callbacks stay stable across
 * membership changes.
 *
 * The skeleton covers the one-time hydration from IndexedDB; after that
 * the collection stays subscribed and every mutation is applied
 * optimistically before it is persisted.
 */
export function TodoBoard() {
  const { todos, actions } = useRuntime();
  const ui = useTodoListUi();
  const { data: rows, isReady } = useTodoIds(todos.collection);
  const deleteIntent = useTodoIntent(ui, "delete");
  const [error, setError] = useState<SerializedError | null>(null);

  const idsRef = useRef<readonly string[]>(NO_IDS);
  useEffect(() => {
    idsRef.current = rows.map((row) => row.id);
  }, [rows]);

  const onDelete = useCallback(
    (id: string) => {
      setError(null);
      if (ui.get().selectedId === id) {
        ui.select(neighbourOf(idsRef.current, id));
      }
      actions.deleteTodo(id).isPersisted.promise.catch((cause: unknown) => {
        setError(serializeError(cause));
      });
    },
    [actions, ui],
  );

  useEffect(() => {
    if (deleteIntent === null) return;
    onDelete(deleteIntent.id);
    ui.settle(deleteIntent);
  }, [deleteIntent, onDelete, ui]);

  const move = (delta: 1 | -1): void => {
    const ids = idsRef.current;
    if (ids.length === 0) return;
    const current = ui.get().selectedId;
    const index = current === null ? -1 : ids.indexOf(current);
    const next =
      index === -1
        ? ids[delta === 1 ? 0 : ids.length - 1]
        : ids[Math.min(Math.max(index + delta, 0), ids.length - 1)];
    if (next !== undefined) ui.select(next);
  };

  useCommands([
    {
      id: "todo.next",
      label: "次の Todo を選択",
      group: "Todo",
      keys: ["j", "arrowdown"],
      hidden: true,
      run: () => move(1),
    },
    {
      id: "todo.previous",
      label: "前の Todo を選択",
      group: "Todo",
      keys: ["k", "arrowup"],
      hidden: true,
      run: () => move(-1),
    },
    {
      id: "todo.deselect",
      label: "選択を解除",
      group: "Todo",
      keys: ["escape"],
      hidden: true,
      run: () => ui.select(null),
    },
  ]);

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

function neighbourOf(ids: readonly string[], id: string): string | null {
  const index = ids.indexOf(id);
  if (index === -1) return null;
  return ids[index + 1] ?? ids[index - 1] ?? null;
}
