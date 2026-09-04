import { registerSW } from "virtual:pwa-register";
import { createHttpSyncGateway } from "@repo/core/adapters/http/syncGateway";
import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { SessionProvider } from "./auth/context";
import { readSessionHint } from "./auth/sessionHint";
import { AppUpdateProvider } from "./pwa/context";
import { createAppUpdateStore } from "./pwa/updateStore";
import { createRouter } from "./router";
import { RuntimeProvider } from "./store/context";
import { type AppRuntime, bootstrapRuntime } from "./store/runtime";
import "./styles/index.css";

async function main(): Promise<void> {
  // Registered before the database opens so the precache starts filling
  // while IndexedDB is still busy. A no-op in development.
  const update = createAppUpdateStore({
    register: registerSW,
    reloadPage: () => window.location.reload(),
    onError: (error) => console.warn("[sw] registration failed", error),
  });

  // The hint — not a validated session — decides whether there is a
  // workspace to open. With one, the app boots from IndexedDB and never
  // waits on the network; without one, the public routes render and the
  // login flow writes a hint before reloading.
  const session = readSessionHint();
  const runtime: AppRuntime | null =
    session === null
      ? null
      : await bootstrapRuntime({
          userId: session.userId,
          workspaceId: session.workspaceId,
          // Same origin: Vite proxies `/sync` in development, the sync
          // server serves `dist/` in production. The session cookie rides
          // along; the workspace goes in a header, and the server's echo
          // of the user is checked against the hint.
          gateway: createHttpSyncGateway({
            origin: window.location.origin,
            workspaceId: session.workspaceId,
            userId: session.userId,
          }),
          onVersionChange: () => {
            window.alert(
              "別のタブでデータベースが更新または削除されました。このタブを再読み込みしてください。",
            );
          },
        });

  if (runtime !== null) {
    // Leadership follows the visible tab; coming back online is a reason
    // to retry the outbox right away instead of waiting for the poll.
    document.addEventListener("visibilitychange", () => {
      runtime.sync.onVisibilityChange();
    });
    window.addEventListener("online", () => {
      runtime.sync.kick();
    });
  }

  const rootElement = document.getElementById("root");
  if (rootElement === null) {
    throw new Error("#root not found");
  }

  // The first render replaces the boot skeleton `index.html` ships.
  createRoot(rootElement).render(
    <StrictMode>
      <AppUpdateProvider store={update}>
        <SessionProvider value={session}>
          <RuntimeProvider value={runtime}>
            <RouterProvider router={createRouter({ session })} />
          </RuntimeProvider>
        </SessionProvider>
      </AppUpdateProvider>
    </StrictMode>,
  );
}

main().catch((cause: unknown) => {
  console.error("[main] failed to boot", cause);
});
