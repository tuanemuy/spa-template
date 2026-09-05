# spa-template

A reference template for building a **local-first SPA** — IndexedDB as the browser-side source of truth, mutations applied locally and synced out of band — on a **DDD / Hexagonal architecture** foundation.

> The design decisions behind this shape are recorded in [`docs/architecture_spa.md`](docs/architecture_spa.md).

The goal is to give you a worked example of:

- a browser-side database (IndexedDB) that the UI reads through a reactive read model, never directly,
- mutations that run domain usecases in the browser inside one IndexedDB transaction (aggregate + outbox) and are applied optimistically first,
- a strict inward dependency flow (`domain → application → adapters → presentation`),
- side effects pushed to the boundary via port / adapter separation,
- structured, layer-tagged error serialization across the stack,
- a load path that paints before any network round trip, and a keyboard-first UI whose shortcuts and ⌘K palette share one command registry.

## Features

- **Local-first by construction** — The `TodoRepository` and `OutboxRepository` ports have an IndexedDB adapter; one unit of work is one `readwrite` transaction across both stores. The UI hydrates a TanStack DB collection from IndexedDB and subscribes to live queries: the list subscribes to row ids only, each row to its own id, so one field change re-renders one row.
- **Optimistic actions over usecases** — `createOptimisticAction` applies the change to the collection synchronously, then runs the usecase and publishes the committed row back into the collection. A failed write rolls the row back.
- **Hexagonal architecture + DDD** — Enforces a one-way dependency flow `domain → application → adapters → presentation`. Side effects are confined to the boundary via port / adapter separation.
- **Outbox pattern + state-based sync** — Domain events are persisted in the same transaction as aggregate writes; the leader tab pushes them to the sync server, which applies them with the same pure `applyTodoEvent` and broadcasts one snapshot per aggregate stamped with a monotonic `sync_seq`. Replicas write the snapshot and re-fold their pending events on top, so every client converges without a conflict layer of its own.
- **Auth and multi-user workspaces, without a network round trip on load** — Better Auth on the sync server (email + password, GitHub / Google, organizations as workspaces); the client reads a `localStorage` hint to pick the workspace database and paints from IndexedDB, and the session cookie is verified by the first sync request (`401` → sign in, `403` → pick another workspace, an answer for another user → sign in). Every sync request runs on an `Actor` resolved from session + membership and echoes that user back, the store is opened per workspace, and the local database per user and workspace.
- **Keyboard-first** — One `Command` registry backs both the shortcuts and the ⌘K palette. Components register only the commands their current state makes meaningful, so the palette is context-aware by construction and never a second list to maintain. While a text field has focus only `whileTyping` commands fire.
- **Fast to load** — `index.html` applies the stored theme and paints an app shell before any chunk arrives. Every route chunk is `modulepreload`ed, one variable font covers all weights, and a service worker precaches the shell so a second visit never waits on the network. Modern browsers only: no polyfills, no ES5.
- **Disciplined motion** — Only `transform` and `opacity` animate, on short tokens (`--speed-quick` appearing, `--speed-exit` disappearing), and `prefers-reduced-motion` zeroes them.
- **TypeScript / Biome / Vitest / fast-check** — Type checking with `tsgo`, lint and format via Biome, two-tier Vitest setup (unit / integration). The IndexedDB adapter is integration-tested in Node against `fake-indexeddb`.
- **Structured error serialization** — Each layer carries its own `kind`-tagged serialized form; presentation composes the union structurally.

## Directory layout

