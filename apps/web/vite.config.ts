import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import viteReact from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The sync server (`apps/sync-server`) listens on 3001 in development;
// proxying `/sync` keeps the SPA and its API on one origin, as they are
// in production where the server also serves `dist/`.
const SYNC_SERVER_URL = process.env.SYNC_SERVER_URL ?? "http://localhost:3001";

export default defineConfig({
  resolve: {
    tsconfigPaths: true,
  },
  plugins: [
    // Must run before the React plugin so route files are transformed
    // (code-split, route tree generated) before JSX compilation.
    tanstackRouter({
      target: "react",
      autoCodeSplitting: true,
      routesDirectory: "app/routes",
      generatedRouteTree: "app/routeTree.gen.ts",
    }),
    viteReact(),
    tailwindcss(),
  ],
  server: {
    port: 3000,
    host: true,
    watch: {
      ignored: ["**/.direnv/**"],
    },
    proxy: {
      "/sync": {
        target: SYNC_SERVER_URL,
        ws: true,
      },
    },
  },
});
