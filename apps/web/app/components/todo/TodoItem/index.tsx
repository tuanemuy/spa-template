import { TodoTitle } from "@repo/core/domain/todo/valueObject";
import {
  type FormEvent,
  memo,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { useCommands } from "@/commands/context";
import { displayError } from "@/presentation/errorDisplay";
import {
  type SerializedError,
  serializeError,
} from "@/presentation/serializedError";
import { validateInput } from "@/presentation/validator";
import { useRuntime } from "@/store/context";
import {
  useIsTodoSelected,
  useTodoIntent,
  useTodoListUi,
} from "@/store/todoListUi";
import { useTodo } from "@/store/todoQueries";
import { renameTodoSchema } from "../schema";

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
 * One row. Subscribes to its own record by id and to its own `selected`
 * flag, so only a change to this record — or the selection entering or
 * leaving it — re-renders it. `memo` keeps a parent re-render
 * (membership change) from cascading into rows whose props are unchanged.
 *
 * Toggle and rename are in-item mutations, applied optimistically by the
 * action; nothing is disabled while the write is in flight because the
 * write is local and there is nothing to wait for. An error rolls the row
 * back and is shown inline.
 *
 * While selected, the row owns the single-letter shortcuts that act on
 * it (`e` rename, `x` toggle, ⌫ delete) and consumes `edit` intents from
 * the palette. Delete goes back to the list through `onDelete`.
 */
export const TodoItem = memo(function TodoItem({ id, onDelete }: Props) {
  const { todos, actions } = useRuntime();
  const ui = useTodoListUi();
  const todo = useTodo(todos.collection, id);
  const selected = useIsTodoSelected(ui, id);
  const editIntent = useTodoIntent(ui, "edit", id);
  const [error, setError] = useState<SerializedError | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const rowRef = useRef<HTMLLIElement>(null);
  const checkboxId = useId();
  const errorId = useId();

  const title = todo?.title;
  const completed = todo?.status === "completed";

  const report = (cause: unknown) => setError(serializeError(cause));

  const beginEdit = useCallback(() => {
    if (title === undefined) return;
    setError(null);
    setDraft(title);
  }, [title]);

  // The checkbox is the one place a boolean exists; everything inward
  // speaks in `TodoStatus`.
  const onToggle = (checked: boolean) => {
    setError(null);
    actions
      .setTodoStatus(id, checked ? "completed" : "active")
      .isPersisted.promise.catch(report);
  };

  useEffect(() => {
    if (editIntent === null) return;
    beginEdit();
    ui.settle(editIntent);
  }, [editIntent, beginEdit, ui]);

  useEffect(() => {
    if (!selected) return;
    rowRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [selected]);

  useCommands(
    selected && todo !== undefined
      ? [
          {
            id: "todo.rename",
            label: "名前を変更",
            group: "Todo",
            keys: ["e", "enter"],
            run: beginEdit,
          },
          {
            id: "todo.toggle",
            label: completed ? "未完了に戻す" : "完了にする",
            group: "Todo",
            keys: ["x"],
            run: () => onToggle(!completed),
          },
          {
            id: "todo.delete",
            label: "削除",
            group: "Todo",
            keys: ["backspace", "delete"],
            run: () => onDelete(id),
          },
        ]
      : undefined,
    1,
  );

  if (todo === undefined) return null;

  const editing = draft !== null;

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
    // biome-ignore lint/a11y/useKeyWithClickEvents: keyboard selection is the list's `j` / `k`
    <li
      ref={rowRef}
      data-selected={selected ? "" : undefined}
      onClick={() => ui.select(id)}
      className="rounded-sm data-selected:bg-primary-lighter data-selected:ring-1 data-selected:ring-primary-light"
    >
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
            maxLength={TodoTitle.maxLength}
            // biome-ignore lint/a11y/noAutofocus: the field appears in response to the user's own action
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
            onClick={beginEdit}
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
