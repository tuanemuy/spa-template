# Backend Implementation Guide

The Todo domain implementation is the canonical example. When adding a new domain, just follow the same structure.

> For principles and abstract concepts, see `CLAUDE.md`. This document is a collection of copy-and-adapt patterns for "how to actually write the code".

## File Layout

```
packages/core/src/
├── domain/
│   ├── common/
│   │   ├── event.ts               DomainEventBase, EventDraft, EventDecoder, WithEventDrafts
│   │   ├── transactionalRepository.ts  the OCC-carrying base port
│   │   └── version.ts
│   ├── error.ts                   BusinessRuleError
│   └── ${domain}/
│       ├── entity.ts              the aggregate, its tombstone (`TodoState`) and every transition
│       ├── valueObject.ts
│       ├── events.ts
│       ├── applyEvent.ts          pure event application — the conflict semantics of sync
│       ├── errorCode.ts
│       └── ports/${domain}Repository.ts
├── application/
│   ├── di/types.ts                SharedDeps + the container types (Request / Relay / Replica / Browser / SyncServer)
│   ├── di/browser.ts              createBrowserContainer — opens IndexedDB and wires the browser runtime
│   ├── di/syncServer.ts           createSyncServerContainer — wires the server over a migrated libSQL handle
│   ├── ports/
│   │   ├── clock.ts, idGenerator.ts, logger.ts
│   │   ├── outboxRepository.ts, relayTrigger.ts
│   │   ├── ${domain}Reader.ts     read-only port for the presentation read model
│   │   ├── replicaUnitOfWork.ts   the replica-side transaction (todos + outbox + meta)
│   │   ├── syncMetaRepository.ts, syncStore.ts
│   │   ├── membershipReader.ts    may this user sync this workspace?
│   │   └── __tests__/*.contract.ts  port contract suites every adapter runs
│   ├── errors.ts                  NotFound / Conflict / Unauthorized / Forbidden / SystemError + helpers
│   ├── events/
│   │   ├── buildDecoder.ts        zod schema + rehydrate → EventDecoder
│   │   └── registry.ts            every decoder by event type; the one string-keyed lookup
│   ├── execution/unitOfWork.ts    UnitOfWorkContext enumerates repository slots directly
│   ├── sync/                      the pipeline both runtimes share (see below)
│   ├── workers/
│   │   ├── eventRelayWorker.ts
│   │   └── outboxPrune.ts
│   ├── types.ts                   ServiceArgs<T>
│   └── ${domain}/
│       ├── view.ts
│       ├── eventDecoders.ts       outbox row → DomainEvent rehydration (lives in application because it depends on SystemError)
│       ├── ${usecase}.ts
│       └── __tests__/
├── adapters/
│   ├── indexeddb/                 the browser's store: client, schema, repositories, unitOfWork, replicaUnitOfWork
│   ├── libsql/                    the sync server's store: client, schema (+ authSchema for Better Auth's tables), repositories/{syncStore,membershipReader}.ts, migrations/
│   └── http/syncGateway.ts        the client's SyncGateway over fetch + WebSocket
└── lib/
    ├── error.ts                   CodedError base + SerializedErrorBase / FieldErrors / SerializableError (structure only; the union is assembled in presentation)
    └── serialQueue.ts             the serialiser the single-writer push applier is built on
```

The presentation layer lives in the app, not in `packages/core` — see `apps/web/app/presentation/` and `docs/frontend_implementation_example.md`.

The sync pipeline (`application/sync/`) is where the two runtimes meet:

```
change.ts             SyncChange / TodoSnapshot and the conversions
wire.ts               zod schemas for push / pull / ws + SYNC_PROTOCOL_VERSION
gateway.ts            SyncGateway port, PushOutcome / PullOutcome
applyPushedEvent.ts   server side: one event, one transaction, serialised
applyRemoteChange.ts  replica side: snapshot in, pending events re-folded on top
bootstrap.ts          full pull → one replica transaction
downlink.ts           subscribe → ready → pull → drain the buffer
relayDispatcher.ts    maps push verdicts onto outbox dispatch outcomes
```

## Domain Layer

### Value Object

```ts
declare const fooIdBrand: unique symbol;
export type FooId = string & { readonly [fooIdBrand]: true };

export const FooId = {
  create: (id: string): FooId => {
    if (id.trim().length === 0) {
      throw new BusinessRuleError(FooErrorCode.InvalidId, "Invalid foo id");
    }
    return id as FooId;
  },
};
```

