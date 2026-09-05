# Testing

Tests are classified along two axes: **layer × purpose**. A fast unit layer keeps the day-to-day loop light; an integration layer runs the same code against real storage — `fake-indexeddb` in Node for the browser adapter, per-test temp files for libSQL — so the behaviour that only appears inside a transaction is covered continuously.

Both suites run from the repo root and span `packages/core`, `apps/web` and `apps/sync-server`. There is no browser runner: the browser code is DOM-free wherever it can be (`sync/`, `commands/`, `store/*.ts` logic), and the parts that are not run under jsdom via a per-file pragma.

## Test layer classification

### Unit (`pnpm test:unit`)

`vitest run` with `vitest.config.ts` — the Node pool, `*.integration.test.ts` excluded.

- **Targets**: domain logic, pure application helpers, and every piece of the browser runtime that can run without real storage: chord parsing and the command registry, palette search, the theme store, the PWA update store, the preload plugin's tag builder, the read model's write paths, and the relay runner against fakes.
- **Dependencies**: the two fakes under `packages/core/src/application/__tests__/fakes/` (`FakeIdGenerator`, `FakeLogger`), the tab-channel / leader-lock fakes under `apps/web/app/sync/__tests__/fakes.ts`, and `fake-indexeddb` where a test wants a real IndexedDB without being an integration test (`tabPropagation.test.ts`, `relayRunner.test.ts`). `Clock` is passed as a freestanding `now: Date`; there is no clock fake.
- **Environment**: `node` by default. A test that needs a DOM opts in per file with `// @vitest-environment jsdom` (`TodoBoard.test.tsx`, `CommandPalette.test.tsx`, `theme.test.ts`).
- **Speed**: milliseconds each; the whole suite is the loop you run continuously.
- **Naming**: `**/__tests__/<target>.test.ts(x)`.

### Integration (`pnpm test:integration`)

`pnpm db:generate && vitest run --config vitest.config.integration.ts`. The `db:generate` step is not optional: the libSQL harness refuses to start if `packages/core/src/adapters/libsql/migrations/meta/_journal.json` is missing.

