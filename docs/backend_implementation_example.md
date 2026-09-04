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
│       ├── entity.ts
│       ├── valueObject.ts
│       ├── events.ts
│       ├── applyEvent.ts          pure event application — the conflict semantics of sync
│       ├── errorCode.ts
│       └── ports/${domain}Repository.ts
├── application/
│   ├── di/types.ts                SharedDeps + the container types (Request / Relay / Worker / Replica / Browser / SyncServer)
│   ├── di/browser.ts              createBrowserContainer — opens IndexedDB and wires the browser runtime
│   ├── di/syncServer.ts           createSyncServerContainer — wires the server over a migrated libSQL handle
│   ├── ports/
│   │   ├── clock.ts, idGenerator.ts, logger.ts
│   │   ├── outboxRepository.ts, idempotencyStore.ts, relayTrigger.ts
│   │   ├── ${domain}Reader.ts     read-only port for the presentation read model
│   │   ├── replicaUnitOfWork.ts   the replica-side transaction (todos + outbox + meta)
│   │   ├── syncMetaRepository.ts, syncStore.ts
│   │   └── __tests__/*.contract.ts  port contract suites every adapter runs
│   ├── errors.ts                  NotFound / Conflict / Unauthorized / Forbidden / SystemError + helpers
│   ├── events/buildDecoder.ts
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
│   ├── libsql/                    the sync server's store: client, schema, pendingBatch, unitOfWork, repositories/, migrations/
│   ├── http/syncGateway.ts        the client's SyncGateway over fetch + WebSocket
│   └── node/                      in-process relay trigger, in-memory queue dispatcher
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

export const Foo = {
  create: (
    params: { id: string; /* ...domain inputs... */ },
    now: Date,
  ): WithEventDrafts<ActiveFoo, FooEvent> => {
    const id = FooId.create(params.id);
    const foo: ActiveFoo = { ...params, id, version: 0, createdAt: now, updatedAt: now };
    return { entity: foo, eventDrafts: [FooEvents.created(foo.id, now)] };
  },

  complete: (
    foo: ActiveFoo,
    now: Date,
  ): WithEventDrafts<CompletedFoo, FooEvent> => {
    const next: CompletedFoo = { ...foo, status: "completed", version: foo.version + 1, updatedAt: now };
    return { entity: next, eventDrafts: [FooEvents.completed(next.id, now)] };
  },
};
```

Key points:

- represent state with a discriminated union → invalid transitions become type errors
- as with `Todo.create`, **VO construction is concentrated in the entity factory** (the application layer passes `id` as a raw string)
- take `now: Date` and the required `id` as arguments (domain never calls `new Date()` or `uuidv7()`)
- state transitions return `WithEventDrafts<TEntity, TEvent>`, handling the entity together with its **identity-less drafts**. Assigning the `EventId` is the application layer's responsibility (`attachEventIds`)
- for operations with no successor entity, such as deletion, do not put a method on the domain; the usecase emits `FooEvents.deleted(...)` directly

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

The base contract including OCC is already consolidated in `TransactionalRepository<TEntity, TId>` (`packages/core/src/domain/common/transactionalRepository.ts`). Each aggregate's port extends it and only adds the read-only queries a usecase needs:

```ts
export interface FooRepository extends TransactionalRepository<Foo, FooId> {
  findAll(): Promise<readonly Foo[]>;
}
```

What `TransactionalRepository<TEntity>` provides:

```ts
interface TransactionalRepository<TEntity, TId = string> {
  insert(entity: TEntity): Promise<void>;
  findById(id: TId): Promise<Versioned<TEntity> | null>;
  save(entity: TEntity, expectedVersion: ExpectedVersion<TEntity>): Promise<void>;
  delete(id: TId, expectedVersion: ExpectedVersion<TEntity>): Promise<void>;
}