Key points:

- `unique symbol` for nominal typing
- the factory is the only creation path
- invalid values throw `BusinessRuleError` (the Result type is not used)
- **do not add `generate()`**. id generation goes through the `IdGenerator` port in the application layer
- domain treats the id as an "opaque non-empty string". The format (UUIDv7 / ULID / KSUID, etc.) is the responsibility of the `IdGenerator` implementation, and the storage adapter re-validates it with `IdGenerator.validate(id)` at rehydration time. Putting generation and validation behind the same port means that when you swap the generator, the validator switches over in pair automatically, letting you swap the format without touching the VO

### Entity

```ts
export type ActiveFoo = FooBase & Readonly<{ status: "active" }>;
export type CompletedFoo = FooBase & Readonly<{ status: "completed" }>;
export type Foo = ActiveFoo | CompletedFoo;

export type FooTombstone = Readonly<{ status: "deleted"; id: FooId; deletedAt: Date }>;
export type FooState = Foo | FooTombstone;

export const Foo = {
  create: (
    params: Readonly<{ id: FooId; /* ...value objects... */ }>,
    now: Date,
  ): WithEventDrafts<ActiveFoo, FooEvent> => {
    const foo: ActiveFoo = { ...params, status: "active", version: Version.initial(), createdAt: now, updatedAt: now };
    return { entity: foo, eventDrafts: [FooEvents.created(foo.id, now)] };
  },

  setStatus: (
    foo: Foo,
    status: FooStatus,
    now: Date,
  ): WithEventDrafts<Foo, FooEvent> => {
    if (foo.status === status) return { entity: foo, eventDrafts: [] };
    const next: Foo = { ...foo, status, version: Version.next(foo.version), updatedAt: now };
    return { entity: next, eventDrafts: [FooEvents.statusChanged(next.id, status, now)] };
  },

  delete: (foo: Foo, now: Date): WithEventDrafts<FooTombstone, FooEvent> => ({
    entity: { status: "deleted", id: foo.id, deletedAt: now },
    eventDrafts: [FooEvents.deleted(foo.id, now)],
  }),
};
```

Key points:

- represent state with a discriminated union → invalid transitions become type errors
- **transitions take value objects, not raw input.** The caller builds them at its boundary (a usecase from transport input, a decoder from the wire), so a `BusinessRuleError` surfaces before any transaction opens. `reconstruct` is the one entry that takes primitives, because a stored row is exactly what has not been through a value object yet
- take `now: Date` as an argument (domain never calls `new Date()` or `uuidv7()`)
- state transitions return `WithEventDrafts<TEntity, TEvent>`, handling the entity together with its **identity-less drafts**. Assigning the `EventId` is the application layer's responsibility (`attachEventIds`)
- **set semantics**: a transition to the state the entity already has returns the same instance and `eventDrafts: []`. This is what lets one function serve both the usecase (user intent) and `applyTodoEvent` (a replayed event), and what keeps a redelivered event from producing a second version bump
- **deletion is a transition too.** Its successor is the tombstone, so `deletedAt` is the same `now` the `deleted` event carries — storage and the event stream never disagree. `TodoState = Todo | TodoTombstone` is what a repository row, a sync snapshot and `applyTodoEvent` all speak in
- every arm of `applyTodoEvent` is one of these transitions. Conflict semantics therefore live in the entity; `applyEvent.ts` only maps event → transition and turns "no drafts" into `noop`

### Domain Event

```ts
export type FooCreatedEvent = DomainEventBase<
  "foo.created",
  Readonly<{ fooId: FooId }>
>;

export type FooEvent = FooCreatedEvent | FooDeletedEvent;

export const FooEvents = {
  created: (fooId: FooId, occurredAt: Date): EventDraft<FooCreatedEvent> => ({
    type: "foo.created",
    payload: { fooId },
    occurredAt,
    aggregateId: fooId,
  }),

  deleted: (fooId: FooId, occurredAt: Date): EventDraft<FooDeletedEvent> => ({
    type: "foo.deleted",
    payload: { fooId },
    occurredAt,
    aggregateId: fooId,
  }),
};
```

Key points:

