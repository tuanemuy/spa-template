import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { organization } from "./authSchema";

export * from "./authSchema";

// Timestamps are ms-precision so they round-trip with `Date` and align
// with the events' `occurred_at` and the UUIDv7 ordering encoded in `id`.
// All timestamps come from the application `Clock` (no SQL defaults) so
// fakes can freeze time deterministically.
//
// One row per aggregate, as the sync server holds it. `workspace_id`
// partitions the rows: every read and write is scoped to the actor's
// workspace, and an aggregate id belongs to exactly one. A deleted todo
// stays as a tombstone (`deleted_at` set) so the server can tell a late
// event for it apart from one for an unknown aggregate, and so `pull` can
// tell replicas to drop it. `sync_seq` is the server-wide monotonic write
// counter the sync protocol is defined on. `version` is the aggregate's
// own revision as `applyTodoEvent` folds it; the server never checks it.
export const todos = sqliteTable(
  "todos",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    status: text("status").notNull(),
    version: integer("version").notNull().default(0),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
    deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
    syncSeq: integer("sync_seq").notNull().default(0),
  },
  (table) => [
    index("idx_todos_workspace_sync_seq").on(table.workspaceId, table.syncSeq),
  ],
);

// Applied event ids, for at-least-once deduplication of pushes.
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
