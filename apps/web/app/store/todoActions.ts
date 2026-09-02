import type { RequestContainer } from "@repo/core/application/di/types";
import { changeTodoStatus } from "@repo/core/application/todo/changeTodoStatus";
import { createTodo } from "@repo/core/application/todo/createTodo";
import { deleteTodo } from "@repo/core/application/todo/deleteTodo";
import { renameTodo } from "@repo/core/application/todo/renameTodo";
import type { TodoView } from "@repo/core/application/todo/view";
import { createOptimisticAction, type Transaction } from "@tanstack/db";
import type { TodoStore } from "./todoCollection";

export type TodoActions = Readonly<{
  /** Mints the id up front so the caller can address the row immediately. */
  createTodo: (title: string) => { id: string; transaction: Transaction };
  toggleTodo: (id: string, completed: boolean) => Transaction;
  renameTodo: (id: string, title: string) => Transaction;
  deleteTodo: (id: string) => Transaction;
}>;

export type TodoActionsDeps = Readonly<{
  container: RequestContainer;
  todos: TodoStore;
  /**
   * Fired after a mutation committed and the read model reflects it —
   * the hook that tells other tabs which aggregates to re-read.
   */
  onCommitted?: (aggregateIds: readonly string[]) => void;
}>;

/**
 * Optimistic actions over the todo collection.
 *
 * `onMutate` applies the change to the collection synchronously, so the
 * UI re-renders before any I/O. `mutationFn` runs the usecase (one
 * IndexedDB transaction: aggregate + outbox) and publishes the committed
 * row through the store — that write is what lets TanStack DB drop the
 * optimistic overlay without the row flickering back. If the usecase
 * throws, the transaction fails and the overlay is rolled back.
 */
export function createTodoActions(deps: TodoActionsDeps): TodoActions {
  const { container, todos } = deps;
  const committed = (id: string): void => deps.onCommitted?.([id]);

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
      committed(id);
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
      committed(id);
    },
  });

  const rename = createOptimisticAction<{ id: string; title: string }>({
    onMutate: ({ id, title }) => {
      todos.collection.update(id, (draft) => {
        draft.title = title.trim();
      });
    },
    mutationFn: async ({ id, title }) => {
      const { todo } = await renameTodo({ container, input: { id, title } });
      todos.confirm([todo]);
      committed(id);
    },
  });

  const remove = createOptimisticAction<{ id: string }>({
    onMutate: ({ id }) => {
      todos.collection.delete(id);
    },
    mutationFn: async ({ id }) => {
      await deleteTodo({ container, input: { id } });
      todos.confirmDeleted([id]);
      committed(id);
    },
  });

  return {
    createTodo: (title) => {
      const id = container.idGenerator.next();
      return { id, transaction: observe(create({ id, title })) };
    },
    toggleTodo: (id, completed) => observe(toggle({ id, completed })),
    renameTodo: (id, title) => observe(rename({ id, title })),
    deleteTodo: (id) => observe(remove({ id })),
  };
}

// A failed transaction rejects `isPersisted`; callers that want the error
// attach their own handler, but nobody is obliged to, so make sure the
// rejection never surfaces as unhandled.
function observe(transaction: Transaction): Transaction {
  transaction.isPersisted.promise.catch(() => {});
  return transaction;
}