- the factory returns **identity-less drafts**. The `EventId` is minted **inside the UoW** via `idGenerator` (the usecase just calls `collectEvents(drafts)`)
- this removes `EventId` from domain-function arguments and concentrates the id-generation responsibility in the single UoW adapter
- domain holds only event types and factories; the decoder goes to the application layer (keeping the dependency direction inward)

#### Event Decoder (application layer)

Write the decoder declaratively with the `buildEventDecoder(type, schema, rehydrate)` helper. You only write the schema definition + brand reconstruction; the helper absorbs the shape assert / `SystemError` conversion / meta forwarding.

```ts
// packages/core/src/application/foo/eventDecoders.ts
import { z } from "zod";
import type { EventDecoder } from "@repo/core/domain/common/event";
import type { FooEvent } from "@repo/core/domain/foo/events";
import { FooId } from "@repo/core/domain/foo/valueObject";
import { buildEventDecoder } from "../events/buildDecoder";

const fooCreatedSchema = z.object({ fooId: z.string() }).strict();
const fooDeletedSchema = z.object({ fooId: z.string() }).strict();

export type FooEventDecoders = {
  readonly [K in FooEvent["type"]]: EventDecoder<
    Extract<FooEvent, { type: K }>
  >;
};

export const fooEventDecoders: FooEventDecoders = {
  "foo.created": buildEventDecoder("foo.created", fooCreatedSchema, (p) => ({
    fooId: FooId.create(p.fooId),
  })),
  "foo.deleted": buildEventDecoder("foo.deleted", fooDeletedSchema, (p) => ({
    fooId: FooId.create(p.fooId),
  })),
};
```

Key points:

- put the decoder in the **application layer**. Since it maps decode failures to `SystemError(DataIntegrityError)`, it depends on the application's error contract and therefore cannot live in the inward-facing domain
- when adding a domain, the only diff is "schema definition + brand reconstruction". The shape assert / error conversion logic is confined to `buildEventDecoder`
- the payload schema rejects extra fields with `z.object(...).strict()`
- the whole map is typed as `[K in FooEvent["type"]]: EventDecoder<Extract<...>>` to enforce exhaustiveness (a missing registration in the map is a type error)
- branded types are reconstructed inside the `rehydrate` function via `FooId.create(p.fooId)`
- on decode failure, throw `SystemError(DataIntegrityError)` (the relay worker catches it per-row and routes it to the log)

### Repository Port

The base contract including OCC is already consolidated in `TransactionalRepository<TEntity, TId, TDeleted>` (`packages/core/src/domain/common/transactionalRepository.ts`). Each aggregate's port extends it and only adds the read-only queries a usecase needs:

```ts
export interface FooRepository
  extends TransactionalRepository<Foo, FooId, FooTombstone> {
  findAll(): Promise<readonly Foo[]>;
}
```

What `TransactionalRepository<TEntity>` provides:

```ts
interface TransactionalRepository<TEntity, TId = string, TDeleted = TId> {
  insert(entity: TEntity): Promise<void>;
  findById(id: TId): Promise<Versioned<TEntity> | null>;
  save(entity: TEntity, expectedVersion: ExpectedVersion<TEntity>): Promise<void>;
  delete(target: TDeleted, expectedVersion: ExpectedVersion<TEntity>): Promise<void>;
}

type Versioned<T> = { readonly entity: T; readonly expectedVersion: ExpectedVersion<T> };
type ExpectedVersion<T> = number & { readonly [brand]: T };  // phantom T
```

Bind `TId` to the branded `FooId`, not the raw `string` default. The lookup key is then a value object: the usecase constructs it via `FooId.create(input.id)` at its boundary — before the lookup — so the id-format invariant is checked in one place and is no longer duplicated against the transport-layer schema. Binding `TId` also makes a foreign id (a `BarId` passed to a `Foo` repository) a type error.

`TDeleted` is what `delete` takes. It defaults to the id, i.e. physical removal. An aggregate whose deletion is a state the domain produces binds it to that state (`FooTombstone`), so the adapter writes the domain's successor state instead of inventing a timestamp of its own.

OCC is enforced at the type level with the `ExpectedVersion<Foo>` token:

- only `findById` is the legitimate token-issuing point (a single `as` cast inside the adapter)
- `save` / `delete` take the token as a required argument → "writing without reading" is a type error
- `insert` is exclusively for initial persistence. Since no version exists yet, no OCC token is needed
- read-only queries a usecase needs (`findAll`) are defined separately on the concrete port
- reads that are **not** part of a usecase — what the presentation read model hydrates and re-reads from — get their own port instead (`application/ports/todoReader.ts`). Keeping them off this interface is what prevents a read without declared write intent: every `findById` here hands back an OCC token

