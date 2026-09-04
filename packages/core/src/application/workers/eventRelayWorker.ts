import { type DomainEvent, EventId } from "@repo/core/domain/common/event";
import type { RelayContainer } from "../di/types";
import {
  decodeOutboxEntry,
  defaultEventDecoderRegistry,
  type EventDecoderRegistry,
} from "../events/registry";
import type { Logger } from "../ports/logger";
import type {
  FinalizeOutboxArgs,
  OutboxEntry,
  OutboxFailure,
} from "../ports/outboxRepository";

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

/**
 * One tick, in four steps: claim, decode, dispatch, finalize. The middle
 * two are folded into a list of per-row dispositions by pure functions
 * (`reconcile`, `planFinalize`), so the only I/O is the claim at the
 * start, the dispatch in the middle and the finalize at the end.
 */
async function processOutboxBatch<TDetail>(
  container: RelayContainer,
  dispatch: EventDispatcher<TDetail>,
  options: ProcessOutboxEventsOptions<TDetail>,
): Promise<{ processed: number }> {
  const { logger, clock, outboxRepository } = container;
  const now = clock.now();

  const entries = await outboxRepository.claimPending({
    limit: options.batchSize ?? DEFAULT_BATCH_SIZE,
    now,
    workerId: options.workerId ?? RELAY_WORKER_ID,
    leaseMs: options.leaseMs ?? DEFAULT_LEASE_MS,
  });
  if (entries.length === 0) return { processed: 0 };

  const { decoded, undecodable } = decodeEntries(
    entries,
    options.decoderRegistry ?? defaultEventDecoderRegistry,
  );
  const outcomes =
    decoded.length === 0 ? [] : await dispatchBatch(dispatch, decoded);
  const dispositions = [...undecodable, ...reconcile(decoded, outcomes)];

  const plan = planFinalize(dispositions, {
    now,
    maxAttempts: options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
    backoffMs: options.backoffMs ?? defaultBackoffMs,
  });
  report(logger, dispositions, plan.quarantined);

  await outboxRepository.finalize(plan.finalize);

  if (options.onFinalized !== undefined) {
    try {
      await options.onFinalized(plan.batch);
    } catch (cause) {
      logger.error("[outbox] onFinalized hook threw", { cause });
    }
  }

  return { processed: plan.batch.processed.length };
}

type DecodedRow = Readonly<{ entry: OutboxEntry; event: DomainEvent }>;

/** What one claimed row ended up as once the tick is over. */
type Disposition<TDetail> =
  | { readonly kind: "processed"; readonly entry: OutboxEntry }
  | {
      readonly kind: "failed";
      readonly entry: OutboxEntry;
      readonly error: unknown;
    }
  | { readonly kind: "released"; readonly entry: OutboxEntry }
  | {
      readonly kind: "permanent";
      readonly entry: OutboxEntry;
      readonly error: unknown;
      readonly detail: TDetail;
    };

function decodeEntries(
  entries: readonly OutboxEntry[],
  registry: EventDecoderRegistry,
): {
  decoded: readonly DecodedRow[];
  undecodable: readonly Disposition<never>[];
} {
  const decoded: DecodedRow[] = [];
  const undecodable: Disposition<never>[] = [];
  for (const entry of entries) {
    try {
      decoded.push({ entry, event: decodeOutboxEntry(entry, registry) });
    } catch (error) {
      undecodable.push({ kind: "failed", entry, error });
    }
  }
  return { decoded, undecodable };
}

// Contract is "return outcomes, do not throw". A throwing dispatcher is
// treated as a batch-wide failure so claimed rows still get their
// attempts bumped and a retry scheduled.
async function dispatchBatch<TDetail>(
  dispatch: EventDispatcher<TDetail>,
  decoded: readonly DecodedRow[],
): Promise<readonly EventDispatchOutcome<TDetail>[]> {
  try {
    return await dispatch(decoded.map((row) => row.event));
  } catch (error) {
    return decoded.map((row) => ({
      kind: "failure",
      id: row.event.id,
      error,
    }));
  }
}

/**
 * Matches outcomes to the rows that were dispatched, by event id. Pure:
 * an outcome for an unknown id is ignored, a row without an outcome is a
 * failure, so every dispatched row comes back with exactly one
 * disposition.
 */
export function reconcile<TDetail>(
  decoded: readonly DecodedRow[],
  outcomes: readonly EventDispatchOutcome<TDetail>[],
): readonly Disposition<TDetail>[] {
  const byId = new Map(outcomes.map((outcome) => [outcome.id, outcome]));
  return decoded.map(({ entry, event }) =>
    dispositionOf(entry, byId.get(event.id)),
  );
}

