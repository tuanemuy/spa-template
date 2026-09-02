import { memo, useId, useState } from "react";
import { displayError } from "@/presentation/errorDisplay";
import {
  type SerializedError,
  serializeError,
} from "@/presentation/serializedError";
import { useRuntime } from "@/store/context";
import { useTodo } from "@/store/todoQueries";

type Props = {
  id: string;
};

function todoErrorMessage(error: SerializedError): string {
  if (error.kind === "notFound") return "このTodoは既に削除されています";
  return displayError(error);
}

/**
 * One row. Subscribes to its own record by id, so only a change to this
 * record re-renders it. `memo` keeps a parent re-render (membership
 * change) from cascading into rows whose `id` prop is unchanged.
 *
 * The toggle is applied optimistically by the action; the checkbox is
 * never disabled while the write is in flight because the write is local
 * and there is nothing to wait for. An error rolls the row back and is
 * shown inline.
 */
export const TodoItem = memo(function TodoItem({ id }: Props) {
  const { todos, actions } = useRuntime();
  const todo = useTodo(todos.collection, id);
  const [error, setError] = useState<SerializedError | null>(null);
  const checkboxId = useId();
  const errorId = useId();

  if (todo === undefined) return null;

  const completed = todo.status === "completed";

  const onToggle = (checked: boolean) => {
    setError(null);
    actions
      .toggleTodo(id, checked)
      .isPersisted.promise.catch((cause: unknown) => {
        setError(serializeError(cause));
      });
  };

  return (
    <li>
      <input
        id={checkboxId}
        type="checkbox"
        checked={completed}
        onChange={(event) => onToggle(event.target.checked)}
        aria-describedby={error !== null ? errorId : undefined}
      />
      <label htmlFor={checkboxId}>
        <span className={completed ? "line-through" : "no-underline"}>
          {todo.title}
        </span>
      </label>
      <span id={errorId} aria-live="polite">
        {error !== null ? todoErrorMessage(error) : ""}
      </span>
    </li>
  );
});
