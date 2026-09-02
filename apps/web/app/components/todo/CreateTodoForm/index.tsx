import { type FormEvent, useId, useState } from "react";
import { displayError } from "@/presentation/errorDisplay";
import {
  type SerializedError,
  serializeError,
} from "@/presentation/serializedError";
import { validateInput } from "@/presentation/validator";
import { useRuntime } from "@/store/context";
import { createTodoSchema, TODO_TITLE_MAX_LENGTH } from "../schema";

const validateCreateTodo = validateInput(createTodoSchema);

/**
 * Add form. Submitting validates the input at the transport boundary,
 * dispatches the optimistic action, and clears the field immediately —
 * the new row is already in the list by the time this returns. A
 * persistence failure surfaces afterwards and the row disappears again.
 */
export function CreateTodoForm() {
  const { actions } = useRuntime();
  const [title, setTitle] = useState("");
  const [error, setError] = useState<SerializedError | null>(null);
  const titleId = useId();
  const titleErrorId = useId();
  const summaryErrorId = useId();

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);

    let input: { title: string };
    try {
      input = validateCreateTodo({ title });
    } catch (cause) {
      setError(serializeError(cause));
      return;
    }

    const { transaction } = actions.createTodo(input.title);
    setTitle("");
    transaction.isPersisted.promise.catch((cause: unknown) => {
      setError(serializeError(cause));
    });
  };

  const titleFieldErrors =
    error?.kind === "validation" ? error.fieldErrors?.title : undefined;
  const titleErrorMessage =
    titleFieldErrors !== undefined && titleFieldErrors.length > 0
      ? titleFieldErrors[0]
      : "";
  const summaryMessage =
    error !== null && titleFieldErrors === undefined ? displayError(error) : "";

  return (
    <form onSubmit={onSubmit}>
      <label htmlFor={titleId}>タイトル</label>
      <input
        id={titleId}
        name="title"
        type="text"
        value={title}
        onChange={(event) => setTitle(event.target.value)}
        maxLength={TODO_TITLE_MAX_LENGTH}
        required
        aria-invalid={titleFieldErrors !== undefined}
        aria-describedby={titleErrorMessage !== "" ? titleErrorId : undefined}
      />
      <p id={titleErrorId} className="text-red-500" aria-live="polite">
        {titleErrorMessage}
      </p>
      <button type="submit" disabled={title.trim().length === 0}>
        追加
      </button>
      <p id={summaryErrorId} className="text-red-500" aria-live="polite">
        {summaryMessage}
      </p>
    </form>
  );
}