function dispositionOf<TDetail>(
  entry: OutboxEntry,
  outcome: EventDispatchOutcome<TDetail> | undefined,
): Disposition<TDetail> {
  if (outcome === undefined) {
    return {
      kind: "failed",
      entry,
      error: new Error(`dispatcher returned no outcome for event ${entry.id}`),
    };
  }
  switch (outcome.kind) {
    case "success":
      return { kind: "processed", entry };
    case "unreachable":
      return { kind: "released", entry };
    case "failure":
      return { kind: "failed", entry, error: outcome.error };
    case "permanent":
      return {
        kind: "permanent",
        entry,
        error: outcome.error,
        detail: outcome.detail,
      };
  }
}

type FinalizePolicy = Readonly<{
  now: Date;
  maxAttempts: number;
  backoffMs: (attempts: number) => number;
}>;

type FinalizePlan<TDetail> = Readonly<{
  finalize: FinalizeOutboxArgs;
  batch: FinalizedBatch<TDetail>;
  /** Rows whose failure crossed `maxAttempts` this tick. */
  quarantined: readonly OutboxEntry[];
}>;

/**
 * Turns dispositions into what `finalize` writes and what `onFinalized`
 * is told. Pure: the retry schedule is a function of the row's `attempts`
 * and the policy, nothing else.
 */
export function planFinalize<TDetail>(
  dispositions: readonly Disposition<TDetail>[],
  policy: FinalizePolicy,
): FinalizePlan<TDetail> {
  const processed: EventId[] = [];
  const failed: EventId[] = [];
  const released: EventId[] = [];
  const permanent: PermanentFailure<TDetail>[] = [];
  const failures: OutboxFailure[] = [];
  const quarantined: OutboxEntry[] = [];

  for (const disposition of dispositions) {
    const { entry } = disposition;
    const id = EventId.create(entry.id);
    switch (disposition.kind) {
      case "processed":
        processed.push(id);
        break;
      case "released":
        released.push(id);
        break;
      case "failed": {
        const failure = planFailure(entry, disposition.error, policy);
        failures.push(failure);
        failed.push(id);
        if (failure.nextAttemptAt === null) quarantined.push(entry);
        break;
      }
      case "permanent":
        failures.push({
          id: entry.id,
          error: describeError(disposition.error),
          nextAttemptAt: null,
        });
        permanent.push({
          id,
          type: entry.type,
          aggregateId: entry.aggregateId,
          detail: disposition.detail,
        });
        break;
    }
  }

  return {
    finalize: { processed, failures, released, now: policy.now },
    batch: { processed, failed, released, permanent },
    quarantined,
  };
}

function planFailure(
  entry: OutboxEntry,
  error: unknown,
  policy: FinalizePolicy,
): OutboxFailure {
  const nextAttempts = entry.attempts + 1;
  const message = describeError(error);
  if (nextAttempts >= policy.maxAttempts) {
    return { id: entry.id, error: message, nextAttemptAt: null };
  }
  return {
    id: entry.id,
    error: message,
    nextAttemptAt: new Date(
      policy.now.getTime() + policy.backoffMs(nextAttempts),
    ),
  };
}

function report<TDetail>(
  logger: Logger,
  dispositions: readonly Disposition<TDetail>[],
  quarantined: readonly OutboxEntry[],
): void {
  let releasedCount = 0;
  for (const disposition of dispositions) {
    const { entry } = disposition;
    const meta = {
      eventId: entry.id,
      eventType: entry.type,
      aggregateId: entry.aggregateId,
    };
    switch (disposition.kind) {
      case "processed":
        break;
      case "released":
        releasedCount += 1;
        break;
      case "failed":
        logger.error(
          `[outbox] dispatch or decode failed for event ${entry.id} (${entry.type})`,
          { ...meta, cause: disposition.error },
        );
        break;
      case "permanent":
        logger.error(
          `[outbox] event ${entry.id} (${entry.type}) rejected permanently, quarantining aggregate ${entry.aggregateId}`,
          { ...meta, cause: disposition.error },
        );
        break;
    }
  }
  for (const entry of quarantined) {
    logger.error(
      `[outbox] quarantining event ${entry.id} (${entry.type}) after ${entry.attempts + 1} attempts`,
      {
        eventId: entry.id,
        eventType: entry.type,
        aggregateId: entry.aggregateId,
        attempts: entry.attempts + 1,
      },
    );
  }
  if (releasedCount > 0) {
    logger.info(
      `[outbox] sync endpoint unreachable, released ${releasedCount} claim(s)`,
      { released: releasedCount },
    );
  }
}
