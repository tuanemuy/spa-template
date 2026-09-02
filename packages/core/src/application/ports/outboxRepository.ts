import type { DomainEvent, EventId } from "@repo/core/domain/common/event";

// `id` stays as a raw string here: it is the at-rest wire representation
// from the outbox row, validated into `EventId` only when the worker hands
// it to a decoder (so an invalid row fails per-event, not for the batch).
// `payload` is `unknown` because the adapter has no way to prove the JSON
// it read from disk matches any shape; the decoder validates it per-row
// via zod, and a mismatch flows through the per-row failure path.
export type OutboxEntry = Readonly<{
  id: string;
  type: string;
  payload: unknown;
  occurredAt: Date;
  aggregateId: string;
  // Number of dispatch/decode failures the relay worker has already
  // recorded for this row. Used to drive backoff and quarantine decisions.
  attempts: number;
}>;

// Per-row failure update applied after a decode or dispatch error.
// `nextAttemptAt === null` means the row is quarantined — and with it
// every other unprocessed row of the same aggregate, so the aggregate's
// event order is preserved when an operator later requeues it. A non-null
// value schedules the next retry.
export type OutboxFailure = Readonly<{
  id: string;
  error: string;
  nextAttemptAt: Date | null;
}>;

// Inputs for an atomic claim-and-list cycle. `workerId` identifies the
// caller for diagnostics; `leaseMs` is the window after which an
// outstanding claim is considered abandoned (covers crashed workers
// without an explicit unclaim step).
export type ClaimPendingArgs = Readonly<{
  limit: number;
  now: Date;
  workerId: string;
  leaseMs: number;
}>;

export type FinalizeOutboxArgs = Readonly<{
  processed: readonly EventId[];
  failures: readonly OutboxFailure[];
  // Rows whose dispatch never reached the other side (sync endpoint
  // unreachable). Only the claim is released: `attempts` and
  // `nextAttemptAt` stay untouched because being offline is not a failure
  // of the row, and the next tick should retry it immediately.
  released: readonly EventId[];
  now: Date;
}>;

export type QuarantinedEntry = Readonly<{
  id: string;
  type: string;
  occurredAt: Date;
  attempts: number;
  lastError: string | null;
  failedAt: Date;
}>;

/** An aggregate whose unsynced events are held back, in insertion order. */
export type QuarantinedAggregate = Readonly<{
  aggregateId: string;
  entries: readonly QuarantinedEntry[];
}>;

export type UnprocessedCounts = Readonly<{
  /** Rows still eligible for dispatch (possibly backing off). */
  pending: number;
  /** Rows held back until an operator requeues or discards them. */
  quarantined: number;
}>;

/**
 * Transactional outbox.
 *
 * Rows are ordered by insertion (the IndexedDB adapter's auto-incremented
 * `seq`, the libSQL adapter's `(created_at, id)`), and the relay-side
 * methods treat an *aggregate* as the unit of scheduling: the events of
 * one aggregate are claimed together and never straddle a batch, a
 * backing-off or quarantined head row holds back the aggregate's later
 * rows, and quarantine cascades to the whole aggregate. This is what
 * keeps a client's events for one todo arriving at the sync server in
 * the order the user made them, even across failures.
 */
export interface OutboxRepository {
  // Must run in the same transaction as the entity changes that produced
  // them — usecases reach this only via `collectEvents`. The adapter
  // sources `createdAt` from its own `Clock` so a fake clock freezes
  // outbox timestamps without leaking the parameter through the port.
  save(events: readonly DomainEvent[]): Promise<void>;

  // Atomically claims and returns rows that are unprocessed, grouped by
  // aggregate in insertion order. An aggregate is eligible when its first
  // unprocessed row is not quarantined, is due (`nextAttemptAt`), and is
  // either unclaimed or holds an expired claim (`claimedAt <= now -
  // leaseMs`). Whole aggregates are taken until `limit` rows would be
  // exceeded; the first aggregate is always taken in full, so a batch
  // may exceed `limit` when a single aggregate has more rows than that.
  // The claim makes the rows invisible to concurrent workers until they
  // are `finalize`d or the lease lapses.
  claimPending(args: ClaimPendingArgs): Promise<readonly OutboxEntry[]>;

  // Atomically closes a relay tick: a crash mid-call cannot leave
  // failures recorded without the matching successes (or vice versa),
  // so a row whose dispatch already succeeded is never re-claimed. A
  // failure with `nextAttemptAt === null` quarantines every unprocessed
  // row of that aggregate, not just the failing one.
  finalize(args: FinalizeOutboxArgs): Promise<void>;

  pruneProcessed(olderThan: Date): Promise<{ deleted: number }>;

  /** Quarantined aggregates in insertion order of their first held row. */
  listQuarantined(): Promise<readonly QuarantinedAggregate[]>;

  // Returns the aggregate's quarantined rows to the pending state with a
  // fresh retry budget. They are re-dispatched in their original
  // insertion order on the next tick.
  requeueQuarantined(aggregateId: string): Promise<void>;

  // Drops the aggregate's quarantined rows. The local aggregate keeps the
  // changes those events described; it re-converges with the server when
  // the server's snapshot next arrives.
  discardQuarantined(aggregateId: string): Promise<void>;

  countUnprocessed(): Promise<UnprocessedCounts>;
}
