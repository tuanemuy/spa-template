# CLAUDE.md

Guidance for Claude Code working in this repository.

## Principles

- Prioritize type safety; lean on TypeScript's type system fully.
- Prefer stateless, pure functional code in domain / application layers. Adapter classes are fine when they encapsulate a single external resource and keep mutable state internal.
- Make illegal states unrepresentable at the type level before falling back to runtime checks.
- Default to no comments. Add one only when the WHY is non-obvious — a hidden constraint, an invariant, a workaround. Library-level JSDoc on exported APIs is welcome.
- Validate at the boundaries (transport in, value-object construction); trust the static type in between.
- Keep cross-cutting concerns (clock, id generation, logging) behind ports so domain and application code stays deterministic and testable.

## Workspace layout

pnpm monorepo. One lockfile at the root; packages resolve each other via package `exports` pointing straight at `.ts` sources (no build step for internal packages). `@repo/core` exposes a single flat rule — `"./*": "./src/*.ts"` — so every subpath maps 1:1 to a file and there is no barrel to import from.

- `packages/core` (`@repo/core`) — domain / application / adapters + shared `lib/` primitives. Framework-free; imported everywhere as `@repo/core/*`.
- `apps/web` (`@repo/web`) — the Vite + TanStack Router CSR app: routes, components, the presentation layer, the TanStack DB store and the tab / relay coordination.
- `apps/sync-server` (`@repo/sync-server`) — the Hono sync server: `/sync/push` / `/sync/pull` / `/sync/ws`, static serving of the built SPA, migrations on boot.
- Root — shared tooling only: Biome, vitest orchestration configs, delegating scripts. `@types/*` are publicly hoisted (see `pnpm-workspace.yaml`) so `.d.ts` files inside the pnpm store can resolve `react` / `vitest` types.

A future app (MCP server, CLI, …) is a new `apps/*` package that declares `"@repo/core": "workspace:*"` and owns its DI wiring or reuses one from `packages/core/src/application/di/`. No tsconfig `paths` mirror is needed.

## Development Commands

Run from the repo root — root scripts delegate to `@repo/web` / `@repo/core` where relevant:

