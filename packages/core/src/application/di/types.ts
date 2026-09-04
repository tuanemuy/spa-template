import type { UnitOfWorkProvider } from "../execution/unitOfWork";
import type { Clock } from "../ports/clock";
import type { IdempotencyStore } from "../ports/idempotencyStore";
import type { IdGenerator } from "../ports/idGenerator";
import type { Logger } from "../ports/logger";
import type { OutboxRepository } from "../ports/outboxRepository";
import type { ReplicaUnitOfWorkProvider } from "../ports/replicaUnitOfWork";
import type { SyncMetaRepository } from "../ports/syncMetaRepository";
import type { SyncStore } from "../ports/syncStore";
import type { TodoReader } from "../ports/todoReader";

/**
 * Cross-cutting deterministic deps shared by every container. Held as
 * ports so domain / application code stays free of ambient time, id
 * generation, and IO sinks.
 */
export type SharedDeps = Readonly<{
  clock: Clock;
  idGenerator: IdGenerator;
  logger: Logger;
}>;

/**
 * Mutation-path container. Provided to usecases that mutate aggregates
 * (which must run inside `unitOfWorkProvider.run`).
 *
 * Intentionally does NOT carry `outboxRepository`: a usecase that needs
 * to enqueue a domain event uses the UoW's `collectEvents`, which funnels
 * through the transactional outbox write inside the unit of work — never
 * touching the repository directly.
 */
export type RequestContainer = SharedDeps &
  Readonly<{
    unitOfWorkProvider: UnitOfWorkProvider;
  }>;

/**
 * Relay-path container. Used by the outbox relay (`processOutboxEvents`)
 * and pruner (`pruneOutbox`), which read and finalize outbox rows without
 * a unit of work — no aggregate is mutated on this path.
 */
export type RelayContainer = SharedDeps &
  Readonly<{
    outboxRepository: OutboxRepository;
  }>;

/**
 * Consumer-side container: the relay deps plus the idempotency store the
 * consumer uses to deduplicate at-least-once deliveries.
 */
export type WorkerContainer = RelayContainer &
  Readonly<{
    idempotencyStore: IdempotencyStore;
  }>;

/**
 * Downstream-sync container: what `applyRemoteChange`, `bootstrap` and
 * the downlink need to take the server's changes on board. The replica
 * unit of work is the transactional path; `syncMetaRepository` is the
 * out-of-transaction read of the cursor at startup.
 */
export type ReplicaContainer = SharedDeps &
  Readonly<{
    replicaUnitOfWorkProvider: ReplicaUnitOfWorkProvider;
    syncMetaRepository: SyncMetaRepository;
  }>;

/**
 * Browser container. One replica runs the whole pipeline in-process —
 * usecases write through the IndexedDB unit of work, the leader tab's
 * relay drains the same outbox and applies what the server sends back —
 * so it is the request, relay and replica container at once.
 *
 * `todoRepository` is the read-only handle the presentation read model
 * hydrates and re-reads from (each call opens its own read transaction).
 * Writes never go through it; they stay inside `unitOfWorkProvider.run`.
 */
export type BrowserContainer = RequestContainer &
  RelayContainer &
  ReplicaContainer &
  Readonly<{
    todoRepository: TodoReader;
  }>;

/**
 * Sync-server container. The server never runs usecases: it applies
 * pushed events through `syncStore` and serves snapshots from it.
 */
export type SyncServerContainer = SharedDeps &
  Readonly<{
    syncStore: SyncStore;
  }>;
