import { BusinessRuleError } from "@repo/core/domain/error";
import { Todo } from "@repo/core/domain/todo/entity";
import { TodoErrorCode } from "@repo/core/domain/todo/errorCode";
import { TodoId, TodoTitle } from "@repo/core/domain/todo/valueObject";
import type { ServiceArgs } from "../types";
import { type TodoView, toTodoView } from "./view";

/**
 * `id` is minted by the caller, not by the usecase. In the local-first
 * runtime the UI needs the id before the write settles (to render the
 * optimistic row and to address later events at the aggregate), and the
 * same id has to reach the sync server unchanged. The usecase only
 * verifies it against the deployment's `IdGenerator` format so a
 * malformed id is refused here rather than surfacing later as a
 * data-integrity failure on rehydration.
 */
export type CreateTodoInput = {
  id: string;
  title: string;
};

export type CreateTodoOutput = {
  todo: TodoView;
};

export async function createTodo({
  container,
  input,
}: ServiceArgs<CreateTodoInput>): Promise<CreateTodoOutput> {
  if (!container.idGenerator.validate(input.id)) {
    throw new BusinessRuleError(
      TodoErrorCode.InvalidId,
      `Invalid todo id: ${input.id}`,
    );
  }
  const now = container.clock.now();
  const { entity: todo, eventDrafts } = Todo.create(
    { id: TodoId.create(input.id), title: TodoTitle.create(input.title) },
    now,
  );

  await container.unitOfWorkProvider.run(
    async ({ todoRepository, collectEvents }) => {
      await todoRepository.insert(todo);
      collectEvents(eventDrafts);
    },
  );

  return { todo: toTodoView(todo) };
}
