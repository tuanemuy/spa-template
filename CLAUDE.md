# CLAUDE.md

Guidance for Claude Code working in this repository. This file holds the rules that decide where code goes and what not to do; the design itself lives in `docs/` (see [Further reading](#further-reading)).

## Principles

- Prioritize type safety; lean on TypeScript's type system fully.
- Domain / application code is stateless and pure functional. Adapter classes are allowed when they encapsulate a single external resource and keep mutable state internal.
- Make illegal states unrepresentable at the type level before falling back to runtime checks.
- Default to no comments. Add one only when the WHY is non-obvious — a hidden constraint, an invariant, a workaround. Library-level JSDoc on exported APIs is exempt from this rule.
- Validate at the boundaries (transport in, value-object construction); trust the static type in between.
- Keep cross-cutting concerns (clock, id generation, logging) behind ports so domain and application code stays deterministic and testable.

## Workspace layout

pnpm monorepo. One lockfile at the root; packages resolve each other via package `exports` pointing straight at `.ts` sources (no build step for internal packages). `@repo/core` exposes a single flat rule — `"./*": "./src/*.ts"` — so every subpath maps 1:1 to a file and there is no barrel to import from.

- `packages/core` (`@repo/core`) — domain / application / adapters + shared `lib/` primitives. Framework-free; imported everywhere as `@repo/core/*`.
- `apps/web` (`@repo/web`) — the Vite + TanStack Router CSR app: routes, components, the presentation layer, the TanStack DB store and the tab / relay coordination.
- `apps/sync-server` (`@repo/sync-server`) — the Hono sync server: `/sync/push` / `/sync/pull` / `/sync/ws`, Better Auth at `/api/auth/*`, static serving of the built SPA, migrations on boot.
- Root — shared tooling only: Biome, vitest orchestration configs, delegating scripts. `@types/*` are publicly hoisted (see `pnpm-workspace.yaml`) so `.d.ts` files inside the pnpm store can resolve `react` / `vitest` types.

A future app (MCP server, CLI, …) is a new `apps/*` package that declares `"@repo/core": "workspace:*"` and owns its DI wiring or reuses one from `packages/core/src/application/di/`. No tsconfig `paths` mirror is needed.

## Development Commands

Run from the repo root; root scripts delegate to `@repo/web` / `@repo/core`.

- `pnpm dev` — web + sync server in parallel. `pnpm dev:web` / `pnpm dev:sync` run one of them.
- `pnpm build` — Vite, CSR.
- `pnpm preview` — preview the build.
- `pnpm start` — the sync server. Set `STATIC_ROOT=../web/dist` to serve the build.
- `pnpm lint` / `pnpm lint:fix` / `pnpm format` / `pnpm format:check` — Biome, whole repo.
- `pnpm typecheck` — root `tsgo` for the vitest configs + `pnpm -r typecheck` across packages.
- `pnpm test` / `pnpm test:unit` / `pnpm test:integration` — vitest runs at the root, spanning `apps/web`, `apps/sync-server` and `packages/core`. The IndexedDB adapter and the usecases over it run in Node against `fake-indexeddb`; the libSQL sync store runs against per-test temp files.
- `pnpm db:generate` — drizzle-kit, libSQL schema → `packages/core/src/adapters/libsql/migrations`.
- `pnpm db:migrate` — apply the migrations to the sync server's database. The server also does this on boot.
- Web-only scripts are not delegated at the root: `pnpm --filter @repo/web <script>`, or run inside `apps/web`.

After changes:

```bash
pnpm typecheck && pnpm lint:fix && pnpm format
```

## Architecture

Hexagonal architecture with DDD. Dependencies point inward: presentation → application → domain, with adapters implementing ports defined inward of them.

### Layers

#### Domain (`packages/core/src/domain/`)

Pure business logic: entities, value objects, domain services, port interfaces, domain events, and the event-application function that decides conflict semantics (`todo/applyEvent.ts`). No I/O, no framework, no ambient time / id generation. Throws `BusinessRuleError` for invariant violations.

Every state transition is a function on the entity that takes value objects and returns the successor state with its event drafts. Deletion is one such transition and yields the `TodoTombstone`. A transition to the state the entity already has returns no drafts.

#### Application (`packages/core/src/application/`)

Use cases that orchestrate the domain, plus the sync pipeline (`sync/`) both runtimes share. Defines ports for cross-cutting concerns (clock, id generation, logging), the unit-of-work abstractions, and application-level errors. DTO projection for the presentation layer lives here.

#### Adapters (`packages/core/src/adapters/`)

Concrete implementations of ports per provider: `indexeddb/` (the browser's store, including both units of work), `libsql/` (the sync server's `SyncStore`), `http/` (the client's `SyncGateway`). Translate driver-specific errors into the shared error contracts.

#### Presentation (`apps/web/app/`)

Everything the UI needs and nothing inward of it depends on:

- `presentation/` — transport-boundary input validation, the assembled `SerializedError` union, error display.
- `store/` — the TanStack DB read model, the optimistic actions, per-window UI state.
- `sync/` — tab channel, leader lock, relay runner, status store.
- `auth/` — the Better Auth client, the session hint, the sign-out sequence.

The read model is presentation because it exists solely to be subscribed to; domain and application never reference it. Presentation may *read* the domain — types, constants and predicates such as `TodoStatus`, `TodoTitle.maxLength`, `TodoState.isLive` — but never runs a transition (`Todo.rename`, `Todo.setStatus`, …). Transitions happen inside a usecase, which is the only path to the unit of work.

### Not a layer

`packages/core/src/lib/` holds shared structural primitives (e.g. the `CodedError` base, structural pieces of the serialized-error contract) that every layer may extend. Living outside the layered tree is what lets all four layers depend on it without violating the inward-only direction.

### Frontend rules

Vite + TanStack Router (file-based routes), React 19, Tailwind v4. CSR only — no SSR, no RSC, no server functions. `apps/web/app/components/todo/` is the worked reference; copy its patterns.

- Read — the UI reads live queries over the TanStack DB collection and nothing else: never IndexedDB directly, never a usecase awaited during render. Subscribe at the narrowest granularity: the list takes ids, each row takes its own record; mount a query that projects every row only while it is needed.
- Write — mutations go through the optimistic actions in `store/*Actions.ts`, which run the usecase. Nothing is disabled while a write is in flight. Ids are minted client-side before the action runs.
- Ownership — an in-item mutation (toggle, rename) is dispatched and error-handled by the row; a list-membership change (add, delete) by the owner of the list, because the optimistic removal unmounts the row before the write settles.
- Cross-tab — IndexedDB is shared storage only; tabs learn about changes over the `TabChannel` port, and only the leader tab (`LeaderLock`) runs the relay and the downlink. Nothing under `apps/web/app/sync/` touches the DOM, so it all runs under Node with fakes.
- Auth — the app boots from the session hint in `localStorage`, not from a validated session; the server's verdict arrives with the first sync request. Only `/login`, `/workspaces` and `/invite/$id` talk to the server before a workspace database exists.
- Keyboard — shortcuts and the ⌘K palette share the one `Command` registry in `commands/`; a component registers only the commands its current state makes meaningful. A component that does not own a row asks the owner through an intent instead of reaching into it.
- Loading and motion — `index.html` covers the pre-React gap, a skeleton covers hydration, the router's `defaultPendingComponent` covers a blocking navigation. Animate `transform` and `opacity` only, with the speed tokens in `styles/tokens.css`.

## Key concepts

Each of these is enforced in code and documented in library-level JSDoc at the relevant module; read there for the details.

### Unit of Work

Every transactional usecase runs inside `UnitOfWorkProvider.run(fn)`. The context exposes the repositories the callback may touch and the only path to enqueue domain events.

In the browser one UoW is one IndexedDB `readwrite` transaction: never `await` a non-IDB promise inside `run(fn)` (the transaction closes while the promise is pending), and a throw aborts it so no store keeps a write.

`ReplicaUnitOfWorkProvider` is the replica-side counterpart and has no OCC; it applies what the server already decided.

### Outbox / domain events

Events collected during a UoW are persisted transactionally and dispatched out-of-band by a relay worker. Delivery is at-least-once; consumers must be idempotent. One aggregate's events are claimed together under a lease and never split across batches; `unreachable` releases the claim without counting a failure.

### Sync

Conflict semantics belong to the domain: `applyTodoEvent` is the single pure function the server and every replica apply, so the sync layer only orders and delivers. The sync server is the single writer of `sync_seq`. A replica takes a change by writing the snapshot and re-folding its own pending outbox events on top in one transaction.

### Actor and workspace

Every `/sync/*` request is resolved into an `Actor { userId, workspaceId }` through the `MembershipReader` port before any handler runs (`401` without a session, `403` without membership). `SyncStore` is opened per workspace, so no handler needs a separate ownership check. Better Auth owns the auth tables; core only reads `member`.

### Retry strategy

Driver-level transient errors are retried inside the adapter; application code never sees them. There is no application-level OCC retry decorator.

### Input validation

Input is validated at exactly two points: the transport boundary (shape / DoS) and value-object construction (business invariants). Usecases build the value objects before any transaction opens and entity transitions take them as arguments; only `reconstruct` and the event decoders take primitives.

In the browser the transport boundary is form input (`presentation/validator.ts`, zod schema beside the component with bounds from the value object) and the route's `validateSearch`. On the sync server it is `application/sync/wire.ts`: an envelope violation is `400`, a malformed event is `rejected(validation)` for that event alone, a `BusinessRuleError` is `rejected(business)`.

## Error handling

- Errors are class hierarchies that each carry their own `kind`-tagged serialized form (`toSerialized()`). The presentation layer serializes structurally — no `instanceof` enumeration of concrete classes.
- HTTP status mapping is presentation-only, driven by the serialized `kind`. Errors themselves do not carry transport concerns.
- Broad `try / catch` appears only at explicit boundaries: the sync server's request boundary, per-row tolerance in workers, transport translation in the `SyncGateway` adapter, and the UI's dispatch site.

### Cross-layer catch policy

- adapter → application — adapters catch driver-specific errors and translate them into the shared error contracts. Application code never sees provider-native errors.
- domain → application — domain errors flow through usecases unchanged. Do not re-translate at the usecase boundary: invariant violations and transport-shape violations are distinct kinds.
- application → presentation — the component that dispatched the mutation catches its rejection (`transaction.isPersisted.promise`) and serializes structurally with `serializeError`. Usecases themselves do not serialize.
- worker → root — workers wrap per-row processing in `try / catch` for partial-failure tolerance. This is the only broad `catch` in application-layer code. The relay runner does the same around a whole tick so one bad tick cannot end leadership.

## Runtimes

Two entry points share `packages/core`, each wired by a container in `packages/core/src/application/di/`: the browser boots from `apps/web/app/store/runtime.ts`, the sync server from `apps/sync-server/src/app.ts`.

## Further reading

- `docs/architecture_spa.md` — the design decisions behind both runtimes: boot sequence, sync protocol, auth flow, cross-tab coordination. Read it before changing anything under `store/`, `sync/`, `auth/` or `application/sync/`.
- `docs/backend_implementation_example.md` — copy-and-adapt patterns for domain / application / adapter code.
- `docs/frontend_implementation_example.md` — the same for the browser runtime.
- `docs/test.md` — test categories and policy.
- `docs/runtime_node.md` — running and operating the sync server.
