import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createRouter } from "./router";
import { RuntimeProvider } from "./store/context";
import { bootstrapRuntime } from "./store/runtime";
import "./styles/index.css";

async function main(): Promise<void> {
  const runtime = await bootstrapRuntime({
    onVersionChange: () => {
      window.alert(
        "新しいバージョンが別のタブで開かれました。このタブを再読み込みしてください。",
      );
    },
  });

  const rootElement = document.getElementById("root");
  if (rootElement === null) {
    throw new Error("#root not found");
  }

  createRoot(rootElement).render(
    <StrictMode>
      <RuntimeProvider value={runtime}>
        <RouterProvider router={createRouter()} />
      </RuntimeProvider>
    </StrictMode>,
  );
}

main().catch((cause: unknown) => {
  console.error("[main] failed to boot", cause);
});
