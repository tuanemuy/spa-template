import { SystemError, SystemErrorCode } from "@repo/core/application/errors";
import type { Clock } from "@repo/core/application/ports/clock";
import type { IdGenerator } from "@repo/core/application/ports/idGenerator";
import type {
  ClaimPendingArgs,
  FinalizeOutboxArgs,
  OutboxEntry,
  OutboxRepository,
  QuarantinedAggregate,
  QuarantinedEntry,
  UnprocessedCounts,
} from "@repo/core/application/ports/outboxRepository";
import type { DomainEvent } from "@repo/core/domain/common/event";
import {
  and,
  asc,
  count,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  sql,
} from "drizzle-orm";
import type { Database } from "../client";
import type { PendingBatch } from "../pendingBatch";
import { outboxEvents } from "../schema";
import { withWriteLock } from "../writeLock";
import { mapDbError } from "./helpers";

const unprocessed = isNull(outboxEvents.processedAt);
const quarantined = and(unprocessed, isNotNull(outboxEvents.failedAt));
const insertionOrder = [asc(outboxEvents.createdAt), asc(outboxEvents.id)];
const unclaimed = { claimedAt: null, claimedBy: null } as const;

/**
 * libSQL `OutboxRepository`. UoW mode (`save`) requires a `PendingBatch`;
 * relay mode (everything else) runs each call as its own statement or
 * interactive transaction under the process-wide write lock.
 *
 * Insertion order is `(created_at, id)`: `created_at` comes from the
 * application clock and `id` is a UUIDv7, so rows written by one unit of
 * work sort in the order their events were collected.
 */
export class LibsqlOutboxRepository implements OutboxRepository {
  constructor(
    private readonly db: Database,
    private readonly idGenerator: IdGenerator,
    private readonly clock: Clock,
    private readonly pending: PendingBatch | null = null,
  ) {}

  async save(events: readonly DomainEvent[]): Promise<void> {
    if (events.length === 0) return;
    if (this.pending === null) {
      throw new Error(
        "LibsqlOutboxRepository.save() called without a PendingBatch — outbox writes must occur inside a UoW",
      );
    }
    const now = this.clock.now();
    const rows = events.map((event) => ({
      id: event.id,
      eventType: event.type,
      aggregateId: event.aggregateId,
      payload: event.payload,
      occurredAt: event.occurredAt,
      createdAt: now,
    }));
    this.pending.add((tx) => tx.insert(outboxEvents).values(rows));
  }

