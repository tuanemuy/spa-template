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
import type { IDBPObjectStore, IDBPTransaction } from "idb";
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

export function parseOutboxRow(raw: unknown): OutboxRow {
  return parseRow((r) => outboxRowSchema.safeParse(r), raw, "outbox row");
}

function isDue(row: OutboxRow, now: number): boolean {
  return row.nextAttemptAt === null || row.nextAttemptAt <= now;
}

function isClaimable(row: OutboxRow, claimCutoff: number): boolean {
  return row.claimedAt === null || row.claimedAt <= claimCutoff;
}

export function isUnprocessed(row: OutboxRow): boolean {
  return row.processedAt === null;
}

function isQuarantined(row: OutboxRow): boolean {
  return row.processedAt === null && row.failedAt !== null;
}

const unclaimed = { claimedAt: null, claimedBy: null } as const;

/** Row → port entry, verifying the stored id format on the way out. */
export function toOutboxEntry(
  row: OutboxRow,
  idGenerator: IdGenerator,
): OutboxEntry {
  if (!idGenerator.validate(row.id)) {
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
}

/**
 * IndexedDB `OutboxRepository`. UoW mode (`save`) writes through the
 * unit of work's transaction store; relay mode (everything else) opens
 * its own `readwrite` transaction per call.
 *
 * Rows are keyed by an auto-incremented `seq`, so a cursor walk over the
 * store is exactly insertion order — the ordering the aggregate-level
 * scheduling in the port contract is defined against. Every relay-side
 * method is a single cursor walk (or an index lookup) inside one
 * transaction; the outbox is pruned continuously, so the walks stay
 * short.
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

      // One walk groups unprocessed rows by aggregate in head order; the
      // head row alone decides whether the aggregate is eligible, so a
      // backing-off or quarantined head holds back everything behind it.
      type Group = { eligible: boolean; rows: OutboxRow[] };
      const groups = new Map<string, Group>();
      await walk(tx, (row) => {
        if (!isUnprocessed(row)) return;
        let group = groups.get(row.aggregateId);
        if (group === undefined) {
          group = {
            eligible:
              row.failedAt === null &&
              isDue(row, now) &&
              isClaimable(row, claimCutoff),
            rows: [],
          };
          groups.set(row.aggregateId, group);
        }
        if (group.eligible) group.rows.push(row);
      });

      const claimed: OutboxRow[] = [];
      for (const group of groups.values()) {
        if (!group.eligible) continue;
        if (claimed.length > 0 && claimed.length + group.rows.length > limit) {
          break;
        }
        for (const row of group.rows) {
          claimed.push({ ...row, claimedAt: now, claimedBy: workerId });
        }
      }
      for (const row of claimed) {
        await tx.store.put(row);
      }
      await tx.done;

      return claimed.map((row) => toOutboxEntry(row, this.idGenerator));
    });
  }

  finalize(args: FinalizeOutboxArgs): Promise<void> {
    const { processed, failures, released } = args;
    const now = args.now.getTime();
    if (
      processed.length === 0 &&
      failures.length === 0 &&
      released.length === 0
    ) {
      return Promise.resolve();
    }
    return mapIdbError("Failed to finalize outbox events", async () => {
      const tx = this.db.transaction("outbox", "readwrite");
      const byEventId = tx.store.index("byEventId");
      const byAggregateId = tx.store.index("byAggregateId");

      for (const id of processed) {
        const raw = await byEventId.get(id);
        if (raw === undefined) continue;
        const row = parseOutboxRow(raw);
        if (row.processedAt !== null) continue;
        await tx.store.put({ ...row, processedAt: now, ...unclaimed });
      }

      for (const id of released) {
        const raw = await byEventId.get(id);
        if (raw === undefined) continue;
        const row = parseOutboxRow(raw);
        if (!isUnprocessed(row)) continue;
        await tx.store.put({ ...row, ...unclaimed });
      }

      for (const failure of failures) {
        const raw = await byEventId.get(failure.id);
        if (raw === undefined) continue;
        const row = parseOutboxRow(raw);
        if (row.processedAt !== null || row.failedAt !== null) continue;

        if (failure.nextAttemptAt !== null) {
          await tx.store.put({
            ...row,
            attempts: row.attempts + 1,
            lastError: failure.error,
            nextAttemptAt: failure.nextAttemptAt.getTime(),
            ...unclaimed,
          });
          continue;
        }

        // Quarantine cascades to the aggregate so that a later requeue
        // replays its events in the original order.
        const siblings = await byAggregateId.getAll(row.aggregateId);
        for (const rawSibling of siblings) {
          const sibling = parseOutboxRow(rawSibling);
          if (sibling.processedAt !== null || sibling.failedAt !== null) {
            continue;
          }
          const isFailing = sibling.id === row.id;
          await tx.store.put({
            ...sibling,
            attempts: isFailing ? sibling.attempts + 1 : sibling.attempts,
            lastError: isFailing ? failure.error : sibling.lastError,
            nextAttemptAt: null,
            failedAt: now,
            ...unclaimed,
          });
        }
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

  listQuarantined(): Promise<readonly QuarantinedAggregate[]> {
    return mapIdbError("Failed to list quarantined outbox events", async () => {
      const tx = this.db.transaction("outbox", "readonly");
      const groups = new Map<string, QuarantinedEntry[]>();
      await walk(tx, (row) => {
        if (!isQuarantined(row) || row.failedAt === null) return;
        const entries = groups.get(row.aggregateId) ?? [];
        entries.push({
          id: row.id,
          type: row.type,
          occurredAt: new Date(row.occurredAt),
          attempts: row.attempts,
          lastError: row.lastError,
          failedAt: new Date(row.failedAt),
        });
        groups.set(row.aggregateId, entries);
      });
      await tx.done;
      return [...groups.entries()].map(([aggregateId, entries]) => ({
        aggregateId,
        entries,
      }));
    });
  }

  requeueQuarantined(aggregateId: string): Promise<void> {
    return mapIdbError("Failed to requeue quarantined events", async () => {
      const tx = this.db.transaction("outbox", "readwrite");
      const rows = await tx.store.index("byAggregateId").getAll(aggregateId);
      for (const raw of rows) {
        const row = parseOutboxRow(raw);
        if (!isQuarantined(row)) continue;
        await tx.store.put({
          ...row,
          attempts: 0,
          lastError: null,
          nextAttemptAt: null,
          failedAt: null,
          ...unclaimed,
        });
      }
      await tx.done;
    });
  }

  discardQuarantined(aggregateId: string): Promise<void> {
    return mapIdbError("Failed to discard quarantined events", async () => {
      const tx = this.db.transaction("outbox", "readwrite");
      const rows = await tx.store.index("byAggregateId").getAll(aggregateId);
      for (const raw of rows) {
        const row = parseOutboxRow(raw);
        if (!isQuarantined(row)) continue;
        await tx.store.delete(row.seq);
      }
      await tx.done;
    });
  }

  countUnprocessed(): Promise<UnprocessedCounts> {
    return mapIdbError(
      "Failed to count unprocessed outbox events",
      async () => {
        const tx = this.db.transaction("outbox", "readonly");
        let pending = 0;
        let quarantined = 0;
        await walk(tx, (row) => {
          if (!isUnprocessed(row)) return;
          if (row.failedAt === null) pending += 1;
          else quarantined += 1;
        });
        await tx.done;
        return { pending, quarantined };
      },
    );
  }
}

/** Visits every row in `seq` order within the given transaction. */
async function walk<Mode extends IDBTransactionMode>(
  tx: IDBPTransaction<AppDbSchema, ["outbox"], Mode>,
  visit: (row: OutboxRow) => void,
): Promise<void> {
  let cursor = await tx.store.openCursor();
  while (cursor !== null) {
    visit(parseOutboxRow(cursor.value));
    cursor = await cursor.continue();
  }
}
