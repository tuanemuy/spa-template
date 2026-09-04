import { TodoTitle } from "@repo/core/domain/todo/valueObject";
import { z } from "zod";

// Transport-boundary schemas — shape / DoS checks only. Business
// invariants are re-checked by the value objects when the usecase runs;
// the length bound is the value object's so the two cannot drift.
const title = z.string().trim().min(1).max(TodoTitle.maxLength);

export const createTodoSchema = z.object({ title });

export const renameTodoSchema = z.object({ title });
