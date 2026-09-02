import {
  type BrowserRuntime,
  createBrowserContainer,
} from "@repo/core/application/di/browser";
import type { BrowserContainer } from "@repo/core/application/di/types";
import { createTodoActions, type TodoActions } from "./todoActions";
import { createTodoStore, type TodoStore } from "./todoCollection";

export const DEFAULT_WORKSPACE_ID = "default";

export type AppRuntime = Readonly<{
  container: BrowserContainer;
  todos: TodoStore;
  actions: TodoActions;
  close: () => void;
}>;

export type BootstrapRuntimeOptions = Readonly<{
  workspaceId?: string;
  onVersionChange?: () => void;
}>;

/**
 * Startup, steps 2–5 of the sequence in `docs/architecture_spa.md`: open
 * the workspace database, wire the container, and create the read model
 * that hydrates from it. Nothing here touches the network.
 */
export async function bootstrapRuntime(
  options: BootstrapRuntimeOptions = {},
): Promise<AppRuntime> {
  requestPersistentStorage();

  const runtime: BrowserRuntime = await createBrowserContainer({
    workspaceId: options.workspaceId ?? DEFAULT_WORKSPACE_ID,
    ...(options.onVersionChange !== undefined
      ? { onVersionChange: options.onVersionChange }
      : {}),
  });

  const todos = createTodoStore(runtime.container);
  const actions = createTodoActions({ container: runtime.container, todos });

  return {
    container: runtime.container,
    todos,
    actions,
    close: runtime.close,
  };
}

// Best effort: without persistence the browser may evict the database
// under storage pressure. The outcome is advisory only — a denied request
// changes nothing about how the app behaves.
function requestPersistentStorage(): void {
  if (typeof navigator === "undefined") return;
  const storage = navigator.storage;
  if (storage === undefined || typeof storage.persist !== "function") return;
  storage.persist().catch(() => {});
}