type Versioned<T> = { readonly entity: T; readonly expectedVersion: ExpectedVersion<T> };
type ExpectedVersion<T> = number & { readonly [brand]: T };  // phantom T
```

Bind `TId` to the branded `FooId`, not the raw `string` default. The lookup key is then a value object: the usecase constructs it via `FooId.create(input.id)` at its boundary — before the lookup — so the id-format invariant is checked in one place and is no longer duplicated against the transport-layer schema. This is the same "validate at value-object construction" rule the entity factory already follows; an id and an entity are separate concerns, so the id VO is built up front while the entity is what `findById` returns once existence is confirmed. Binding `TId` also makes a foreign id (a `BarId` passed to a `Foo` repository) a type error.

OCC is enforced at the type level with the `ExpectedVersion<Foo>` token:

- only `findById` is the legitimate token-issuing point (a single `as` cast inside the adapter)
- `save` / `delete` take the token as a required argument → "writing without reading" is a type error
- `insert` is exclusively for initial persistence. Since no version exists yet, no OCC token is needed
- read-only queries a usecase needs (`findAll`) are defined separately on the concrete port
- reads that are **not** part of a usecase — what the presentation read model hydrates and re-reads from — get their own port instead (`application/ports/todoReader.ts`). Keeping them off this interface is what prevents a read without declared write intent: every `findById` here hands back an OCC token

Thanks to the phantom `T`, `ExpectedVersion<Foo>` and `ExpectedVersion<Bar>` are type-incompatible → **mixing up tokens between aggregates is a type error**. This severs the implicit connection of "the domain function bumps the version → the adapter recomputes `entity.version - 1`", giving a contract where the version observed at read time is carried straight through to the write.

When adding a new domain:

1. add one slot line to `UnitOfWorkContext` (`packages/core/src/application/execution/unitOfWork.ts`)
2. construct the repository inside each adapter's unit of work and put it in the context — `adapters/indexeddb/unitOfWork.ts` (sharing the open `readwrite` transaction) and `adapters/libsql/unitOfWork.ts` (sharing the `PendingBatch`)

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
  const id = container.idGenerator.next();

  const { entity: foo, eventDrafts } = Foo.create(
    { id, /* ...input fields... */ },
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
// for operations with "no successor entity", such as deletion, the usecase emits the event directly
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
      await fooRepository.delete(found.entity.id, found.expectedVersion);
      collectEvents([FooEvents.deleted(found.entity.id, now)]);
    },
  );
}
```

Key points:

- resolve `now` / `id` at the top of the usecase. The `EventId` is minted **by the UoW inside `collectEvents`** via `idGenerator`, so the usecase doesn't have to care
- an aggregate whose id the UI has to know *before* the write settles takes the id as input instead of minting it (`CreateTodoInput.id`). The usecase then only verifies it against the deployment's format (`idGenerator.validate`), so a malformed id is refused here rather than surfacing later as a rehydration failure. Everything downstream — the optimistic row, the outbox rows, the server — uses that same id
- there are 4 VO-construction sites: the entity factory, the lookup-key construction at the top of a mutate/delete usecase (`FooId.create(input.id)`), adapter rehydration, and the event decoder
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

// Consumer: the relay deps plus the store that deduplicates at-least-once delivery.
export type WorkerContainer = RelayContainer & Readonly<{ idempotencyStore: IdempotencyStore }>;

// Downstream sync: what applyRemoteChange / bootstrap / the downlink need.
export type ReplicaContainer = SharedDeps &
  Readonly<{ replicaUnitOfWorkProvider: ReplicaUnitOfWorkProvider; syncMetaRepository: SyncMetaRepository }>;
```

The two runtimes then compose them:

```ts
// The browser runs the whole pipeline in one process, so it is all three at once.
export type BrowserContainer = RequestContainer & RelayContainer & ReplicaContainer &
  Readonly<{ todoRepository: TodoReader }>;