Thanks to the phantom `T`, `ExpectedVersion<Foo>` and `ExpectedVersion<Bar>` are type-incompatible → **mixing up tokens between aggregates is a type error**. This severs the implicit connection of "the domain function bumps the version → the adapter recomputes `entity.version - 1`", giving a contract where the version observed at read time is carried straight through to the write.

When adding a new domain:

1. add one slot line to `UnitOfWorkContext` (`packages/core/src/application/execution/unitOfWork.ts`)
2. construct the repository inside `adapters/indexeddb/unitOfWork.ts` (sharing the open `readwrite` transaction) and put it in the context

```ts
export interface UnitOfWorkContext {
  todoRepository: TodoRepository;
  fooRepository: FooRepository;          // ← added
  collectEvents(events: readonly DomainEvent[]): void;
}
```

## Application Layer

### Usecase

```ts
export async function createFoo({
  container,
  input,
}: ServiceArgs<CreateFooInput>): Promise<CreateFooOutput> {
  const now = container.clock.now();

  // Value objects are built here, outside the transaction, so an invalid
  // input fails before anything is opened.
  const { entity: foo, eventDrafts } = Foo.create(
    { id: FooId.create(input.id), /* ...VOs from input... */ },
    now,
  );

  await container.unitOfWorkProvider.run(
    async ({ fooRepository, collectEvents }) => {
      await fooRepository.insert(foo);
      collectEvents(eventDrafts);
    },
  );

  return { foo: toFooView(foo) };
}
```

```ts
// A mutation, deletion included, is: find → transition → save the successor → collect the drafts.
export async function deleteFoo({
  container,
  input,
}: ServiceArgs<DeleteFooInput>): Promise<void> {
  const now = container.clock.now();
  const id = FooId.create(input.id);

  await container.unitOfWorkProvider.run(
    async ({ fooRepository, collectEvents }) => {
      const found = await fooRepository.findById(id);
      if (!found) throw new NotFoundError("FOO_NOT_FOUND", `...`);
      const { entity: tombstone, eventDrafts } = Foo.delete(found.entity, now);
      await fooRepository.delete(tombstone, found.expectedVersion);
      collectEvents(eventDrafts);
    },
  );
}
```

Key points:

- resolve `now` and the value objects at the top of the usecase, outside `run`. The `EventId` is minted **by the UoW inside `collectEvents`** via `idGenerator`, so the usecase doesn't have to care
- an aggregate whose id the UI has to know *before* the write settles takes the id as input instead of minting it (`CreateTodoInput.id`). The usecase then only verifies it against the deployment's format (`idGenerator.validate`), so a malformed id is refused here rather than surfacing later as a rehydration failure. Everything downstream — the optimistic row, the outbox rows, the server — uses that same id
- there are 3 VO-construction sites: the usecase boundary (`FooId.create(input.id)`, `FooTitle.create(input.title)`), adapter rehydration (`reconstruct`), and the event decoder
- a transition that changed nothing returns `eventDrafts: []`; the usecase returns the found entity without saving (`changeTodoStatus`, `renameTodo`)
- domain functions return identity-less drafts, and you just pass them straight through with `collectEvents(drafts)`. No explicit type arguments needed
- ride the Outbox pattern with `collectEvents` (flushed in the same tx)
- the return value is a DTO (projected by a helper in `view.ts`). Type its fields as primitives, never branded VOs — brands widen to their primitive for free, so projection stays cast-free; the inbound direction is the VO `create()` above, also not a cast

There is intentionally no generic utility for OCC retry. `ConflictError` propagates straight to the caller, and only the usecases that need it build their own retry individually.

### Container Wiring

Containers are defined **one per scope**, as intersections over `SharedDeps` (`clock` / `idGenerator` / `logger`). A scope holds only what code in that scope may touch, so the type is the access control.