  async claimPending(args: ClaimPendingArgs): Promise<readonly OutboxEntry[]> {
    const { limit, now, workerId, leaseMs } = args;
    const claimCutoff = new Date(now.getTime() - leaseMs);
    return mapDbError("Failed to claim pending outbox events", async () => {
      const rows = await withWriteLock(this.db, () =>
        this.db.transaction(async (tx) => {
          // Aggregate eligibility is decided by the head row, which needs
          // the whole unprocessed slice in order; the slice is small (the
          // outbox is pruned continuously) and the transaction plus the
          // write lock keep the select-then-update atomic.
          const candidates = await tx
            .select({
              id: outboxEvents.id,
              aggregateId: outboxEvents.aggregateId,
              failedAt: outboxEvents.failedAt,
              nextAttemptAt: outboxEvents.nextAttemptAt,
              claimedAt: outboxEvents.claimedAt,
            })
            .from(outboxEvents)
            .where(unprocessed)
            .orderBy(...insertionOrder);

          type Group = { eligible: boolean; ids: string[] };
          const groups = new Map<string, Group>();
          for (const row of candidates) {
            let group = groups.get(row.aggregateId);
            if (group === undefined) {
              group = {
                eligible:
                  row.failedAt === null &&
                  (row.nextAttemptAt === null || row.nextAttemptAt <= now) &&
                  (row.claimedAt === null || row.claimedAt <= claimCutoff),
                ids: [],
              };
              groups.set(row.aggregateId, group);
            }
            if (group.eligible) group.ids.push(row.id);
          }

          const claimedIds: string[] = [];
          for (const group of groups.values()) {
            if (!group.eligible) continue;
            if (
              claimedIds.length > 0 &&
              claimedIds.length + group.ids.length > limit
            ) {
              break;
            }
            claimedIds.push(...group.ids);
          }
          if (claimedIds.length === 0) return [];

          return tx
            .update(outboxEvents)
            .set({ claimedAt: now, claimedBy: workerId })
            .where(inArray(outboxEvents.id, claimedIds))
            .returning({
              id: outboxEvents.id,
              eventType: outboxEvents.eventType,
              aggregateId: outboxEvents.aggregateId,
              payload: outboxEvents.payload,
              occurredAt: outboxEvents.occurredAt,
              createdAt: outboxEvents.createdAt,
              attempts: outboxEvents.attempts,
            });
        }),
      );

      // RETURNING does not preserve ORDER BY.
      const sorted = [...rows].sort((a, b) => {
        const byCreated = a.createdAt.getTime() - b.createdAt.getTime();
        if (byCreated !== 0) return byCreated;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
      return sorted.map((row) => {
        if (!this.idGenerator.validate(row.id)) {
          throw new SystemError(
            SystemErrorCode.DataIntegrityError,
            `Stored outbox event has malformed id: ${row.id}`,
          );
        }
        return {
          id: row.id,
          type: row.eventType,
          payload: row.payload,
          occurredAt: row.occurredAt,
          aggregateId: row.aggregateId,
          attempts: row.attempts,
        };
      });
    });
  }

  async finalize(args: FinalizeOutboxArgs): Promise<void> {
    const { processed, failures, released, now } = args;
    if (
      processed.length === 0 &&
      failures.length === 0 &&
      released.length === 0
    ) {
      return;
    }
    await mapDbError("Failed to finalize outbox events", async () => {
      // Interactive transaction so a crash mid-call cannot leave
      // failures recorded without their matching successes.
      await withWriteLock(this.db, () =>
        this.db.transaction(async (tx) => {
          if (processed.length > 0) {
            await tx
              .update(outboxEvents)
              .set({ processedAt: now, ...unclaimed })
              .where(and(inArray(outboxEvents.id, processed), unprocessed));
          }
          if (released.length > 0) {
            await tx
              .update(outboxEvents)
              .set(unclaimed)
              .where(and(inArray(outboxEvents.id, released), unprocessed));
          }
          for (const failure of failures) {
            const target = and(
              eq(outboxEvents.id, failure.id),
              unprocessed,
              isNull(outboxEvents.failedAt),
            );
            if (failure.nextAttemptAt !== null) {
              await tx
                .update(outboxEvents)
                .set({
                  attempts: sql`${outboxEvents.attempts} + 1`,
                  lastError: failure.error,
                  nextAttemptAt: failure.nextAttemptAt,
                  ...unclaimed,
                })
                .where(target);
              continue;
            }
            const [failing] = await tx
              .update(outboxEvents)
              .set({
                attempts: sql`${outboxEvents.attempts} + 1`,
                lastError: failure.error,
                nextAttemptAt: null,
                failedAt: now,
                ...unclaimed,
              })
              .where(target)
              .returning({ aggregateId: outboxEvents.aggregateId });
            if (failing === undefined) continue;
            // Cascade to the aggregate's other unprocessed rows so a later
            // requeue replays them in order.
            await tx
              .update(outboxEvents)
              .set({ nextAttemptAt: null, failedAt: now, ...unclaimed })
              .where(
                and(
                  eq(outboxEvents.aggregateId, failing.aggregateId),
                  unprocessed,
                  isNull(outboxEvents.failedAt),
                ),
              );
          }
        }),
      );
    });
  }

  async pruneProcessed(olderThan: Date): Promise<{ deleted: number }> {
    return mapDbError("Failed to prune processed outbox events", async () => {
      const rows = await withWriteLock(this.db, () =>
        this.db
          .delete(outboxEvents)
          .where(
            and(
              isNotNull(outboxEvents.processedAt),
              lt(outboxEvents.processedAt, olderThan),
            ),
          )
          .returning({ id: outboxEvents.id }),
      );
      return { deleted: rows.length };
    });
  }

  async listQuarantined(): Promise<readonly QuarantinedAggregate[]> {
    return mapDbError("Failed to list quarantined outbox events", async () => {
      const rows = await this.db
        .select({
          id: outboxEvents.id,
          eventType: outboxEvents.eventType,
          aggregateId: outboxEvents.aggregateId,
          occurredAt: outboxEvents.occurredAt,
          attempts: outboxEvents.attempts,
          lastError: outboxEvents.lastError,
          failedAt: outboxEvents.failedAt,
        })
        .from(outboxEvents)
        .where(quarantined)
        .orderBy(...insertionOrder);

      const groups = new Map<string, QuarantinedEntry[]>();
      for (const row of rows) {
        if (row.failedAt === null) continue;
        const entries = groups.get(row.aggregateId) ?? [];
        entries.push({
          id: row.id,
          type: row.eventType,
          occurredAt: row.occurredAt,
          attempts: row.attempts,
          lastError: row.lastError,
          failedAt: row.failedAt,
        });
        groups.set(row.aggregateId, entries);
      }
      return [...groups.entries()].map(([aggregateId, entries]) => ({
        aggregateId,
        entries,
      }));
    });
  }

  async requeueQuarantined(aggregateId: string): Promise<void> {
    await mapDbError("Failed to requeue quarantined events", async () => {
      await withWriteLock(this.db, () =>
        this.db
          .update(outboxEvents)
          .set({
            attempts: 0,
            lastError: null,
            nextAttemptAt: null,
            failedAt: null,
            ...unclaimed,
          })
          .where(and(eq(outboxEvents.aggregateId, aggregateId), quarantined)),
      );
    });
  }

  async discardQuarantined(aggregateId: string): Promise<void> {
    await mapDbError("Failed to discard quarantined events", async () => {
      await withWriteLock(this.db, () =>
        this.db
          .delete(outboxEvents)
          .where(and(eq(outboxEvents.aggregateId, aggregateId), quarantined)),
      );
    });
  }

  async countUnprocessed(): Promise<UnprocessedCounts> {
    return mapDbError("Failed to count unprocessed outbox events", async () => {
      const [row] = await this.db
        .select({
          pending: count(
            sql`CASE WHEN ${outboxEvents.failedAt} IS NULL THEN 1 END`,
          ),
          quarantined: count(outboxEvents.failedAt),
        })
        .from(outboxEvents)
        .where(unprocessed);
      return { pending: row?.pending ?? 0, quarantined: row?.quarantined ?? 0 };
    });
  }
}
