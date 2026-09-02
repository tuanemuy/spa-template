import { SystemError, SystemErrorCode } from "@repo/core/application/errors";
import type { Clock } from "@repo/core/application/ports/clock";
import type { IdGenerator } from "@repo/core/application/ports/idGenerator";
import type {
  ClaimPendingArgs,
  FinalizeOutboxArgs,
  OutboxEntry,
  OutboxRepository,
} from "@repo/core/application/ports/outboxRepository";
import type { DomainEvent } from "@repo/core/domain/common/event";
import type { IDBPObjectStore } from "idb";
import type { IndexedDbDatabase } from "./client";
import { mapIdbError, parseRow } from "./helpers";
import {
  type AppDbSchema,
  type OutboxRow,
  type OutboxRowInsert,
  outboxRowSchema,
  type StoreName,
} from "./schema";

type OutboxWriteStore = IDBPObjectStore<
  AppDbSchema,
  readonly StoreName[],
  "outbox",
  "readwrite"
>;

function parseOutboxRow(raw: unknown): OutboxRow {
  return parseRow((r) => outboxRowSchema.safeParse(r), raw, "outbox row");
}

function isDue(row: OutboxRow, now: number): boolean {
  return row.nextAttemptAt === null || row.nextAttemptAt <= now;
}

function isClaimable(row: OutboxRow, claimCutoff: number): boolean {
  return row.claimedAt === null || row.claimedAt <= claimCutoff;
}

/**
 * IndexedDB `OutboxRepository`. UoW mode (`save`) writes through the
 * unit of work's transaction store; relay mode (`claimPending` /
 * `finalize` / `pruneProcessed`) opens its own `readwrite` transaction
 * per call.
 *
 * Rows are keyed by an auto-incremented `seq`, so a cursor walk over the
 * store is exactly insertion order — the ordering guarantee the sync
 * relay relies on to push one aggregate's events in the order the user
 * made them.
 */
export class IndexedDbOutboxRepository implements OutboxRepository {
  constructor(
    private readonly db: IndexedDbDatabase,
    private readonly clock: Clock,
    private readonly idGenerator: IdGenerator,
    private readonly store: OutboxWriteStore | null = null,
  ) {}

  async save(events: readonly DomainEvent[]): Promise<void> {
    if (events.length === 0) return;
    const store = this.store;
    if (store === null) {
      throw new Error(
        "IndexedDbOutboxRepository.save() called without a transaction store — outbox writes must occur inside a UoW",
      );
    }
    await mapIdbError("Failed to append outbox events", async () => {
      const now = this.clock.now().getTime();
      for (const event of events) {
        const row: OutboxRowInsert = {
          id: event.id,
          type: event.type,
          aggregateId: event.aggregateId,
          payload: event.payload,
          occurredAt: event.occurredAt.getTime(),
          createdAt: now,
          processedAt: null,
          attempts: 0,
          lastError: null,
          nextAttemptAt: null,
          failedAt: null,
          claimedAt: null,
          claimedBy: null,
        };
        await store.add(row);
      }
    });
  }

  claimPending(args: ClaimPendingArgs): Promise<readonly OutboxEntry[]> {
    const { limit, workerId, leaseMs } = args;
    const now = args.now.getTime();
    const claimCutoff = now - leaseMs;
    return mapIdbError("Failed to claim pending outbox events", async () => {
      const tx = this.db.transaction("outbox", "readwrite");
      const claimed: OutboxRow[] = [];
      let cursor = await tx.store.openCursor();
      while (cursor !== null && claimed.length < limit) {
        const row = parseOutboxRow(cursor.value);
        if (
          row.processedAt === null &&
          row.failedAt === null &&
          isDue(row, now) &&
          isClaimable(row, claimCutoff)
        ) {
          const next: OutboxRow = {
            ...row,
            claimedAt: now,
            claimedBy: workerId,
          };
          await cursor.update(next);
          claimed.push(next);
        }
        cursor = await cursor.continue();
      }
      await tx.done;

      return claimed.map((row) => {
        if (!this.idGenerator.validate(row.id)) {
          throw new SystemError(
            SystemErrorCode.DataIntegrityError,
            `Stored outbox event has malformed id: ${row.id}`,
          );
        }
        return {
          id: row.id,
          type: row.type,
          payload: row.payload,
          occurredAt: new Date(row.occurredAt),
          aggregateId: row.aggregateId,
          attempts: row.attempts,
        };
      });
    });
  }

  finalize(args: FinalizeOutboxArgs): Promise<void> {
    const { processed, failures } = args;
    const now = args.now.getTime();
    if (processed.length === 0 && failures.length === 0) {
      return Promise.resolve();
    }
    return mapIdbError("Failed to finalize outbox events", async () => {
      const tx = this.db.transaction("outbox", "readwrite");
      const byEventId = tx.store.index("byEventId");

      for (const id of processed) {
        const raw = await byEventId.get(id);
        if (raw === undefined) continue;
        const row = parseOutboxRow(raw);
        if (row.processedAt !== null) continue;
        await tx.store.put({
          ...row,
          processedAt: now,
          claimedAt: null,
          claimedBy: null,
        });
      }

      for (const failure of failures) {
        const raw = await byEventId.get(failure.id);
        if (raw === undefined) continue;
        const row = parseOutboxRow(raw);
        if (row.processedAt !== null || row.failedAt !== null) continue;
        const nextAttemptAt =
          failure.nextAttemptAt === null
            ? null
            : failure.nextAttemptAt.getTime();
        await tx.store.put({
          ...row,
          attempts: row.attempts + 1,
          lastError: failure.error,
          nextAttemptAt,
          failedAt: nextAttemptAt === null ? now : null,
          claimedAt: null,
          claimedBy: null,
        });
      }

      await tx.done;
    });
  }

  pruneProcessed(olderThan: Date): Promise<{ deleted: number }> {
    const cutoff = olderThan.getTime();
    return mapIdbError("Failed to prune processed outbox events", async () => {
      const tx = this.db.transaction("outbox", "readwrite");
      let deleted = 0;
      let cursor = await tx.store.openCursor();
      while (cursor !== null) {
        const row = parseOutboxRow(cursor.value);
        if (row.processedAt !== null && row.processedAt < cutoff) {
          await cursor.delete();
          deleted += 1;
        }
        cursor = await cursor.continue();
      }
      await tx.done;
      return { deleted };
    });
  }
}