```ts
export type SharedDeps = Readonly<{ clock: Clock; idGenerator: IdGenerator; logger: Logger }>;

// Mutation path. Deliberately without `outboxRepository`: a usecase enqueues
// events through the UoW's `collectEvents`, never through the repository.
export type RequestContainer = SharedDeps & Readonly<{ unitOfWorkProvider: UnitOfWorkProvider }>;

// Relay / pruner: reads and finalizes outbox rows without a unit of work.
export type RelayContainer = SharedDeps & Readonly<{ outboxRepository: OutboxRepository }>;

// Downstream sync: what applyRemoteChange / bootstrap / the downlink need.
export type ReplicaContainer = SharedDeps &
  Readonly<{ replicaUnitOfWorkProvider: ReplicaUnitOfWorkProvider; syncMetaRepository: SyncMetaRepository }>;
```

The two runtimes then compose them:

```ts
// The browser runs the whole pipeline in one process, so it is all three at once.
export type BrowserContainer = RequestContainer & RelayContainer & ReplicaContainer &
  Readonly<{ todoReader: TodoReader }>;

// The sync server runs no usecase; it applies pushed events through the store,
// and resolves the caller into an Actor through the membership reader.
export type SyncServerContainer = SharedDeps &
  Readonly<{ syncStore: SyncStore; membershipReader: MembershipReader }>;
```

Wiring lives in `di/browser.ts` (`createBrowserContainer` — opens the workspace IndexedDB database and returns `{ container, db, close, destroy }`) and `di/syncServer.ts` (`createSyncServerContainer` — takes an already-migrated libSQL handle; the caller owns the client lifecycle and the migration step).

Pass `idGenerator` to the `UnitOfWorkProvider`. It uses it to mint the `EventId` when `collectEvents` flushes drafts to the outbox. Passing the same instance as the container's own `idGenerator` makes swapping in a fake for tests a single-point change.

The usecase and relay-worker integration tests run over the real IndexedDB adapter (`adapters/indexeddb/__tests__/helpers.ts`, `fake-indexeddb` under Node) — there is no fatter test-only container; a test receives the same `BrowserContainer` the app does.

## Adapter Layer

### Repository (OCC implementation)

`adapters/indexeddb/todoRepository.ts` is the reference. OCC is a read-compare-write inside the unit of work's own transaction:

```ts
save(todo: Todo, expectedVersion: ExpectedVersion<Todo>): Promise<void> {
  return mapIdbError("Failed to save todo", async () => {
    const current = await this.assertVersion(todo.id, expectedVersion, "saving");
    await this.store.put(todoStateToRow(todo, current.syncSeq));
  });
}

delete(tombstone: TodoTombstone, expectedVersion: ExpectedVersion<Todo>): Promise<void> {
  return mapIdbError("Failed to delete todo", async () => {
    const current = await this.assertVersion(tombstone.id, expectedVersion, "deleting");
    await this.store.put(todoStateToRow(tombstone, current.syncSeq));
  });
}
```

Key points:

- a version mismatch (or a row that is gone / already a tombstone) → `ConflictError("OPTIMISTIC_LOCK_FAILURE")`. IndexedDB serialises `readwrite` transactions over the same stores, so the read-compare-write is atomic with respect to other tabs too
- `delete` writes the tombstone it was handed. The adapter has no clock of its own to consult; `deletedAt` came from the domain
- driver exceptions are converted by `mapIdbError`: a `ConstraintError` is `ConflictError("UNIQUE_VIOLATION")`, everything else `SystemError(DatabaseError)`
- the row's `syncSeq` is carried across every write because it belongs to the sync layer, which is the only thing that moves it

### Unit of Work

`adapters/indexeddb/unitOfWork.ts` implements `UnitOfWorkProvider.run(fn)`: one `run` is one `readwrite` transaction over `todos` and `outbox`, so the aggregate write and the outbox append are one atomic unit, and `EventId`s are minted inside `collectEvents` so domain factories stay identity-less. Two IndexedDB rules shape the contract:

- a transaction auto-commits as soon as control returns to the event loop with no request in flight, so `fn` may only `await` repository calls on `ctx`. Awaiting anything else (a fetch, a timer, an unrelated promise) commits it early and every later repository call fails with a `SystemError`.
- there is no explicit commit. `run` waits for `tx.done` before resolving, so the caller sees durable state, and calls `tx.abort()` when `fn` throws so partial writes are discarded.

There is a second, narrower provider on the replica side: `ReplicaUnitOfWorkProvider` (`application/ports/replicaUnitOfWork.ts`) spans `todos` + `outbox` + `meta` and has no OCC, because it applies what the server has already decided — write the snapshot, re-fold the aggregate's pending events on top, move the cursor, all or nothing.

