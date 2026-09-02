import { z } from "zod";

// Transport-boundary schemas — shape / DoS checks only. Business
// invariants (trimmed length, allowed statuses) are re-checked by the
// value objects when the usecase runs.
export const TODO_TITLE_MAX_LENGTH = 140;

export const createTodoSchema = z.object({
  title: z.string().trim().min(1).max(TODO_TITLE_MAX_LENGTH),
});
