import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import viteReact from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { VitePWA } from "vite-plugin-pwa";
import { preloadPlugin } from "./vite/preload.ts";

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
    preloadPlugin(),
    VitePWA({
      // The app registers the worker itself (`app/main.tsx`) so the
      // update prompt and the `426` handling share one store.
      injectRegister: false,
      registerType: "prompt",
      manifest: {
        name: "spa-template",
        short_name: "spa-template",
        lang: "ja",
        start_url: "/",
        display: "standalone",
        background_color: "#fcfcfc",
        theme_color: "#fcfcfc",
        icons: [
          { src: "/icon.svg", sizes: "any", type: "image/svg+xml" },
          {
            src: "/icon.svg",
            sizes: "any",
            type: "image/svg+xml",
            purpose: "maskable",
          },
        ],
      },
      workbox: {
        // Everything the shell needs is precached at install; there is no
        // runtime caching, so `/sync` and `/api` never meet the worker's
        // cache. Both are also kept out of the navigation fallback: an
        // OAuth provider navigates back to `/api/auth/callback/*`, and a
        // precached shell there would swallow the round trip.
        globPatterns: ["**/*.{js,css,html,svg,woff2,webmanifest}"],
        navigateFallback: "/index.html",
        navigateFallbackDenylist: [/^\/sync(\/|$)/, /^\/api(\/|$)/],
        cleanupOutdatedCaches: true,
      },
    }),
  ],
  build: {
    // Modern browsers only: no ES5 transpilation, no polyfills. Browsers
    // without `modulepreload` (Safari < 17.2) simply skip the hints.
    target: "baseline-widely-available",
    modulePreload: { polyfill: false },
  },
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
      // Better Auth (`/api/auth/*`) and `/api/auth-config` live on the
      // sync server too; same origin keeps the session cookie first-party.
      "/api": {
        target: SYNC_SERVER_URL,
      },
    },
  },
});
