import { type FormEvent, memo, useId, useState } from "react";
import { displayError } from "@/presentation/errorDisplay";
import {
  type SerializedError,
  serializeError,
} from "@/presentation/serializedError";
import { validateInput } from "@/presentation/validator";
import { useRuntime } from "@/store/context";
import { useTodo } from "@/store/todoQueries";
import { renameTodoSchema, TODO_TITLE_MAX_LENGTH } from "../schema";

const validateRenameTodo = validateInput(renameTodoSchema);

type Props = {
  id: string;
  /** Delete is owned by the list: the row unmounts before the write settles. */
  onDelete: (id: string) => void;
};

function todoErrorMessage(error: SerializedError): string {
  if (error.kind === "notFound") return "このTodoは既に削除されています";
  if (error.kind === "validation") {
    const first = error.fieldErrors?.title?.[0];
    if (first !== undefined) return first;
  }
  return displayError(error);
}

/**
 * One row. Subscribes to its own record by id, so only a change to this
 * record re-renders it. `memo` keeps a parent re-render (membership
 * change) from cascading into rows whose props are unchanged.
 *
 * Toggle and rename are in-item mutations, applied optimistically by the
 * action; nothing is disabled while the write is in flight because the
 * write is local and there is nothing to wait for. An error rolls the row
 * back and is shown inline.
 */
export const TodoItem = memo(function TodoItem({ id, onDelete }: Props) {
  const { todos, actions } = useRuntime();
  const todo = useTodo(todos.collection, id);
  const [error, setError] = useState<SerializedError | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const checkboxId = useId();
  const errorId = useId();

  if (todo === undefined) return null;

  const completed = todo.status === "completed";
  const editing = draft !== null;

  const report = (cause: unknown) => setError(serializeError(cause));

  const onToggle = (checked: boolean) => {
    setError(null);
    actions.toggleTodo(id, checked).isPersisted.promise.catch(report);
  };

  const onRename = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (draft === null) return;
    setError(null);
    let input: { title: string };
    try {
      input = validateRenameTodo({ title: draft });
    } catch (cause) {
      report(cause);
      return;
    }
    setDraft(null);
    if (input.title === todo.title) return;
    actions.renameTodo(id, input.title).isPersisted.promise.catch(report);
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
      {editing ? (
        <form onSubmit={onRename}>
          <input
            type="text"
            aria-label="タイトルを編集"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") setDraft(null);
            }}
            maxLength={TODO_TITLE_MAX_LENGTH}
            // biome-ignore lint/a11y/noAutofocus: the field appears in response to the user's own click
            autoFocus
          />
          <button type="submit">保存</button>
          <button type="button" onClick={() => setDraft(null)}>
            キャンセル
          </button>
        </form>
      ) : (
        <>
          <label htmlFor={checkboxId}>
            <span className={completed ? "line-through" : "no-underline"}>
              {todo.title}
            </span>
          </label>
          <button
            type="button"
            aria-label={`${todo.title} を編集`}
            onClick={() => {
              setError(null);
              setDraft(todo.title);
            }}
          >
            編集
          </button>
          <button
            type="button"
            aria-label={`${todo.title} を削除`}
            onClick={() => onDelete(id)}
          >
            削除
          </button>
        </>
      )}
      <span id={errorId} aria-live="polite">
        {error !== null ? todoErrorMessage(error) : ""}
      </span>
    </li>
  );
});
