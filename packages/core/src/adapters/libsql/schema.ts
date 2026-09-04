import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";

// Timestamps are ms-precision so they round-trip with `Date` and align
// with outbox `occurred_at` and the UUIDv7 monotonic ordering encoded
// in `id`. All timestamps come from the application `Clock` (no SQL
// defaults) so fakes can freeze time deterministically.
//
// `findAll` orders by `id` alone — UUIDv7 encodes creation time, so the
// primary key already serves as the creation-order index.
//
// A deleted todo stays as a tombstone (`deleted_at` set) so the sync
// server can tell a late event for it apart from one for an unknown
// aggregate, and so `pull` can tell replicas to drop it. `sync_seq` is
// the server-wide monotonic write counter the sync protocol is defined
// on; rows written through the usecase path (not the sync server) keep
// the default `0` and are invisible to `pull`.
export const todos = sqliteTable(
  "todos",
  {
    id: text("id").primaryKey(),
    title: text("title").notNull(),
    status: text("status").notNull(),
    version: integer("version").notNull().default(0),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
    deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
    syncSeq: integer("sync_seq").notNull().default(0),
  },
  (table) => [index("idx_todos_sync_seq").on(table.syncSeq)],
);

export const outboxEvents = sqliteTable(
  "outbox_events",
  {
    id: text("id").primaryKey(),
    eventType: text("event_type").notNull(),
    aggregateId: text("aggregate_id").notNull(),
    payload: text("payload", { mode: "json" }).notNull(),
    occurredAt: integer("occurred_at", { mode: "timestamp_ms" }).notNull(),
    processedAt: integer("processed_at", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    nextAttemptAt: integer("next_attempt_at", { mode: "timestamp_ms" }),
    failedAt: integer("failed_at", { mode: "timestamp_ms" }),
    // Claim/lease pair so multiple relay workers cannot dispatch the
    // same row. `claimed_at` is stamped at claim time; a row is
    // re-claimable once `claimed_at <= now - leaseMs` (covers crashed
    // workers without an explicit unclaim step). `claimed_by` is a
    // free-form worker id (from `IdGenerator`) — used only for
    // diagnostics.
    claimedAt: integer("claimed_at", { mode: "timestamp_ms" }),
    claimedBy: text("claimed_by"),
  },
  (table) => [
    // Pending = not yet processed, not quarantined, due for next
    // attempt. The relay worker queries this slice each tick;
    // quarantined rows (`failed_at IS NOT NULL`) are deliberately
    // excluded from the index so a poison row no longer pollutes the
    // hot path. The claim/lease filter is checked on top of this slice
    // at claim time.
    index("idx_outbox_pending")
      .on(table.nextAttemptAt, table.createdAt, table.id)
      .where(sql`processed_at IS NULL AND failed_at IS NULL`),
  ],
);

export const processedEvents = sqliteTable("processed_events", {
  id: text("id").primaryKey(),
  processedAt: integer("processed_at", { mode: "timestamp_ms" }).notNull(),
});

// Server-wide sync counters. `seq` is the last assigned `sync_seq`
// (kept here rather than derived from `MAX(sync_seq)` so pruning a
// tombstone that happened to be the newest write can never reuse a
// seq); `pruned_seq` is the highest `sync_seq` of a pruned tombstone,
// below which a replica's cursor is too old to catch up incrementally.
export const SYNC_STATE_SEQ = "seq";
export const SYNC_STATE_PRUNED_SEQ = "pruned_seq";

export const syncState = sqliteTable("sync_state", {
  key: text("key").primaryKey(),
  value: integer("value").notNull(),
});

// Name of the CHECK constraint on `_occ_guard.n > 0`. Exported so the
// adapter's OCC-violation detector can match against it without
// re-declaring the literal — schema and detector must stay in lockstep.
export const OCC_GUARD_CHECK_NAME = "occ_guard_positive";

// `_occ_guard` is the abort lever for OCC failures inside a deferred
// write batch.
//
// SQLite treats `UPDATE ... WHERE version = ?` matching zero rows as a
// normal success — the transaction would commit the rest.
// To turn an OCC mismatch into a batch-wide rollback, each OCC-guarded
// write is followed by:
//
//     INSERT INTO _occ_guard (n)
//       SELECT changes() WHERE changes() = 0;
//
// `changes()` returns the row count touched by the immediately
// preceding statement. When that is > 0 the SELECT yields no rows
// and the INSERT is a no-op; when it is 0 the SELECT yields a single
// `n = 0` row, the CHECK constraint (`n > 0`) fails, the batch aborts,
// and the OCC handler in `PendingBatch` translates the driver error
// into a `ConflictError("OPTIMISTIC_LOCK_FAILURE")`. Because the
// success path never inserts, the table stays empty between batches
// without an explicit DELETE.
export const occGuard = sqliteTable(
  "_occ_guard",
  {
    n: integer("n").notNull(),
  },
  (table) => [check(OCC_GUARD_CHECK_NAME, sql`${table.n} > 0`)],
);
