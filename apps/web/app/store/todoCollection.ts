import type { BrowserContainer } from "@repo/core/application/di/types";
import { type TodoView, toTodoView } from "@repo/core/application/todo/view";
import { TodoState } from "@repo/core/domain/todo/applyEvent";
import { TodoId } from "@repo/core/domain/todo/valueObject";
import { type Collection, createCollection } from "@tanstack/db";

export type TodoCollection = Collection<TodoView, string>;

type SyncWriter = Readonly<{
  begin: (options?: { immediate?: boolean }) => void;
  write: (
    message:
      | { type: "insert" | "update"; value: TodoView }
      | { type: "delete"; key: string },
  ) => void;
  commit: () => unknown;
}>;

/**
 * The todo read model: a TanStack DB collection hydrated from IndexedDB.
 *
 * The UI subscribes to this collection's live queries and never reads
 * IndexedDB directly. Writes flow the other way round — a usecase commits
 * to IndexedDB inside its unit of work, then `confirm` / `confirmDeleted`
 * publish the committed result into the collection's synced layer, which
 * is what releases the optimistic state the action applied on `onMutate`.
 * `refresh` is the cross-tab path: another tab reported these aggregates
 * as changed, so re-read them from IndexedDB and reconcile.
 */
export type TodoStore = Readonly<{
  collection: TodoCollection;
  confirm: (todos: readonly TodoView[]) => void;
  confirmDeleted: (ids: readonly string[]) => void;
  refresh: (ids: readonly string[]) => Promise<void>;
  /** Re-hydrates everything; what a bootstrap (full snapshot) is followed by. */
  reload: () => Promise<void>;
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

  // No writer means sync is not running (nobody is subscribed); the next
  // subscriber re-hydrates from IndexedDB, which already holds the result.
  //
  // `immediate`: sync commits normally queue behind in-flight persisting
  // transactions, but these writes *are* the persisted result of one of
  // them and must land before its mutationFn returns.
  const publish = (
    writes: readonly Parameters<SyncWriter["write"]>[0][],
    immediate: boolean,
  ): void => {
    if (writer === null || writes.length === 0) return;
    writer.begin(immediate ? { immediate: true } : undefined);
    for (const message of writes) writer.write(message);
    writer.commit();
  };

  return {
    collection,
    confirm: (todos) =>
      publish(
        todos.map((todo) => ({ type: "update", value: todo })),
        true,
      ),
    confirmDeleted: (ids) =>
      publish(
        ids.map((id) => ({ type: "delete", key: id })),
        true,
      ),
    refresh: async (ids) => {
      if (ids.length === 0) return;
      const states = await deps.todoRepository.findStates(
        ids.map((id) => TodoId.create(id)),
      );
      const live = new Map<string, TodoView>();
      for (const state of states) {
        if (TodoState.isLive(state)) live.set(state.id, toTodoView(state));
      }
      // Deleting an absent key is a no-op in the synced layer, so a
      // tombstone and a row that never reached this tab are handled alike.
      publish(
        ids.map((id) => {
          const view = live.get(id);
          return view !== undefined
            ? { type: "update", value: view }
            : { type: "delete", key: id };
        }),
        false,
      );
    },
    reload: async () => {
      const todos = await deps.todoRepository.findAll();
      const next = new Set<string>(todos.map((todo) => todo.id));
      const writes: Parameters<SyncWriter["write"]>[0][] = [];
      for (const key of collection.keys()) {
        if (!next.has(key)) writes.push({ type: "delete", key });
      }
      for (const todo of todos) {
        writes.push({ type: "update", value: toTodoView(todo) });
      }
      publish(writes, false);
    },
  };
}
