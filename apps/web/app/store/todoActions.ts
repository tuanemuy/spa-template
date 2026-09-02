import type { RequestContainer } from "@repo/core/application/di/types";
import { changeTodoStatus } from "@repo/core/application/todo/changeTodoStatus";
import { createTodo } from "@repo/core/application/todo/createTodo";
import type { TodoView } from "@repo/core/application/todo/view";
import { createOptimisticAction, type Transaction } from "@tanstack/db";
import type { TodoStore } from "./todoCollection";

export type TodoActions = Readonly<{
  /** Mints the id up front so the caller can address the row immediately. */
  createTodo: (title: string) => { id: string; transaction: Transaction };
  toggleTodo: (id: string, completed: boolean) => Transaction;
}>;

export type TodoActionsDeps = Readonly<{
  container: RequestContainer;
  todos: TodoStore;
}>;

/**
 * Optimistic actions over the todo collection.
 *
 * `onMutate` applies the change to the collection synchronously, so the
 * UI re-renders before any I/O. `mutationFn` runs the usecase (one
 * IndexedDB transaction: aggregate + outbox) and publishes the committed
 * row through `todos.confirm` — that write is what lets TanStack DB drop
 * the optimistic overlay without the row flickering back. If the usecase
 * throws, the transaction fails and the overlay is rolled back.
 */
export function createTodoActions(deps: TodoActionsDeps): TodoActions {
  const { container, todos } = deps;

  const create = createOptimisticAction<{ id: string; title: string }>({
    onMutate: ({ id, title }) => {
      const now = container.clock.now().toISOString();
      const optimistic: TodoView = {
        id,
        title: title.trim(),
        status: "active",
        createdAt: now,
        updatedAt: now,
      };
      todos.collection.insert(optimistic);
    },
    mutationFn: async ({ id, title }) => {
      const { todo } = await createTodo({ container, input: { id, title } });
      todos.confirm([todo]);
    },
  });

  const toggle = createOptimisticAction<{ id: string; completed: boolean }>({
    onMutate: ({ id, completed }) => {
      todos.collection.update(id, (draft) => {
        draft.status = completed ? "completed" : "active";
      });
    },
    mutationFn: async ({ id, completed }) => {
      const { todo } = await changeTodoStatus({
        container,
        input: { id, status: completed ? "completed" : "active" },
      });
      todos.confirm([todo]);
    },
  });

  return {
    createTodo: (title) => {
      const id = container.idGenerator.next();
      return { id, transaction: observe(create({ id, title })) };
    },
    toggleTodo: (id, completed) => observe(toggle({ id, completed })),
  };
}

// A failed transaction rejects `isPersisted`; callers that want the error
// attach their own handler, but nobody is obliged to, so make sure the
// rejection never surfaces as unhandled.
function observe(transaction: Transaction): Transaction {
  transaction.isPersisted.promise.catch(() => {});
  return transaction;
}
