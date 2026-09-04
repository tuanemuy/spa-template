import type { EventDecoder } from "@repo/core/domain/common/event";
import type { TodoEvent } from "@repo/core/domain/todo/events";
import {
  TODO_STATUSES,
  TodoId,
  TodoTitle,
} from "@repo/core/domain/todo/valueObject";
import { z } from "zod";
import { buildEventDecoder } from "../events/buildDecoder";

const todoCreatedSchema = z.object({
  todoId: z.string(),
  title: z.string(),
});
const todoStatusChangedSchema = z.object({
  todoId: z.string(),
  status: z.enum(TODO_STATUSES),
});
const todoRenamedSchema = z.object({
  todoId: z.string(),
  title: z.string(),
});
const todoDeletedSchema = z.object({ todoId: z.string() });

export type TodoEventDecoders = {
  readonly [K in TodoEvent["type"]]: EventDecoder<
    Extract<TodoEvent, { type: K }>
  >;
};

export const todoEventDecoders: TodoEventDecoders = {
  "todo.created": buildEventDecoder("todo.created", todoCreatedSchema, (p) => ({
    todoId: TodoId.create(p.todoId),
    title: TodoTitle.create(p.title),
  })),
  "todo.statusChanged": buildEventDecoder(
    "todo.statusChanged",
    todoStatusChangedSchema,
    (p) => ({ todoId: TodoId.create(p.todoId), status: p.status }),
  ),
  "todo.renamed": buildEventDecoder("todo.renamed", todoRenamedSchema, (p) => ({
    todoId: TodoId.create(p.todoId),
    title: TodoTitle.create(p.title),
  })),
  "todo.deleted": buildEventDecoder("todo.deleted", todoDeletedSchema, (p) => ({
    todoId: TodoId.create(p.todoId),
  })),
};
