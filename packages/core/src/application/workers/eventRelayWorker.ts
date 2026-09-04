import {
  type DomainEvent,
  type EventDecoder,
  EventId,
} from "@repo/core/domain/common/event";
import type { TodoEvent } from "@repo/core/domain/todo/events";
import type { RelayContainer } from "../di/types";
import type { OutboxEntry, OutboxFailure } from "../ports/outboxRepository";
import { todoEventDecoders } from "../todo/eventDecoders";

/**
 * Per-event result of one dispatch attempt.
 *
 * - `success` — the other side accepted the event; the row is processed.
 * - `failure` — the other side refused it for now (a transient error, or
 *   the event's aggregate is not there yet). `attempts` is bumped and a
 *   backed-off retry is scheduled; past `maxAttempts` the aggregate is
 *   quarantined.
 * - `unreachable` — the request never reached the other side. The claim
 *   is released and nothing else changes, so the next tick retries
 *   immediately and being offline never eats into the retry budget.
 * - `permanent` — the other side rejected the event for good (a domain
 *   invariant, a shape the server refuses). The aggregate is quarantined
 *   regardless of `attempts`; `detail` carries whatever the dispatcher
 *   learned (for the sync relay, the server's current snapshot) to
 *   `onFinalized`.
 *
 * Outcomes may be returned in any order; rows are matched by event id. A
 * row whose id is missing from the outcomes is treated as a `failure` so
 * every claimed row reaches a terminal disposition within the tick.
 */
export type EventDispatchOutcome<TDetail = unknown> =
  | { readonly kind: "success"; readonly id: EventId }
  | {
      readonly kind: "failure";
      readonly id: EventId;
      readonly error: unknown;
    }
  | { readonly kind: "unreachable"; readonly id: EventId }
  | {
      readonly kind: "permanent";
      readonly id: EventId;
      readonly error: unknown;
      readonly detail: TDetail;
    };

// The dispatcher receives the full decoded batch of a single relay tick.
// A batched contract lets the sync relay push one aggregate's events in a
// single request while still reporting per-event outcomes, so one bad row
// does not poison the rest of the batch. Dispatchers that fail as a whole
// report the same outcome for every event.
export type EventDispatcher<TDetail = unknown> = (
  events: readonly DomainEvent[],
) => Promise<readonly EventDispatchOutcome<TDetail>[]>;

export type PermanentFailure<TDetail> = Readonly<{
  id: EventId;
  type: string;
  aggregateId: string;
  detail: TDetail;
}>;

/** What one finalized batch did to the outbox, by event id. */
export type FinalizedBatch<TDetail> = Readonly<{
  processed: readonly EventId[];
  failed: readonly EventId[];
  released: readonly EventId[];
  permanent: readonly PermanentFailure<TDetail>[];
}>;

/** Every event type the template knows how to decode. */
export type AllDomainEvents = TodoEvent;

export type DefaultEventDecoderRegistry = {
  readonly [K in AllDomainEvents["type"]]: EventDecoder<
    Extract<AllDomainEvents, { type: K }>
  >;
};

// Caller-supplied registries are scoped to the closed `AllDomainEvents` set
// so an unknown key (e.g. a typo or a stale event name) cannot slip past the
// type fence. Add a new event type to `AllDomainEvents` before registering
// its decoder.
export type EventDecoderRegistry = Partial<DefaultEventDecoderRegistry>;

export const defaultEventDecoderRegistry = {
  ...todoEventDecoders,
} satisfies DefaultEventDecoderRegistry;

export type ProcessOutboxEventsOptions<TDetail = unknown> = {
  batchSize?: number;
  decoderRegistry?: EventDecoderRegistry;
  maxAttempts?: number;
  // Returns the delay (ms) before the next retry given the failure count
  // (1-based: `attempts` after the increment). Capped internally to keep
  // the next-attempt timestamp finite.
  backoffMs?: (attempts: number) => number;
  // Identifies this worker on the rows it claims (diagnostics only).
  // Defaults to a stable id minted once per process, so a worker that
  // crashes mid-batch and restarts in the same process sees its own
  // prior claim in `claimedBy` rather than an unrelated UUID.
  workerId?: string;
  // How long a claimed row stays exclusive to this worker before another
  // worker is allowed to re-claim it (covers a crashed worker without an
  // explicit unclaim step). Should comfortably exceed the worst-case
  // dispatch latency of a single batch.
  leaseMs?: number;
  // Maximum number of consecutive batches to drain in a single call.
  // The loop terminates as soon as a batch yields zero successful
  // dispatches (no more ready rows, or every claimed row failed) or
  // this cap is reached. Set to 1 to preserve single-batch semantics.
  maxIterations?: number;
  // Called once per batch after `finalize` committed. This is where the
  // sync relay applies the server snapshots that came back with
  // `permanent` rejections. A throwing hook is logged, not propagated —
  // the outbox is already in its final state for the batch.
  onFinalized?: (batch: FinalizedBatch<TDetail>) => void | Promise<void>;
};

