import { Todo } from "@repo/core/domain/todo/entity";
import { TodoId } from "@repo/core/domain/todo/valueObject";
import { NotFoundError } from "../errors";
import type { ServiceArgs } from "../types";

export type DeleteTodoInput = {
  id: string;
};

export async function deleteTodo({
  container,
  input,
}: ServiceArgs<DeleteTodoInput>): Promise<void> {
  const now = container.clock.now();
  const id = TodoId.create(input.id);

  await container.unitOfWorkProvider.run(
    async ({ todoRepository, collectEvents }) => {
      const found = await todoRepository.findById(id);
      if (!found) {
        throw new NotFoundError(
          "TODO_NOT_FOUND",
          `Todo not found: ${input.id}`,
        );
      }
      const { entity: tombstone, eventDrafts } = Todo.delete(found.entity, now);
      await todoRepository.delete(tombstone, found.expectedVersion);
      collectEvents(eventDrafts);
    },
  );
}
