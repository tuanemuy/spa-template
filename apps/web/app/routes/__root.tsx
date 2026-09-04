import { createRootRoute, Outlet } from "@tanstack/react-router";
import { lazy, Suspense } from "react";
import { AppFrame } from "@/components/app/AppFrame";
import { sanitizeRouteError } from "@/presentation/errorDisplay";

// Devtools stay out of the production bundle: the dynamic import is only
// reachable when `import.meta.env.DEV` is true, so the chunk is dropped.
const RouterDevtools = import.meta.env.DEV
  ? lazy(() =>
      import("@tanstack/react-router-devtools").then((module) => ({
        default: module.TanStackRouterDevtools,
      })),
    )
  : null;

export const Route = createRootRoute({
  component: RootComponent,
  errorComponent: ({ error }) => (
    <div role="alert">
      <h1>エラーが発生しました</h1>
      <pre>{sanitizeRouteError(error)}</pre>
    </div>
  ),
  notFoundComponent: () => (
    <div>
      <h1>404 Not Found</h1>
    </div>
  ),
});

function RootComponent() {
  return (
    <AppFrame>
      <Outlet />
      {RouterDevtools !== null ? (
        <Suspense fallback={null}>
          <RouterDevtools />
        </Suspense>
      ) : null}
    </AppFrame>
  );
}
