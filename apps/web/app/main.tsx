import { registerSW } from "virtual:pwa-register";
import { createHttpSyncGateway } from "@repo/core/adapters/http/syncGateway";
import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { AppUpdateProvider } from "./pwa/context";
import { createAppUpdateStore } from "./pwa/updateStore";
import { createRouter } from "./router";
import { RuntimeProvider } from "./store/context";
import { bootstrapRuntime } from "./store/runtime";
import "./styles/index.css";

async function main(): Promise<void> {
  // Registered before the database opens so the precache starts filling
  // while IndexedDB is still busy. A no-op in development.
  const update = createAppUpdateStore({
    register: registerSW,
    reloadPage: () => window.location.reload(),
    onError: (error) => console.warn("[sw] registration failed", error),
  });

  const runtime = await bootstrapRuntime({
    // Same origin: Vite proxies `/sync` in development, the sync server
    // serves `dist/` in production.
    gateway: createHttpSyncGateway({ origin: window.location.origin }),
    onVersionChange: () => {
      window.alert(
        "別のタブでデータベースが更新または削除されました。このタブを再読み込みしてください。",
      );
    },
  });

  // Leadership follows the visible tab; coming back online is a reason
  // to retry the outbox right away instead of waiting for the poll.
  document.addEventListener("visibilitychange", () => {
    runtime.sync.onVisibilityChange();
  });
  window.addEventListener("online", () => {
    runtime.sync.kick();
  });

  const rootElement = document.getElementById("root");
  if (rootElement === null) {
    throw new Error("#root not found");
  }

  // The first render replaces the boot skeleton `index.html` ships.
  createRoot(rootElement).render(
    <StrictMode>
      <AppUpdateProvider store={update}>
        <RuntimeProvider value={runtime}>
          <RouterProvider router={createRouter()} />
        </RuntimeProvider>
      </AppUpdateProvider>
    </StrictMode>,
  );
}

main().catch((cause: unknown) => {
  console.error("[main] failed to boot", cause);
});