The sync server has no unit of work at all: it never runs a usecase. `LibsqlSyncStore.apply(workspaceId, fn)` (`adapters/libsql/repositories/syncStore.ts`) is its one transactional path — the single writer that assigns `sync_seq`, writes the snapshot and records the event id together, serialised by `writeLock.ts` within the process and by the driver's busy timeout across processes. The context it hands `fn` is bound to one workspace: `findState` only sees that workspace's rows and `writeState` refuses an id another workspace owns (`ConflictError("AGGREGATE_FOREIGN")`), which is what lets `applyPushedEvent(container, actor, event)` stay free of any ownership check of its own.

There is no application-level retry anywhere: `ConflictError` is a real outcome the caller must handle.

## Outbox Worker

```ts
import { processOutboxEvents } from "@repo/core/application/workers/eventRelayWorker";

// The dispatcher takes a whole claimed batch and returns one outcome per event.
await processOutboxEvents(
  container,
  async (events) => events.map((event) => ({ kind: "success", id: event.id })),
  { batchSize: 100 },
);
```

`EventDispatcher<TDetail>` is `(events: readonly DomainEvent[]) => Promise<readonly EventDispatchOutcome<TDetail>[]>`. Returning one outcome per event, rather than throwing, is what lets a batch partially succeed. The four outcomes and what `finalize` does with each:

| outcome | effect on the row |
| --- | --- |
| `success` | marked processed |
| `failure` | `attempts + 1`, backoff; quarantined past `maxAttempts` (default 5) |
| `unreachable` | the claim is released; `attempts` and `nextAttemptAt` are untouched |
| `permanent` | quarantined regardless of `attempts`, carrying a `detail` for the caller |

`permanent.detail` is typed by `TDetail`, so a dispatcher can hand its caller something structured with the failure. The sync relay uses it for the server's `SyncChange`: `processOutboxEvents` calls `onFinalized({ processed, failed, released, permanent })` after finalizing, and the runner feeds each `detail` to `applyRemoteChange(change, { advanceCursor: false })` — which is how a rejected local change is rolled back onto the server's view.

One tick is claim → decode → dispatch → finalize, and everything between the I/O calls is pure: `reconcile(decoded, outcomes)` matches outcomes to rows by event id and gives every row exactly one disposition (a missing outcome is a failure), and `planFinalize(dispositions, policy)` turns those into the `finalize` arguments and the `FinalizedBatch` the hook receives. Both are exported, so a new outcome kind or a new backoff policy can be pinned with a unit test and no database.

### Delivery contract (pitfalls the consumer implementation must guard against)

As stated in the CLAUDE.md key concepts, the Outbox operates with **at-least-once delivery**, and rows are **ordered by insertion and scheduled per aggregate**. Write the consumer on that premise. The "why" of the principle is in CLAUDE.md; here we expand on "what the implementation must guard against".

- **At-least-once (the same event arrives two or more times)** — the relay worker operates in the order "dispatch succeeds → update the outbox row's `processed_at`". If dispatch goes through but the process dies just before the update, the same event is re-dispatched in the next round. Write the consumer so that **processing the same event N times produces the same result**, either via `event.id`-based dedupe (a processed-id table / unique index) or a natural-key upsert. Code that assumes "trigger a side effect exactly once" (the "fire-and-forget" of external sends, billing, notifications) will duplicate the moment at-most-once breaks.
  - The sync server is the worked example: `applyPushedEvent` checks `processed_events` and records the event id inside the same transaction that applies the event, so a redelivered event is a `noop` and the stamp can never outlive a rolled-back apply. A consumer of your own should keep the same shape — stamp and side effect in one transaction.