// Stable diagnostic id for the relay worker. Evaluated once at module
// load (i.e. per process), so successive ticks in the same process share
// the same `claimedBy` value. UUIDv4 is sufficient — this id is never
// used as a domain key, only for log correlation and lease attribution.
const RELAY_WORKER_ID = crypto.randomUUID();

export const DEFAULT_BATCH_SIZE = 100;
// `failure` outcomes are transient by definition (the other side said
// "not now"), so give them a few backed-off rounds before quarantining
// the aggregate and asking the user what to do.
export const DEFAULT_MAX_ATTEMPTS = 5;
export const DEFAULT_LEASE_MS = 5 * 60 * 1000; // 5 min
export const DEFAULT_MAX_ITERATIONS = 10;
const MAX_BACKOFF_MS = 60 * 60 * 1000; // 1h ceiling

// Exponential backoff with a 30s base and a 1h cap. `attempts` is
// 1-based (the value after the increment in `planFailure`). Schedule:
//
//   attempts | delay
//   ---------|-------
//   1        | 30s
//   2        | 60s
//   3        | 2m
//   4        | 4m
//   5        | 8m
//   6        | 16m
//   7        | 32m
//   8+       | 1h (capped)
const defaultBackoffMs = (attempts: number): number =>
  Math.min(2 ** Math.max(attempts - 1, 0) * 30_000, MAX_BACKOFF_MS);

/**
 * Decodes an at-rest outbox row into a typed domain event. Throws on an
 * unknown type or a payload the decoder rejects; callers decide whether
 * that is a per-row failure (the relay) or a row to skip (a rebase).
 */
export function decodeOutboxEntry(
  entry: OutboxEntry,
  registry: EventDecoderRegistry = defaultEventDecoderRegistry,
): AllDomainEvents {
  // `entry.type` is `string` from the at-rest row; the typed registry is
  // keyed on `AllDomainEvents["type"]`. Cast at this single lookup point so
  // unknown row types fall through to the per-row failure path instead of
  // breaking the strict caller-facing type fence.
  const decoder = (
    registry as Readonly<
      Record<string, EventDecoder<AllDomainEvents> | undefined>
    >
  )[entry.type];
  if (!decoder) {
    throw new Error(`No decoder registered for event type "${entry.type}"`);
  }
  return decoder(entry.payload, {
    id: EventId.create(entry.id),
    occurredAt: entry.occurredAt,
    aggregateId: entry.aggregateId,
  });
}

// Cap the persisted `lastError` payload. Diagnostic-only column; the
// head is by far the most useful part, and an unbounded driver-thrown
// message (e.g. a SQL statement echoed back verbatim) would otherwise
// bloat the row indefinitely across retries.
const LAST_ERROR_MAX_LENGTH = 4096;
const LAST_ERROR_TRUNCATION_SUFFIX = "…(truncated)";

function describeError(error: unknown): string {
  const raw =
    error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  if (raw.length <= LAST_ERROR_MAX_LENGTH) return raw;
  return (
    raw.slice(0, LAST_ERROR_MAX_LENGTH - LAST_ERROR_TRUNCATION_SUFFIX.length) +
    LAST_ERROR_TRUNCATION_SUFFIX
  );
}

export async function processOutboxEvents<TDetail = unknown>(
  container: RelayContainer,
  dispatch: EventDispatcher<TDetail>,
  options: ProcessOutboxEventsOptions<TDetail> = {},
): Promise<{ processed: number }> {
  const maxIterations = options.maxIterations ?? DEFAULT_MAX_ITERATIONS;
  let total = 0;
  for (let i = 0; i < maxIterations; i++) {
    const { processed } = await processOutboxBatch(
      container,
      dispatch,
      options,
    );
    total += processed;
    // Stop on an empty success count: either the outbox is drained, the
    // other side is unreachable, or every claimed row failed (in which
    // case retrying immediately would just re-claim the same rows).
    if (processed === 0) break;
  }
  return { processed: total };
}

