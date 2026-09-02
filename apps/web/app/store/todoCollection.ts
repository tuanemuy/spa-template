import type { BrowserContainer } from "@repo/core/application/di/types";
import { type TodoView, toTodoView } from "@repo/core/application/todo/view";
import { type Collection, createCollection } from "@tanstack/db";

export type TodoCollection = Collection<TodoView, string>;

type SyncWriter = Readonly<{
  begin: (options?: { immediate?: boolean }) => void;
  write: (message: { type: "insert" | "update"; value: TodoView }) => void;
  commit: () => unknown;
}>;

/**
 * The todo read model: a TanStack DB collection hydrated from IndexedDB.
 *
 * The UI subscribes to this collection's live queries and never reads
 * IndexedDB directly. Writes flow the other way round — a usecase commits
 * to IndexedDB inside its unit of work, then `confirm` publishes the
 * committed rows into the collection's synced layer, which is what
 * releases the optimistic state the action applied on `onMutate`.
 */
export type TodoStore = Readonly<{
  collection: TodoCollection;
  confirm: (todos: readonly TodoView[]) => void;
}>;

export type TodoStoreDeps = Pick<BrowserContainer, "todoRepository">;

export function createTodoStore(deps: TodoStoreDeps): TodoStore {
  let writer: SyncWriter | null = null;

  const collection = createCollection<TodoView, string>({
    id: "todos",
    getKey: (todo) => todo.id,
    startSync: true,
    sync: {
      sync: ({ begin, write, commit, markReady, markError }) => {
        writer = { begin, write, commit };
        // `update` on an absent key is an upsert. Hydration uses it too so
        // a row confirmed while `findAll` was still in flight is merged
        // rather than rejected as a duplicate insert.
        deps.todoRepository.findAll().then(
          (todos) => {
            begin();
            for (const todo of todos) {
              write({ type: "update", value: toTodoView(todo) });
            }
            commit();
            markReady();
          },
          (error: unknown) => {
            markError(error);
          },
        );
        return () => {
          writer = null;
        };
      },
    },
  });

  return {
    collection,
    confirm: (todos) => {
      // No writer means sync is not running (nobody is subscribed); the
      // next subscriber re-hydrates from IndexedDB, which already holds
      // these rows.
      if (writer === null) return;
      // `immediate`: sync commits normally queue behind in-flight
      // persisting transactions, but this write *is* the persisted result
      // of one of them and must land before its mutationFn returns.
      writer.begin({ immediate: true });
      for (const todo of todos) {
        writer.write({ type: "update", value: todo });
      }
      writer.commit();
    },
  };
}