- `pnpm dev` (web + sync server in parallel; `pnpm dev:web` / `pnpm dev:sync` individually) / `pnpm build` (Vite, CSR) / `pnpm preview` / `pnpm start` (sync server; set `STATIC_ROOT=../web/dist` to serve the build)
- `pnpm lint` / `pnpm lint:fix` / `pnpm format` / `pnpm format:check` (Biome, whole repo)
- `pnpm typecheck` (root `tsgo` for the vitest configs + `pnpm -r typecheck` across packages)
- `pnpm test` / `pnpm test:unit` / `pnpm test:integration` (vitest runs at the root, spanning `apps/web`, `apps/sync-server` and `packages/core`; the IndexedDB adapter and the usecases over it run in Node against `fake-indexeddb`, the libSQL sync store against per-test temp files)
- `pnpm db:generate` (drizzle-kit, libSQL schema → `packages/core/src/adapters/libsql/migrations`) / `pnpm db:migrate` (apply them to the sync server's database; the server also does this on boot)
- Web-only scripts not delegated at the root: `pnpm --filter @repo/web <script>` (or run inside `apps/web`)

After changes: `pnpm typecheck && pnpm lint:fix && pnpm format`.

## Architecture

Hexagonal architecture with DDD. Dependencies point inward: presentation → application → domain, with adapters implementing ports defined inward of them.

### Layers

- **Domain** (`packages/core/src/domain/`) — Pure business logic: entities, value objects, domain services, port interfaces, domain events, and the event-application function that decides conflict semantics (`todo/applyEvent.ts`). Every state transition — including deletion, which yields the `TodoTombstone` — is a function on the entity that takes value objects and returns the successor state with its event drafts; a transition to the state the entity already has returns no drafts. No I/O, no framework, no ambient time / id generation. Throws `BusinessRuleError` for invariant violations.
- **Application** (`packages/core/src/application/`) — Use cases that orchestrate the domain, plus the sync pipeline (`sync/`) both runtimes share. Defines ports for cross-cutting concerns (clock, id generation, logging), the unit-of-work abstractions, and application-level errors. DTO projection for the presentation layer lives here.
- **Adapters** (`packages/core/src/adapters/`) — Concrete implementations of ports per provider: `indexeddb/` (the browser's store, including both units of work), `libsql/` (the sync server's `SyncStore`), `http/` (the client's `SyncGateway`). Translate driver-specific errors into the shared error contracts.
- **Presentation** (`apps/web/app/`) — Everything the UI needs and nothing inward of it depends on: `presentation/` (transport-boundary input validation, the assembled `SerializedError` union, error display), `store/` (the TanStack DB read model, the optimistic actions, per-window UI state), `sync/` (tab channel, leader lock, relay runner, status store), `auth/` (the Better Auth client, the session hint in `localStorage`, the sign-out sequence). The read model is presentation because it exists solely to be subscribed to; domain and application never reference it. Presentation may *read* the domain — types, constants and predicates such as `TodoStatus`, `TodoTitle.maxLength`, `TodoState.isLive` — but never runs a transition (`Todo.rename`, `Todo.setStatus`, …): those happen inside a usecase, which is the only path to the unit of work.

### Not a layer

- `packages/core/src/lib/` — Shared structural primitives (e.g. the `CodedError` base, structural pieces of the serialized-error contract) that every layer may extend. Living outside the layered tree is what lets all four layers depend on it without violating the inward-only direction.

### Frontend

Vite + TanStack Router (file-based routes, `autoCodeSplitting`, `defaultPreload: "intent"`), React 19, Tailwind v4. CSR only — no SSR, no RSC, no server functions; the sync server serves the built SPA as static files. Components live under `apps/web/app/components/`, routes under `apps/web/app/routes/`. `apps/web/app/components/todo/` is the worked reference for everything below; `docs/frontend_implementation_example.md` has the copy-and-adapt patterns.

**Read path.** The UI reads live queries over the TanStack DB collection and nothing else — never IndexedDB directly, never a usecase awaited during render. The collection (`store/todoCollection.ts`) hydrates from IndexedDB once per session and stays subscribed, so a route needs no loader: `/todo` settles instantly and only the list region waits for `isReady`. Subscribe at the narrowest granularity that works: the list takes row *ids* (`useTodoIds`), each row takes its own record (`useTodo`). One field change then re-renders one row and leaves the list untouched. A query that projects every row's fields (`useTodoSummaries`) re-emits on any change, so mount its consumer only while it is needed — the palette does exactly that.

**Write path.** Mutations go through the optimistic actions in `store/todoActions.ts`. `onMutate` updates the collection synchronously, so the UI re-renders before any I/O; `mutationFn` runs the usecase — one IndexedDB transaction over the aggregate and the outbox — and publishes the committed row back through the store, which is what releases the optimistic overlay without a flicker. A throw rolls the overlay back and the caller renders the error. Nothing is disabled while a write is in flight: the write is local and there is nothing to wait for. Ids are minted client-side (`idGenerator`) before the action runs, so the caller can address the new row immediately.

Ownership follows the kind of change. **In-item mutations** (toggle, inline rename) leave list membership alone and the row survives them, so the row owns the action call and its own error UI. **List-membership changes** move to the owner of the list — delete in particular must run there, because the optimistic removal unmounts the row before the write settles and a row-owned delete would discard its own error UI. Add is dispatched from the form, which lives outside the list.

**Cross-tab.** IndexedDB is shared storage only; tabs learn that it changed over `BroadcastChannel` (`sync/ports.ts` defines the message union and validates every receipt). A tab that commits posts `changed { aggregateIds }` and the others re-read those rows into their collection. Only the leader tab (Web Locks) runs the relay and the server downlink. Nothing under `apps/web/app/sync/` touches the DOM — visibility, channel and lock are all ports — so the whole coordination runs under Node with fakes.

**Auth and workspaces.** The session is a Better Auth HttpOnly cookie; the client never validates it before painting. What it reads at boot is the *session hint* (`auth/sessionHint.ts`, `localStorage`): user id and name, workspace id and name. A hint means "open `spa-template:<userId>:<workspaceId>` and render"; the first sync request is where the server's word arrives — `401` (→ `/login`), `403` (→ `/workspaces`), or an answer that names another user in `X-Sync-User` (the cookie is someone else's; treated as `401`) — and the local data stays either way. `routes/_authed.tsx` guards on the hint synchronously through the router context; `/login`, `/workspaces` and `/invite/$id` are the pages allowed to talk to the server before a workspace database exists, and each ends by writing the hint and reloading, so there is one boot path. A workspace is a Better Auth organization; membership is what authorises sync. Sign-out (`auth/logout.ts`) runs local first — every workspace database of the user on this browser is deleted, and only once all of their outboxes have drained — then clears the hint, then ends the server session best-effort.

**Keyboard-first.** One `Command` registry (`apps/web/app/commands/`) backs both the shortcuts and the ⌘K palette. Components register only the commands their current state makes meaningful (a selected row registers rename / toggle / delete), so the registry *is* "what you can do right now" and the palette is context-aware by construction rather than by a second list to maintain. Chord matching is pure (`commands/chord.ts`); while a text field has focus only `whileTyping` commands fire. A component that does not own a row asks the owner through an intent (`store/todoListUi.tsx`) instead of reaching into it.

**Loading and motion.** Three distinct fallbacks, by scope: the inline app shell in `index.html` covers the gap before React's first render (and applies the stored theme before any stylesheet arrives), `TodoListSkeleton` covers the one-time hydration from IndexedDB, and the router's `defaultPendingComponent` covers a navigation whose route genuinely blocks. Animate `transform` and `opacity` only, with the tokens in `styles/tokens.css` — `--speed-quick` appearing, `--speed-exit` disappearing — and let `prefers-reduced-motion` zero them.

## Key concepts

Each of these is enforced in code and documented in library-level JSDoc at the relevant module — read there for the details.

- **Unit of Work** — every transactional usecase runs inside `UnitOfWorkProvider.run(fn)`; the context exposes the repositories the callback may touch and the only path to enqueue domain events. In the browser one UoW is one IndexedDB `readwrite` transaction spanning `todos` and `outbox`: never `await` a non-IDB promise inside `run(fn)` (the transaction would close under you), and a throw aborts it so neither store keeps a write. The replica-side counterpart (`ReplicaUnitOfWorkProvider`) spans `todos` + `outbox` + `meta` and has no OCC — it applies what the server already decided.
- **Outbox / domain events** — events collected during a UoW are persisted transactionally and dispatched out-of-band by a relay worker. Delivery is at-least-once; consumers must be idempotent. Rows are ordered by insertion and scheduled per aggregate: one aggregate's events are claimed together and never split across batches, a backing-off head row holds back the rows behind it, and quarantine cascades to the whole aggregate. `unreachable` (the other side never got the request) releases the claim without counting a failure. The relay worker claims rows under a lease so multiple workers cannot dispatch the same row, and a crashed worker's claim is reclaimable once the lease lapses.
- **Sync** — conflict semantics belong to the domain: `applyTodoEvent` is the single pure function the server and every replica apply, so the sync layer only orders and delivers. Sync is state-based — the unit is one snapshot per aggregate stamped with the server's monotonic `sync_seq` — and the sync server is a single writer that assigns `sync_seq` inside the same transaction that writes the row. A replica takes a change by writing the snapshot and re-folding its own pending outbox events on top, all in one transaction; that is what makes the echo of its own push harmless.
- **Actor and workspace** — every `/sync/*` request names its workspace (`X-Sync-Workspace`, query `workspace` on the socket) and carries the session cookie; the server resolves both into an `Actor { userId, workspaceId }` (`application/sync/actor.ts`) through the `MembershipReader` port before any handler runs, answering `401` without a session and `403` without membership. Every answer echoes the resolved user (`X-Sync-User`; `userId` on the socket's `ready` frame) so a replica can tell that the cookie is not its user's, and an open socket re-runs the same check on a timer so a revoked membership or an expired session ends the stream. `SyncStore` is opened per workspace (`apply(workspaceId, fn)`): an aggregate of another workspace reads as unknown and cannot be written, so `applyPushedEvent` needs no separate ownership check. `sync_seq` stays one server-wide counter; workspaces partition rows, not the sequence. Better Auth owns the auth tables (declared in `adapters/libsql/authSchema.ts` so one migration run covers them); core only reads `member`.
- **Retry strategy** — driver-level transient errors are retried inside the adapter; application code never sees them. There is intentionally no application-level OCC retry decorator.
- **Input validation** — validated at exactly two points: the transport boundary (shape / DoS) and value-object construction (business invariants). Usecases build the value objects at their boundary, before any transaction opens, and entity transitions take them as arguments; only `reconstruct` and the event decoders take primitives, because a stored row is what has not been through a value object yet. In the browser the transport boundary is form input (`presentation/validator.ts` with the zod schema beside the component, whose bounds come from the value object — `TodoTitle.maxLength`) and the route's `validateSearch`. On the sync server it is the wire schemas in `application/sync/wire.ts`, layered in three: an envelope violation is `400` for the whole request, a malformed event is `rejected(validation)` for that event alone, and a `BusinessRuleError` from the domain is `rejected(business)`.

## Error handling

- Errors are class hierarchies that each carry their own `kind`-tagged serialized form (`toSerialized()`). The presentation layer serializes structurally — no `instanceof` enumeration of concrete classes.
- HTTP status mapping is presentation-only, driven by the serialized `kind`. Errors themselves do not carry transport concerns.
- Avoid broad `try / catch` in ordinary application logic. Use it only at explicit boundaries: the sync server's request boundary, per-row tolerance in workers, transport translation in the `SyncGateway` adapter, and the UI's dispatch site.

### Cross-layer catch policy

- **adapter → application**: adapters catch driver-specific errors and translate them into the shared error contracts. Application code never sees provider-native errors.
- **domain → application**: domain errors flow through usecases unchanged. Do not re-translate at the usecase boundary — invariant violations and transport-shape violations are intentionally distinct kinds.
- **application → presentation**: the component that dispatched the mutation catches its rejection (`transaction.isPersisted.promise`) and serializes structurally with `serializeError`. Usecases themselves do not serialize.
- **worker → root**: workers wrap per-row processing in `try / catch` for partial-failure tolerance. This is the only place a broad `catch` is expected in application-layer code. The relay runner does the same around a whole tick so one bad tick cannot end leadership.

## Runtimes

Two entry points share `packages/core`. The design decisions behind them are recorded in `docs/architecture_spa.md`.

- **Browser**: `apps/web/app/main.tsx` boots via `apps/web/app/store/runtime.ts` → `packages/core/src/application/di/browser.ts` (`createBrowserContainer`), which opens the workspace database through `packages/core/src/adapters/indexeddb/`. `apps/web/app/store/` holds the TanStack DB read model (`todoCollection.ts`), the optimistic actions that call usecases (`todoActions.ts`), and the live-query hooks (`todoQueries.ts`). `apps/web/app/sync/` holds the tab coordination: the `TabChannel` / `LeaderLock` ports with their BroadcastChannel / Web Locks implementations, the relay runner that only the leader tab runs, and the status store the sync indicator and quarantine panel read. `packages/core/src/application/sync/` holds the `SyncGateway` port (HTTP implementation in `adapters/http/syncGateway.ts`), the dispatcher that maps push results onto outbox outcomes, `applyRemoteChange` / `bootstrap` (snapshot in, pending events re-folded on top, one replica transaction) and the downlink (subscribe → `ready` → pull → buffered changes). `main.tsx` reads the session hint first: without one it renders the public routes and no runtime; with one it opens that workspace's database and bootstraps only when `meta.cursor` is absent — the presence of local data, not a validated session, is what decides whether the app can paint.
- **Sync server**: `apps/sync-server` is a Hono + `@hono/node-server` process over libSQL (`packages/core/src/application/di/syncServer.ts` → `adapters/libsql/repositories/syncStore.ts`). Better Auth (`src/auth.ts`: email + password, GitHub / Google when configured, the `organization` plugin) is mounted at `/api/auth/*`; `GET /api/auth-config` tells the login page which social providers exist; with `NODE_ENV=production`, `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL` are mandatory (`src/env.ts`). Every `/sync/*` request passes the protocol guard (`426`), the workspace header (`400` when missing) and `authenticate` (`401` / `403`) and then runs on an `Actor`. `POST /sync/push` applies events one at a time through `applyPushedEvent` (single writer, `sync_seq` assigned in the same transaction, `processed_events` for dedupe), `GET /sync/pull` serves the workspace's snapshots since a cursor (`410` once tombstones past it are pruned), `GET /sync/ws` streams the workspace's commits in order after a `ready` frame. In development Vite proxies `/sync` and `/api` to it; in production it also serves `apps/web/dist`. Operations are documented in `docs/runtime_node.md`.

## Examples

具体的な実装パターンは `docs/backend_implementation_example.md`（domain / application / adapter）と `docs/frontend_implementation_example.md`（ブラウザランタイム）を参照。テストの分類と方針は `docs/test.md`、同期サーバーの運用は `docs/runtime_node.md`。