async function processOutboxBatch<TDetail>(
  container: RelayContainer,
  dispatch: EventDispatcher<TDetail>,
  options: ProcessOutboxEventsOptions<TDetail>,
): Promise<{ processed: number }> {
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  const registry = options.decoderRegistry ?? defaultEventDecoderRegistry;
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const backoffMs = options.backoffMs ?? defaultBackoffMs;
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  const { logger, clock, outboxRepository } = container;
  const workerId = options.workerId ?? RELAY_WORKER_ID;

  const now = clock.now();
  const entries = await outboxRepository.claimPending({
    limit: batchSize,
    now,
    workerId,
    leaseMs,
  });
  if (entries.length === 0) return { processed: 0 };

  const failures: OutboxFailure[] = [];
  const failed: EventId[] = [];
  const released: EventId[] = [];
  const permanent: PermanentFailure<TDetail>[] = [];

  const planFailure = (entry: OutboxEntry, error: unknown): OutboxFailure => {
    const nextAttempts = entry.attempts + 1;
    const message = describeError(error);
    if (nextAttempts >= maxAttempts) {
      logger.error(
        `[outbox] quarantining event ${entry.id} (${entry.type}) after ${nextAttempts} attempts`,
        {
          eventId: entry.id,
          eventType: entry.type,
          aggregateId: entry.aggregateId,
          attempts: nextAttempts,
          cause: error,
        },
      );
      return { id: entry.id, error: message, nextAttemptAt: null };
    }
    const delay = backoffMs(nextAttempts);
    return {
      id: entry.id,
      error: message,
      nextAttemptAt: new Date(now.getTime() + delay),
    };
  };

  const recordFailure = (entry: OutboxEntry, error: unknown): void => {
    failures.push(planFailure(entry, error));
    failed.push(EventId.create(entry.id));
  };

  type DecodedRow = {
    readonly id: EventId;
    readonly entry: OutboxEntry;
    readonly event: DomainEvent;
  };

  const decoded: DecodedRow[] = [];
  for (const entry of entries) {
    try {
      const event = decodeOutboxEntry(entry, registry);
      decoded.push({ id: event.id, entry, event });
    } catch (error) {
      logger.error(
        `[outbox] decode failed for event ${entry.id} (${entry.type})`,
        { eventId: entry.id, eventType: entry.type, cause: error },
      );
      recordFailure(entry, error);
    }
  }

  const dispatchedIds: EventId[] = [];
  if (decoded.length > 0) {
    const events = decoded.map((row) => row.event);
    const rowsById = new Map(decoded.map((row) => [row.id, row] as const));
    let outcomes: readonly EventDispatchOutcome<TDetail>[];
    try {
      outcomes = await dispatch(events);
    } catch (error) {
      // Contract is "return outcomes, do not throw". A throwing dispatcher
      // is treated as a batch-wide failure so claimed rows still get their
      // attempts bumped and a retry scheduled.
      outcomes = decoded.map((row) => ({
        kind: "failure" as const,
        id: row.id,
        error,
      }));
    }

    const seen = new Set<EventId>();
    for (const outcome of outcomes) {
      const row = rowsById.get(outcome.id);
      if (!row) continue;
      seen.add(outcome.id);
      switch (outcome.kind) {
        case "success":
          dispatchedIds.push(outcome.id);
          break;
        case "unreachable":
          released.push(outcome.id);
          break;
        case "failure":
          logger.error(
            `[outbox] dispatch failed for event ${row.event.id} (${row.event.type})`,
            {
              eventId: row.event.id,
              eventType: row.event.type,
              cause: outcome.error,
            },
          );
          recordFailure(row.entry, outcome.error);
          break;
        case "permanent":
          logger.error(
            `[outbox] event ${row.event.id} (${row.event.type}) rejected permanently, quarantining aggregate ${row.entry.aggregateId}`,
            {
              eventId: row.event.id,
              eventType: row.event.type,
              aggregateId: row.entry.aggregateId,
              cause: outcome.error,
            },
          );
          failures.push({
            id: row.entry.id,
            error: describeError(outcome.error),
            nextAttemptAt: null,
          });
          permanent.push({
            id: row.id,
            type: row.entry.type,
            aggregateId: row.entry.aggregateId,
            detail: outcome.detail,
          });
          break;
      }
    }

    for (const row of decoded) {
      if (seen.has(row.id)) continue;
      const error = new Error(
        `dispatcher returned no outcome for event ${row.id}`,
      );
      logger.error(
        `[outbox] dispatcher returned no outcome for event ${row.event.id} (${row.event.type})`,
        { eventId: row.event.id, eventType: row.event.type },
      );
      recordFailure(row.entry, error);
    }

    if (released.length > 0) {
      logger.info(
        `[outbox] sync endpoint unreachable, released ${released.length} claim(s)`,
        { released: released.length },
      );
    }
  }

  await outboxRepository.finalize({
    processed: dispatchedIds,
    failures,
    released,
    now,
  });

  if (options.onFinalized !== undefined) {
    try {
      await options.onFinalized({
        processed: dispatchedIds,
        failed,
        released,
        permanent,
      });
    } catch (cause) {
      logger.error("[outbox] onFinalized hook threw", { cause });
    }
  }

  return { processed: dispatchedIds.length };
}
