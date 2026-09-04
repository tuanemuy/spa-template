import { createRouter as createTanStackRouter } from "@tanstack/react-router";
import { RoutePendingFallback } from "./components/ui/RoutePendingFallback";
import type { RouterContext } from "./routerContext";
import { routeTree } from "./routeTree.gen";

export function createRouter(context: RouterContext) {
  return createTanStackRouter({
    routeTree,
    context,
    scrollRestoration: true,
    defaultPreload: "intent",
    defaultPendingComponent: RoutePendingFallback,
    // Skip the fallback for sub-200ms navigations so it doesn't flash...
    defaultPendingMs: 200,
    // ...and once shown, keep it up for at least 300ms to avoid a flicker.
    defaultPendingMinMs: 300,
  });
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof createRouter>;
  }
}
