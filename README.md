# spa-template

A reference template for building a **local-first SPA** — IndexedDB as the browser-side source of truth, mutations applied locally and synced out of band — on a **DDD / Hexagonal architecture** foundation.

> The migration from the previous TanStack Start (RSC + server functions) template is in progress; see [`docs/architecture_spa.md`](docs/architecture_spa.md) for the decision record and phase plan. Phases 1–2 are done: the app is a Vite + TanStack Router CSR whose reads and writes go to IndexedDB. The sync server arrives in Phase 4, and the docs that still describe the RSC design (`docs/frontend_implementation_example.md`, `docs/runtime_node.md`, `docs/test.md`) are rewritten in Phase 7.

The goal is to give you a worked example of:

- a browser-side database (IndexedDB) that the UI reads through a reactive read model, never directly,
- mutations that run domain usecases in the browser inside one IndexedDB transaction (aggregate + outbox) and are applied optimistically first,
- a strict inward dependency flow (`domain → application → adapters → presentation`),
- side effects pushed to the boundary via port / adapter separation,
- structured, layer-tagged error serialization across the stack.

## Features

- **Local-first by construction** — The `TodoRepository` and `OutboxRepository` ports have an IndexedDB adapter; one unit of work is one `readwrite` transaction across both stores. The UI hydrates a TanStack DB collection from IndexedDB and subscribes to live queries: the list subscribes to row ids only, each row to its own id, so one field change re-renders one row.
- **Optimistic actions over usecases** — `createOptimisticAction` applies the change to the collection synchronously, then runs the usecase and publishes the committed row back into the collection. A failed write rolls the row back.
- **Hexagonal architecture + DDD** — Enforces a one-way dependency flow `domain → application → adapters → presentation`. Side effects are confined to the boundary via port / adapter separation.
- **Outbox pattern** — Domain events are persisted in the same transaction as aggregate writes. Deletion is a tombstone, and `applyTodoEvent` is the pure function that will let the sync server and every client converge on the same state.
- **TypeScript / Biome / Vitest / fast-check** — Type checking with `tsgo`, lint and format via Biome, two-tier Vitest setup (unit / integration). The IndexedDB adapter is integration-tested in Node against `fake-indexeddb`.
- **Structured error serialization** — Each layer carries its own `kind`-tagged serialized form; presentation composes the union structurally.

## Directory layout

```
packages/
└─ core/              # @repo/core — framework-free, imported as @repo/core/*
   └─ src/
      ├─ domain/      # entities, value objects, port interfaces, domain events, applyEvent
      ├─ application/ # use cases, UoW, cross-cutting ports (clock / id / logger), DI containers
      ├─ adapters/    # indexeddb (browser), libsql + node (sync server, Phase 4)
      └─ lib/         # structural primitives shared by every layer (e.g. CodedError)
apps/
└─ web/               # @repo/web — the Vite + TanStack Router CSR app
   └─ app/
      ├─ main.tsx      # boot: open IndexedDB, wire the container, render
      ├─ routes/       # TanStack Router (file-based)
      ├─ store/        # TanStack DB collection, optimistic actions, live-query hooks
      ├─ components/
      ├─ presentation/ # input validation, error display
      └─ styles/
docs/                 # implementation pattern examples + the local-first ADR
spec/                 # entry point for the /spec workflow
```

For the deeper rationale, see [`CLAUDE.md`](CLAUDE.md), [`docs/architecture_spa.md`](docs/architecture_spa.md), and [`docs/backend_implementation_example.md`](docs/backend_implementation_example.md).

## Runtimes

- **Browser** — `apps/web` boots a `BrowserContainer` (`packages/core/src/application/di/browser.ts`) over the workspace's IndexedDB database and hydrates a TanStack DB collection from it. Every mutation runs a usecase inside one IndexedDB transaction and is applied optimistically first.
- **libSQL** — `packages/core/src/adapters/libsql/` is kept for the Phase 4 sync server and is exercised by integration tests until then.

## Requirements

- Node.js (the `flake.nix` / `.envrc` direnv environment is recommended)
- pnpm

## Quick Start

```bash
pnpm install
pnpm dev                   # vite dev server on http://localhost:3000
```

For a production build:

```bash
pnpm build
pnpm preview
```

## Development commands

```bash
pnpm dev                         # vite dev
pnpm build                       # vite build
pnpm preview                     # serve the production build locally

pnpm typecheck                   # tsgo (@typescript/native-preview)
pnpm lint                        # Biome lint
pnpm lint:fix                    # Biome check --write
pnpm format                      # Biome format --write
pnpm format:check

pnpm test                        # unit + integration
pnpm test:unit                   # Vitest (unit)
pnpm test:integration            # IndexedDB (fake-indexeddb) + libSQL adapters
```

Recommended routine after changes:

```bash
pnpm typecheck && pnpm lint:fix && pnpm format
```

## Database migrations

The libSQL schema (`packages/core/src/adapters/libsql/schema.ts`) is the artefact; generate SQL from it and commit what you generate.

```bash
pnpm db:generate                       # drizzle-kit → packages/core/src/adapters/libsql/migrations
```

Applying migrations is the sync server's job (Phase 4).

## License

Undecided (private).
