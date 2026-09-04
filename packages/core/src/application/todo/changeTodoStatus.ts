import { Todo } from "@repo/core/domain/todo/entity";
import { TodoId, type TodoStatus } from "@repo/core/domain/todo/valueObject";
import { NotFoundError } from "../errors";
import type { ServiceArgs } from "../types";
import { type TodoView, toTodoView } from "./view";

export type ChangeTodoStatusInput = {
  id: string;
  status: TodoStatus;
};

export type ChangeTodoStatusOutput = {
  todo: TodoView;
};

export async function changeTodoStatus({
  container,
  input,
}: ServiceArgs<ChangeTodoStatusInput>): Promise<ChangeTodoStatusOutput> {
  const now = container.clock.now();
  const id = TodoId.create(input.id);

  const next = await container.unitOfWorkProvider.run(
    async ({ todoRepository, collectEvents }) => {
      const found = await todoRepository.findById(id);
      if (!found) {
        throw new NotFoundError(
          "TODO_NOT_FOUND",
          `Todo not found: ${input.id}`,
        );
      }

      const { entity, eventDrafts } = Todo.setStatus(
        found.entity,
        input.status,
        now,
      );
      if (eventDrafts.length === 0) return found.entity;
      await todoRepository.save(entity, found.expectedVersion);
      collectEvents(eventDrafts);
      return entity;
    },
  );

  return { todo: toTodoView(next) };
}