- **Targets** (the config's `include` is the authoritative list):
  - `adapters/libsql/**` — the sync store.
  - `adapters/indexeddb/**` — the todo / outbox repositories and both units of work, against `fake-indexeddb`.
  - `application/**` — usecases and the relay worker over the IndexedDB adapter, the server-side apply over libSQL, and the rest of the sync pipeline (`applyRemoteChange`, `bootstrap`, `downlink`).
  - `apps/sync-server/**` — the Hono app through `app.request`, plus one suite over real sockets.
  - `apps/web/**` — the browser runtime talking to an in-process sync server.
- **Dependencies**: real storage on both sides. libSQL tests each provision a temp file (not `:memory:` — the driver reopens its connection per transaction, and a fresh in-memory connection cannot see the previous one's schema) and delete it plus its `-wal` / `-shm` sidecars on teardown. IndexedDB tests open a uniquely named workspace database and delete it afterwards.
- **Aim**: transaction rollback, OCC, the outbox's aggregate-level claim / quarantine semantics, and end-to-end convergence between replicas and the server.
- **Speed**: roughly 10× unit. Run it when you touch an adapter, the sync pipeline or the server, and before a PR.
- **Naming**: `**/__tests__/<target>.integration.test.ts`.

### Property-based (fast-check)

- **Targets**: value-object invariants and entity state transitions.
- **Aim**: properties such as "a trimmed length of 1–140 is always accepted", "`setStatus` to completed and back returns to the original state", and "renaming to the same value does not bump `version`", over hundreds of samples.
- **When to use**: boundary values, state transitions, idempotence. Prefer combinations of `fc.string()` / `fc.integer()` with `filter` over a custom arbitrary.
- **Naming**: `**/__tests__/<target>.property.test.ts`.

## Port contract suites

A port whose semantics are a contract rather than an implementation detail gets one suite that every adapter runs. `packages/core/src/application/ports/__tests__/outboxRepository.contract.ts` exports `describeOutboxRepositoryContract(name, makeContainer)`; the IndexedDB adapter is its only implementation and runs it from `adapters/indexeddb/__tests__/outboxRepository.integration.test.ts`.

What it pins is exactly the part of the outbox that is a contract rather than an implementation detail: an aggregate whose head row is backing off is held back, an aggregate is never split across batches, `limit` is interpreted per aggregate, a quarantine cascades to the aggregate's later rows, `requeueQuarantined` re-dispatches in insertion order with a fresh budget, and a released (`unreachable`) row keeps its attempts and is claimable right away.

Add a new adapter for an existing port → run the existing contract suite against it. Change what the port means → change the contract suite, and both adapters have to follow.

## Fake policy

Kept:

- **`FakeIdGenerator`** — deterministic ids from a UUIDv7 template. The output passes the adapters' rehydration validation (`IdGenerator.validate`), so round trips through storage do not fail on format. `seed` fixes the starting number, and the `f0…` prefix sorts generated ids after the test-fixed `01950000-…` series.
- **`FakeLogger`** — records `info` / `warn` / `error` into `entries`; `byLevel("error")` is how the relay worker's and usecases' observability is asserted.
- **`createFakeTabBus` / `createFakeLockManager`** (`apps/web/app/sync/__tests__/fakes.ts`) — an in-memory `BroadcastChannel` (delivery to *other* endpoints only, on a microtask, with a log of everything posted) and a queued exclusive lock with Web Locks semantics (FIFO grants, release hands to the next waiter, abort before the grant rejects). Together they let two whole runtimes talk to each other in one Node process.
- **`createInProcessSyncGateway`** (`apps/sync-server/src/testing/`) — a `SyncGateway` wired straight into a real sync app: HTTP through `app.request`, the subscription straight through the change hub, and a `reachable()` switch that simulates the network going away.

Absent: repository / unit-of-work fakes and a `Clock` fake. An in-memory repository cannot reproduce transactions, aborts or OCC, so application-logic verification is pushed onto integration instead; `Clock` is a `() => Date`, so a test just passes `new Date(0)`.

## Harnesses

| harness | gives you |
| --- | --- |
| `adapters/libsql/__tests__/helpers.ts` → `createTestDatabase()` / `seedWorkspace()` | a migrated temp-file libSQL database and `close()` that deletes the files; the sync-store and `applyPushedEvent` suites wire a `SyncServerContainer` over it. `seedWorkspace({ id, members })` inserts the `organization` / `user` / `member` rows Better Auth would, so `todos.workspace_id` and membership checks have something to point at under `PRAGMA foreign_keys = ON` |
| `adapters/indexeddb/__tests__/helpers.ts` → `createTestContainer()` / `setupTestContainer()` | a `BrowserContainer` over a uniquely named `fake-indexeddb` database, plus `readTodoRows` / `readOutboxRows` for raw-row assertions. The usecase and relay-worker suites under `application/` use this one too |
| `apps/sync-server/src/testing/testServer.ts` → `createTestSyncServer()` | a real sync app over a temp libSQL file with `seedWorkspace` on the handle, identity from `X-Test-User`, membership from the database, no Better Auth, WebSocket route stubbed to 404 (tests that need a socket start `serve` themselves, and can shorten `reauthorizeIntervalMs`) |
| `apps/web/app/store/runtime.ts` → `bootstrapRuntime(options)` | a whole browser runtime with the gateway, lock, channel and visibility injected — the entry point for two-tab and round-trip tests |

## What each area pins

| area | file | pins |
| --- | --- | --- |
| conflict semantics | `domain/todo/__tests__/applyEvent.test.ts` | set semantics, `noop` / `missing`, tombstone absorption, different fields commute |
| outbox contract | `application/ports/__tests__/outboxRepository.contract.ts` | see above |
| unit of work | `adapters/indexeddb/__tests__/unitOfWork.integration.test.ts` | a throw aborts, leaving nothing in `todos` or `outbox`; outbox `seq` is insertion order |
| relay | `application/workers/__tests__/eventRelayWorker.integration.test.ts` | claim / finalize, the four `EventDispatchOutcome`s, `onFinalized` |
| server apply | `application/sync/__tests__/applyPushedEvent*.test.ts` | commutativity, LWW, delete precedence, same-batch ordering, `ConflictError` → `retryable`, another workspace's aggregate is unreachable and its snapshot never leaks |
| workspace scoping | `adapters/libsql/__tests__/syncStore.integration.test.ts` | rows partition by workspace while `seq` stays global, a foreign write is a `ConflictError` |
| session hint | `apps/web/app/auth/__tests__/sessionHint.test.ts` | round trip, anything off-shape reads as `null`, a throwing storage never throws out |
| post-login redirect | `apps/web/app/auth/__tests__/redirect.test.ts` | only a same-origin path survives; `//host`, `/\host` and absolute URLs are `null` |
| cookie path | `apps/sync-server/src/__tests__/auth.integration.test.ts` | real Better Auth: a session cookie plus membership resolves to an `Actor`, a non-member is `forbidden`, no cookie or a signed-out one is `unauthenticated` |
| server env | `apps/sync-server/src/__tests__/env.test.ts` | defaults outside production, `BETTER_AUTH_SECRET` / `BETTER_AUTH_URL` mandatory in production |
| replica apply | `application/sync/__tests__/applyRemoteChange.integration.test.ts` | `seq < syncSeq` ignored, an echo leaves pending intact, a rollback does not advance the cursor |
| catch-up | `application/sync/__tests__/{bootstrap,downlink}.integration.test.ts` | offline first start, `410` → re-bootstrap with the outbox preserved, subscribe-then-pull loses nothing |
| server HTTP | `apps/sync-server/src/__tests__/` | subscriber registration vs. commit races, `426` / `400` / `401` / `403`, `X-Sync-User` on every answer, pull and hub partitioned by workspace, static cache headers, real sockets with and without identity, a socket closed once membership is revoked, a session of another user refused over HTTP and never `ready` on the socket |
| gateway | `adapters/http/__tests__/syncGateway.test.ts` | status → outcome mapping, `400` → retryable, an answer or `ready` for another user → `unauthorized` |
| tab coordination | `apps/web/app/{store,sync}/__tests__/` | two-tab propagation, leadership handoff, halting on `401` / `426`, logout refusal, logout sweeping every workspace database of the user |
| round trip | `apps/web/app/store/__tests__/syncRoundTrip.integration.test.ts` | two browsers converging, quarantine and rollback, syncing after being offline. The business rejection is simulated at the gateway with the server's real `findChange`: the server shares the domain, so an event a usecase accepted cannot be `rejected(business)` |
| keyboard / palette | `apps/web/app/{commands,components}/__tests__/` | chord matching and priority, suppression while typing, context-dependent palette entries |
| load path | `apps/web/app/store/__tests__/theme.test.ts`, `apps/web/vite/__tests__/preload.test.ts` | the inline `index.html` script agrees with `store/theme.tsx`; preload tags cover every unreferenced chunk |

## Timeout / flakiness

- The configs use Vitest's default timeouts. If an integration test needs a longer ceiling, set it in the integration config rather than slowing the unit suite.
- A libSQL test that times out often has a `SQLITE_BUSY` underneath. Check whether it reproduces on the integration side before reaching for fake timers.
- Tests over the relay runner or the downlink wait on state, not on time: use the `waitFor` helper in `apps/web/app/sync/__tests__/fakes.ts` and pass a short `pollIntervalMs` rather than sleeping.
- jsdom does not implement everything a component reaches for. `CommandPalette.test.tsx` stubs `ResizeObserver` and `Element.prototype.scrollIntoView` for cmdk; copy that setup when adding a suite that renders the palette.

## Commands

| Purpose | Command |
| --- | --- |
| All | `pnpm test` |
| Unit only | `pnpm test:unit` |
| Integration only | `pnpm test:integration` |
| One file | `pnpm exec vitest run <path>` (add `--config vitest.config.integration.ts` for an integration file) |
| One directory | `pnpm exec vitest run packages/core/src/domain/todo` |

## Coverage

Coverage numbers are not enforced. Rules of thumb:

- **Domain**: aim for ~100%. The logic is local, easy to cover, and a gap is a broken invariant.
- **Application + adapters (integration)**: one representative path per route — OCC success / failure, the outbox written in the same transaction, per-row isolation of a decode failure, a concurrent delete. Prefer "it ran against real storage" over exhaustive coverage with fakes. The relay worker's pure steps (`reconcile`, `planFinalize`) are exported so a new outcome can be pinned without a database.
- **Sync**: cover convergence properties, not endpoints. Commutativity, LWW, delete precedence, idempotent echoes and catch-up gaps are the things that break silently.
- **Frontend**: cover what the DOM cannot show you — subscription granularity (a toggle re-renders one row), the read model's reconciliation, keyboard matching. Visual details are not worth a test.
