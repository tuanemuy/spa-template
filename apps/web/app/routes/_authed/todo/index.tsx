import { createFileRoute } from "@tanstack/react-router";
import { TodoBoard } from "@/components/todo/TodoBoard";
import { sanitizeRouteError } from "@/presentation/errorDisplay";

export const Route = createFileRoute("/_authed/todo/")({
  // No loader: the list reads the todo collection's live query, which
  // hydrates from IndexedDB once per session and stays subscribed. The
  // route settles instantly; only the list region waits for `isReady`.
  component: TodoBoard,
  errorComponent: ({ error }) => (
    <div role="alert">
      <h1>エラーが発生しました</h1>
      <pre>{sanitizeRouteError(error)}</pre>
    </div>
  ),
});
