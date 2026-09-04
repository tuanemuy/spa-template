import { TODO_STATUSES } from "@repo/core/domain/todo/valueObject";
import type { DBSchema } from "idb";
import { z } from "zod";

export const DATABASE_NAME_PREFIX = "spa-template";

/**
 * Bump on every object-store / index change and migrate in `upgrade`
 * (see `client.ts`). Row shapes are validated on read instead of on
 * upgrade, so adding an optional field does not need a new version.
 */
export const DATABASE_VERSION = 1;

/**
 * One database per user and workspace. The user is part of the name so
 * that two accounts signing in on one browser never share a store — or
 * an outbox: a pending event is only ever pushed by the account that
 * wrote it. Every database of one user shares a prefix, which is how a
 * logout finds them all.
 */
export function databaseName(userId: string, workspaceId: string): string {
  return `${userDatabasePrefix(userId)}${workspaceId}`;
}

export function userDatabasePrefix(userId: string): string {
  return `${DATABASE_NAME_PREFIX}:${userId}:`;
}

// Timestamps are stored as epoch milliseconds rather than `Date` so rows
// stay plain JSON (comparable in indexes, cheap to structured-clone) and
// round-trip through zod without a custom codec.
const timestamp = z.number().int().nonnegative();

// `syncSeq` is the server `seq` at which the row was last synced. Absent on
// rows the server has not acknowledged yet (a local create still in the
// outbox, rows written before sync existed), which is why it is optional
// rather than nullable.
const syncSeq = z.number().int().nonnegative().optional();

const liveTodoRowSchema = z
  .object({
    id: z.string(),
    status: z.enum(TODO_STATUSES),
    title: z.string(),
    version: z.number().int().nonnegative(),
    createdAt: timestamp,
    updatedAt: timestamp,
    syncSeq,
  })
  .strict();

const tombstoneRowSchema = z
  .object({
    id: z.string(),
    status: z.literal("deleted"),
    deletedAt: timestamp,
    syncSeq,
  })
  .strict();

export const todoStateRowSchema = z.discriminatedUnion("status", [
  liveTodoRowSchema,
  tombstoneRowSchema,
]);

export type LiveTodoRow = z.infer<typeof liveTodoRowSchema>;
export type TombstoneRow = z.infer<typeof tombstoneRowSchema>;
export type TodoStateRow = z.infer<typeof todoStateRowSchema>;

// `seq` is the auto-incremented primary key and is absent until IndexedDB
// assigns it on `add`, hence optional on the value type. Reads validate
// it as present.
export const outboxRowSchema = z
  .object({
    seq: z.number().int().positive(),
    id: z.string(),
    type: z.string(),
    aggregateId: z.string(),
    payload: z.unknown(),
    occurredAt: timestamp,
    createdAt: timestamp,
    processedAt: timestamp.nullable(),
    attempts: z.number().int().nonnegative(),
    lastError: z.string().nullable(),
    nextAttemptAt: timestamp.nullable(),
    failedAt: timestamp.nullable(),
    claimedAt: timestamp.nullable(),
    claimedBy: z.string().nullable(),
  })
  .strict();

export type OutboxRow = z.infer<typeof outboxRowSchema>;
export type OutboxRowInsert = Omit<OutboxRow, "seq">;

export const META_CURSOR_KEY = "cursor";

export type MetaRow = Readonly<{
  key: typeof META_CURSOR_KEY;
  value: number;
}>;

export interface AppDbSchema extends DBSchema {
  todos: {
    key: string;
    value: TodoStateRow;
  };
  outbox: {
    key: number;
    value: OutboxRowInsert & { seq?: number };
    indexes: {
      byEventId: string;
      byAggregateId: string;
    };
  };
  meta: {
    key: MetaRow["key"];
    value: MetaRow;
  };
}

export type StoreName = "todos" | "outbox" | "meta";
