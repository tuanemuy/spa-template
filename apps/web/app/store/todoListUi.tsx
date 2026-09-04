import {
  createContext,
  type ReactNode,
  useContext,
  useState,
  useSyncExternalStore,
} from "react";

/**
 * Something the palette (or any component that does not own the row)
 * asks the owner to do. `edit` is consumed by the row, which owns its
 * inline editor; `delete` by the list, which owns list membership.
 */
export type TodoIntent = Readonly<{ kind: "edit" | "delete"; id: string }>;

export type TodoListUiState = Readonly<{
  /** The keyboard-focused row; single-letter shortcuts act on it. */
  selectedId: string | null;
  intent: TodoIntent | null;
}>;

export type TodoListUi = Readonly<{
  get: () => TodoListUiState;
  subscribe: (listener: () => void) => () => void;
  select: (id: string | null) => void;
  /** Selects the row and records the intent for its owner to consume. */
  request: (intent: TodoIntent) => void;
  /** Clears `intent` if it is still the one given. */
  settle: (intent: TodoIntent) => void;
}>;

const INITIAL: TodoListUiState = { selectedId: null, intent: null };

/**
 * Per-window UI state of the todo list. It is an external store rather
 * than React state so that rows can subscribe to *their own* selected
 * flag: moving the selection re-renders the two rows whose flag changed,
 * not the list.
 */
export function createTodoListUi(): TodoListUi {
  let state = INITIAL;
  const listeners = new Set<() => void>();

  const set = (next: TodoListUiState): void => {
    if (next.selectedId === state.selectedId && next.intent === state.intent) {
      return;
    }
    state = next;
    for (const listener of listeners) listener();
  };

  return {
    get: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    select: (id) => set({ selectedId: id, intent: null }),
    request: (intent) => set({ selectedId: intent.id, intent }),
    settle: (intent) => {
      if (state.intent === intent) set({ ...state, intent: null });
    },
  };
}

const TodoListUiContext = createContext<TodoListUi | null>(null);

export function TodoListUiProvider({
  ui: provided,
  children,
}: {
  ui?: TodoListUi;
  children: ReactNode;
}) {
  const [ui] = useState(() => provided ?? createTodoListUi());
  return (
    <TodoListUiContext.Provider value={ui}>
      {children}
    </TodoListUiContext.Provider>
  );
}

export function useTodoListUi(): TodoListUi {
  const ui = useContext(TodoListUiContext);
  if (ui === null) {
    throw new Error("useTodoListUi() called outside <TodoListUiProvider>");
  }
  return ui;
}

function useTodoListUiSelector<T>(
  ui: TodoListUi,
  selector: (state: TodoListUiState) => T,
): T {
  return useSyncExternalStore(
    ui.subscribe,
    () => selector(ui.get()),
    () => selector(ui.get()),
  );
}

export function useSelectedTodoId(ui: TodoListUi): string | null {
  return useTodoListUiSelector(ui, (state) => state.selectedId);
}

export function useIsTodoSelected(ui: TodoListUi, id: string): boolean {
  return useTodoListUiSelector(ui, (state) => state.selectedId === id);
}

/** The pending intent of `kind`, for the owner that consumes it. */
export function useTodoIntent(
  ui: TodoListUi,
  kind: TodoIntent["kind"],
  id?: string,
): TodoIntent | null {
  return useTodoListUiSelector(ui, ({ intent }) =>
    intent !== null &&
    intent.kind === kind &&
    (id === undefined || intent.id === id)
      ? intent
      : null,
  );
}