- **Ordering, and its limits** — within one aggregate, order holds: rows are claimed in insertion order, an aggregate's rows are claimed together and never split across batches, and a head row that is backing off holds back everything behind it. So a consumer may rely on `foo.created` arriving before `foo.renamed` *for the same aggregate* — which is exactly what lets the sync server treat "no aggregate yet" as `retryable` rather than an error. Across aggregates there is no ordering at all; never write logic that assumes two aggregates' events interleave in a particular way. Even within an aggregate, at-least-once means a redelivery can revisit an earlier event, so the handler still has to be idempotent.
- **Quarantine (isolating poison rows)** — a row whose `attempts` reaches `maxAttempts` (default 5) gets `failed_at` set, and the quarantine **cascades to the aggregate's remaining unprocessed rows** — holding back the later events of a change that could not be applied is the whole point of ordering per aggregate. A partial index drops quarantined rows from `claimPending`, so a poison row does not block the hot path. Recovery is by port method, not by SQL: `requeueQuarantined(aggregateId)` re-dispatches in insertion order with a fresh budget, `discardQuarantined(aggregateId)` drops the rows. Decode failures (payload schema mismatch) ride the same path — fix the schema, requeue, and they are re-dispatched. In the browser this is a user-facing surface (`QuarantinePanel`), so keep `maxAttempts` small enough that a genuinely broken change reaches the user rather than retrying silently for hours.
- **Multi-worker safety (claim/lease)** — a row is locked within a single claim+select transaction and becomes invisible to other workers for the lease period. On worker crash, the row is re-claimable once the lease expires. Even with multiple workers running, the same row is not dispatched twice.

### Key points

- log decode / dispatch failures to the logger and reschedule `next_attempt_at` with `attempts++` + exponential backoff

After adding a new domain, export `<domain>EventDecoders` from `packages/core/src/application/${domain}/eventDecoders.ts` and add it to both the `AllDomainEvents` type union and `defaultEventDecoderRegistry` in `application/events/registry.ts`:

```ts
type AllDomainEvents = TodoEvent | FooEvent;        // ← extend the union

export const defaultEventDecoderRegistry = {
  ...todoEventDecoders,
  ...fooEventDecoders,        // ← add the decoder
} satisfies DefaultEventDecoderRegistry;
```

`DefaultEventDecoderRegistry` is a complete map type derived from `AllDomainEvents`, and `satisfies` rejects, as a compile error, the case where you wrote only the decoder while forgetting to add the domain — and vice versa. `EventDecoderRegistry` (`Partial<DefaultEventDecoderRegistry>`) is the type for passing overrides in tests and the like, forbidding unknown event types at the syntax level. `findDecoder(registry, type)` is the one place a `string` type from a stored row or the wire meets the typed registry; the relay, the rebase and the server's `decodePushedEvent` all go through it.

### Outbox Prune

```ts
import { pruneOutbox } from "@repo/core/application/workers/outboxPrune";

await pruneOutbox(container, { retentionMs: 7 * 86_400_000 }); // retain for 7 days
```

`retentionMs` is raw milliseconds. `pruneOutbox` uses `clock.now() - retentionMs` as the cutoff and calls `outboxRepository.pruneProcessed(cutoff)`. It does not touch pending rows (`processed_at IS NULL`). It is safe to run concurrently with the relay worker.

## Error Design

| Layer | Error type | Location |
|---|---|---|
| Domain | `BusinessRuleError<FooErrorCode>` | `packages/core/src/domain/error.ts` |
| Application | `NotFoundError`, `ConflictError`, `UnauthorizedError`, `ForbiddenError`, `SystemError` | `packages/core/src/application/errors.ts` |
| Presentation | `InputValidationError` | `apps/web/app/presentation/validator.ts` |

Every error class extends the abstract base `CodedError<TCode extends string>` in `packages/core/src/lib/error.ts`. The base class owns the `code: TCode` field, a default `retryable: false` getter, and the abstract method `toSerialized()`. The base's return type is the structural `SerializedErrorBase & { kind: string }`, and each subclass narrows it via override to its own `kind`-tagged variant.

`code` is a plain string. The per-class enums are deliberately collapsed (the domain enum plus the `SerializedErrorKind` assembled in presentation cover the classification we need). `SystemErrorCode` is kept because it is used for the runtime `retryable` decision.

`BusinessRuleError<TCode extends string = never>` defaults to `never`. Allowing an unparameterized `BusinessRuleError` would widen `code` to `string` at catch time, so we force the throw side to pass the domain's literal union. `isBusinessRuleError(...)` narrows to `BusinessRuleError<string>`.

Each error class declares its own `Serialized*Error` variant in the same file (`SerializedBusinessError` in domain, `SerializedNotFoundError` etc. in application) and returns that variant from `toSerialized()`. The presentation layer's `serializedError.ts` gathers all variants and assembles the `SerializedError` discriminated union; `errorDisplay.ts` maps a `kind` to a message. Adding a new error type does not require touching `serializeError` (it just calls `toSerialized()` structurally). Only the `SerializedError` union and `SerializedErrorKind` need to be appended in the presentation layer.
