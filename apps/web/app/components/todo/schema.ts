import { z } from "zod";

// Transport-boundary schemas — shape / DoS checks only. Business
// invariants (trimmed length, allowed statuses) are re-checked by the
// value objects when the usecase runs.
export const TODO_TITLE_MAX_LENGTH = 140;

const title = z.string().trim().min(1).max(TODO_TITLE_MAX_LENGTH);

export const createTodoSchema = z.object({ title });

export const renameTodoSchema = z.object({ title });