```
packages/
└─ core/              # @repo/core — framework-free, imported as @repo/core/*
   └─ src/
      ├─ domain/      # entities, value objects, port interfaces, domain events, applyEvent
      ├─ application/ # use cases, UoW, cross-cutting ports (clock / id / logger), DI containers
      ├─ adapters/    # indexeddb (browser), libsql (sync server), http (SyncGateway)
      └─ lib/         # structural primitives shared by every layer (e.g. CodedError)
apps/
├─ sync-server/       # @repo/sync-server — Hono sync server (push / pull / ws, Better Auth, serves dist/ in production)
└─ web/               # @repo/web — the Vite + TanStack Router CSR app
   ├─ index.html       # inline theme script + app-shell CSS: paints before any chunk arrives
   ├─ vite/            # build-only preload plugin (modulepreload for route chunks, font preload)
   └─ app/
      ├─ main.tsx      # boot: register the service worker, read the session hint, open IndexedDB, wire the container, render
      ├─ auth/         # Better Auth client, session hint, sign-out sequence
      ├─ routes/       # TanStack Router (file-based); _authed/ guards on the hint
      ├─ store/        # TanStack DB collection, optimistic actions, live-query hooks
      ├─ commands/     # one Command registry behind the shortcuts and the ⌘K palette
      ├─ components/
      ├─ sync/         # tab channel, leader lock, relay runner, status store
      ├─ pwa/          # service-worker update store, behind a port
      ├─ presentation/ # input validation, error display
      └─ styles/       # tokens.css (palette + motion), theme.css, fonts.css
docs/                 # implementation pattern examples + the local-first ADR
spec/                 # entry point for the /spec workflow
```

For the deeper rationale, see [`CLAUDE.md`](CLAUDE.md) and [`docs/architecture_spa.md`](docs/architecture_spa.md). For the code-level patterns:

- [`docs/frontend_implementation_example.md`](docs/frontend_implementation_example.md) — the browser runtime: read model, optimistic mutations, routes, commands, load path
- [`docs/backend_implementation_example.md`](docs/backend_implementation_example.md) — domain, usecases, unit of work, outbox, adapters
- [`docs/runtime_node.md`](docs/runtime_node.md) — running and operating the sync server
- [`docs/test.md`](docs/test.md) — the two test layers, fakes, harnesses, and what each area pins

## Runtimes

- **Browser** — `apps/web` boots a `BrowserContainer` (`packages/core/src/application/di/browser.ts`) over the workspace's IndexedDB database and hydrates a TanStack DB collection from it. Every mutation runs a usecase inside one IndexedDB transaction and is applied optimistically first.
- **Sync server** — `apps/sync-server` boots a `SyncServerContainer` over libSQL, hosts Better Auth at `/api/auth/*`, applies pushed events one at a time (`sync_seq` assigned in the same transaction), serves snapshots on `/sync/pull`, streams commits on `/sync/ws`, and serves the built SPA. Every `/sync` endpoint requires `X-Sync-Protocol`, `X-Sync-Workspace` and a session whose user is a member of that workspace, and names that user in `X-Sync-User` on the way back.

## Requirements

- Node.js (the `flake.nix` / `.envrc` direnv environment is recommended)
- pnpm

## Quick Start

```bash
pnpm install
pnpm dev                   # web on http://localhost:3000 + sync server on :3001 (/sync is proxied)
```

The sync server keeps its libSQL file at `apps/sync-server/data/sync.db` (`DATABASE_URL` to change it) and applies migrations on boot.

For a production build:

```bash
pnpm build                                   # apps/web/dist
STATIC_ROOT=../web/dist pnpm start             # one process: API + static files
```

## Development commands

```bash
pnpm dev                         # web + sync server (pnpm dev:web / pnpm dev:sync)
pnpm build                       # vite build
pnpm preview                     # serve the production build locally (no sync)
pnpm start                       # sync server (STATIC_ROOT=../web/dist to serve the build)

pnpm typecheck                   # tsgo (@typescript/native-preview)
pnpm lint                        # Biome lint
pnpm lint:fix                    # Biome check --write
pnpm format                      # Biome format --write
pnpm format:check

pnpm test                        # unit + integration
pnpm test:unit                   # Vitest (unit)
pnpm test:integration            # IndexedDB (fake-indexeddb) + libSQL adapters + sync server + browser round trip
```

Recommended routine after changes:

```bash
pnpm typecheck && pnpm lint:fix && pnpm format
```

## Database migrations

The libSQL schema (`packages/core/src/adapters/libsql/schema.ts`) is the artefact; generate SQL from it and commit what you generate.

```bash
pnpm db:generate                       # drizzle-kit → packages/core/src/adapters/libsql/migrations
pnpm db:migrate                        # apply to the sync server's database (also done on boot)
```

## License

Undecided (private).