// The sync server runs no usecase; it applies pushed events through the store.
export type SyncServerContainer = SharedDeps & Readonly<{ syncStore: SyncStore }>;
```

Wiring lives in `di/browser.ts` (`createBrowserContainer` — opens the workspace IndexedDB database and returns `{ container, db, close, destroy }`) and `di/syncServer.ts` (`createSyncServerContainer` — takes an already-migrated libSQL handle; the caller owns the client lifecycle and the migration step).

Pass `idGenerator` to the `UnitOfWorkProvider`. It uses it to mint the `EventId` when `collectEvents` flushes drafts to the outbox. Passing the same instance as the container's own `idGenerator` makes swapping in a fake for tests a single-point change.

The test-only `TestContainer = RequestContainer & WorkerContainer & { db }` (`application/__tests__/helpers.ts`) flattens both scopes into one fat shape so a test can co-locate a usecase call and a worker-pipeline assertion. Production code never holds that intersection; it receives one scope.

Transient lock contention such as `SQLITE_BUSY` is absorbed by the driver's busy timeout, configured on the client (`adapters/libsql/client.ts`) — a driver-level concern the application layer does not touch.

## Adapter Layer

### Repository (OCC implementation)

```ts
async save(foo: Foo): Promise<void> {
  if (foo.version === 0) {
    await this.executor.insert(foos).values({ ...foo });
    return;
  }
  const updated = await this.executor
    .update(foos)
    .set({ ...foo })
    .where(and(eq(foos.id, foo.id), eq(foos.version, foo.version - 1)))
    .returning({ id: foos.id });
  if (updated.length === 0) {
    throw new ConflictError(
      "OPTIMISTIC_LOCK_FAILURE",
      `Optimistic lock failure: ${foo.id}`,
    );
  }
}
```

Key points:

- a 0-row update → `ConflictError("OPTIMISTIC_LOCK_FAILURE")`
- DB exceptions are converted to `SystemError(DatabaseError)` by `mapDbError`
- do not use upsert (`ON CONFLICT DO UPDATE`) (because it would hide lost updates)

### Unit of Work

Two adapters implement `UnitOfWorkProvider.run(fn)`; both make the aggregate write and the outbox append one atomic unit, and both mint `EventId`s inside `collectEvents` so domain factories stay identity-less.

**IndexedDB** (`adapters/indexeddb/unitOfWork.ts`) — one `run` is one `readwrite` transaction over `todos` and `outbox`. Two IndexedDB rules shape the contract:

- a transaction auto-commits as soon as control returns to the event loop with no request in flight, so `fn` may only `await` repository calls on `ctx`. Awaiting anything else (a fetch, a timer, an unrelated promise) commits it early and every later repository call fails with a `SystemError`.
- there is no explicit commit. `run` waits for `tx.done` before resolving, so the caller sees durable state, and calls `tx.abort()` when `fn` throws so partial writes are discarded.

**libSQL** (`adapters/libsql/unitOfWork.ts`) — reads run immediately against `db`; writes accumulate on a `PendingBatch` and flush sequentially inside one interactive transaction. An OCC mismatch aborts the whole batch through the CHECK constraint on `_occ_guard` and surfaces as `ConflictError("OPTIMISTIC_LOCK_FAILURE")`. Read-your-write within the same UoW is intentionally unsupported.

There is a third, narrower provider on the replica side: `ReplicaUnitOfWorkProvider` (`application/ports/replicaUnitOfWork.ts`) spans `todos` + `outbox` + `meta` and has no OCC, because it applies what the server has already decided — write the snapshot, re-fold the aggregate's pending events on top, move the cursor, all or nothing.

There is no application-level retry on either: driver-level transient errors are absorbed below (the busy timeout), and `ConflictError` is a real outcome the caller must handle.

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

### Delivery contract (pitfalls the consumer implementation must guard against)

As stated in the CLAUDE.md key concepts, the Outbox operates with **at-least-once delivery**, and rows are **ordered by insertion and scheduled per aggregate**. Write the consumer on that premise. The "why" of the principle is in CLAUDE.md; here we expand on "what the implementation must guard against".

- **At-least-once (the same event arrives two or more times)** — the relay worker operates in the order "dispatch succeeds → update the outbox row's `processed_at`". If dispatch goes through but the process dies just before the update, the same event is re-dispatched in the next round. Write the consumer so that **processing the same event N times produces the same result**, either via `event.id`-based dedupe (a processed-id table / unique index) or a natural-key upsert. Code that assumes "trigger a side effect exactly once" (the "fire-and-forget" of external sends, billing, notifications) will duplicate the moment at-most-once breaks.
  - The `IdempotencyStore` port bundled with the template (the `processed_events` table, claimed with `INSERT OR IGNORE`) is the minimal implementation of a "processed-id table". Call `markProcessed(event.id)` before running the handler and skip the handler when it reports `alreadyProcessed: true`; `adapters/node/inMemoryQueueDispatcher.ts` is the worked example. The sync server does the same thing inline: `applyPushedEvent` checks `processed_events` inside the transaction that applies the event.
  - **Stamp first vs stamp inside handler** — the template default is stamp first (claim → handler → ack). This order is safe if you write the handler as an idempotent overwrite (a projection UPSERT, etc.) whose result is unchanged on re-run. Conversely, when you want to **roll back the side effect and the stamp together** (the one-shot kind of external send, billing, notification), wrap the handler in `UnitOfWorkProvider.run` and put `markProcessed` and the side-effect write in the same batch within that UoW.
- **Ordering, and its limits** — within one aggregate, order holds: rows are claimed in insertion order, an aggregate's rows are claimed together and never split across batches, and a head row that is backing off holds back everything behind it. So a consumer may rely on `foo.created` arriving before `foo.renamed` *for the same aggregate* — which is exactly what lets the sync server treat "no aggregate yet" as `retryable` rather than an error. Across aggregates there is no ordering at all; never write logic that assumes two aggregates' events interleave in a particular way. Even within an aggregate, at-least-once means a redelivery can revisit an earlier event, so the handler still has to be idempotent.
- **Quarantine (isolating poison rows)** — a row whose `attempts` reaches `maxAttempts` (default 5) gets `failed_at` set, and the quarantine **cascades to the aggregate's remaining unprocessed rows** — holding back the later events of a change that could not be applied is the whole point of ordering per aggregate. A partial index drops quarantined rows from `claimPending`, so a poison row does not block the hot path. Recovery is by port method, not by SQL: `requeueQuarantined(aggregateId)` re-dispatches in insertion order with a fresh budget, `discardQuarantined(aggregateId)` drops the rows. Decode failures (payload schema mismatch) ride the same path — fix the schema, requeue, and they are re-dispatched. In the browser this is a user-facing surface (`QuarantinePanel`), so keep `maxAttempts` small enough that a genuinely broken change reaches the user rather than retrying silently for hours.
- **Multi-worker safety (claim/lease)** — a row is locked within a single claim+select transaction and becomes invisible to other workers for the lease period. On worker crash, the row is re-claimable once the lease expires. Even with multiple workers running, the same row is not dispatched twice.

### Key points

- log decode / dispatch failures to the logger and reschedule `next_attempt_at` with `attempts++` + exponential backoff

After adding a new domain, export `<domain>EventDecoders` from `packages/core/src/application/${domain}/eventDecoders.ts` and add it to both the `AllDomainEvents` type union and `defaultEventDecoderRegistry` in `eventRelayWorker.ts`:

```ts
type AllDomainEvents = TodoEvent | FooEvent;        // ← extend the union

export const defaultEventDecoderRegistry = {
  ...todoEventDecoders,
  ...fooEventDecoders,        // ← add the decoder
} satisfies DefaultEventDecoderRegistry;
```

`DefaultEventDecoderRegistry` is a complete map type derived from `AllDomainEvents`, and `satisfies` rejects, as a compile error, the case where you wrote only the decoder while forgetting to add the domain — and vice versa. `EventDecoderRegistry` (`Partial<DefaultEventDecoderRegistry>`) is the type for passing overrides in tests and the like, forbidding unknown event types at the syntax level.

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
