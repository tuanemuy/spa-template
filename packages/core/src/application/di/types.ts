import type { TodoRepository } from "@repo/core/domain/todo/ports/todoRepository";
import type { UnitOfWorkProvider } from "../execution/unitOfWork";
import type { Clock } from "../ports/clock";
import type { IdempotencyStore } from "../ports/idempotencyStore";
import type { IdGenerator } from "../ports/idGenerator";
import type { Logger } from "../ports/logger";
import type { OutboxRepository } from "../ports/outboxRepository";
import type { SyncMetaRepository } from "../ports/syncMetaRepository";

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
 * Browser container. One replica runs the whole pipeline in-process —
 * usecases write through the IndexedDB unit of work, the leader tab's
 * relay drains the same outbox — so it is both the request and the relay
 * container.
 *
 * `todoRepository` is the read-only handle the presentation read model
 * hydrates from (each call opens its own read transaction). Writes never
 * go through it; they stay inside `unitOfWorkProvider.run`.
 */
export type BrowserContainer = RequestContainer &
  RelayContainer &
  Readonly<{
    todoRepository: Pick<TodoRepository, "findAll">;
    syncMetaRepository: SyncMetaRepository;
  }>;
