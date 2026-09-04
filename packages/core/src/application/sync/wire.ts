import type { DomainEvent } from "@repo/core/domain/common/event";
import { TODO_STATUSES } from "@repo/core/domain/todo/valueObject";
import { z } from "zod";
import type { SyncChange, TodoSnapshot } from "./change";

/**
 * Wire protocol version. Every sync endpoint requires
 * `X-Sync-Protocol: <SYNC_PROTOCOL_VERSION>` (the WebSocket endpoint
 * takes it as the `protocol` query parameter, since browsers cannot set
 * headers on an upgrade) and answers `426` on a mismatch; the client
 * then reports `outdated` and stops relaying until it has been reloaded
 * onto the new build.
 *
 * Version 2 added the workspace: every request names the workspace it
 * acts on in `X-Sync-Workspace` (query `workspace` on the socket), and
 * the session cookie identifies the user. The server answers `401`
 * without a session and `403` when the user is not a member.
 *
 * Version 3 added the user echo: every answer names the user the session
 * resolved to (`X-Sync-User`; `userId` on the socket's `ready` frame).
 * The replica's local database belongs to one user and the cookie is
 * whatever the browser has — the echo is how the client notices that
 * the two disagree and treats the answer as `unauthorized`.
 */
export const SYNC_PROTOCOL_VERSION = 3;
export const SYNC_PROTOCOL_HEADER = "X-Sync-Protocol";
export const SYNC_PROTOCOL_QUERY = "protocol";
export const SYNC_WORKSPACE_HEADER = "X-Sync-Workspace";
export const SYNC_WORKSPACE_QUERY = "workspace";
export const SYNC_USER_HEADER = "X-Sync-User";

/** Envelope bounds — shape / DoS guards, not business rules. */
export const PUSH_MAX_EVENTS = 500;
export const PULL_MAX_LIMIT = 1_000;
export const PULL_DEFAULT_LIMIT = 200;
const ID_MAX_LENGTH = 64;

const timestamp = z.number().int().nonnegative();
const seq = z.number().int().nonnegative();
const id = z.string().min(1).max(ID_MAX_LENGTH);

/** Workspace and user ids are minted by the auth system; only their shape is checked here. */
export const workspaceIdSchema = z.string().min(1).max(ID_MAX_LENGTH);
export const userIdSchema = z.string().min(1).max(ID_MAX_LENGTH);

export const todoSnapshotSchema = z
  .object({
    id,
    title: z.string(),
    status: z.enum(TODO_STATUSES),
    createdAt: timestamp,
    updatedAt: timestamp,
  })
  .strict() satisfies z.ZodType<TodoSnapshot>;

export const syncChangeSchema = z
  .object({
    seq: z.number().int().positive(),
    aggregateId: id,
    snapshot: todoSnapshotSchema.nullable(),
  })
  .strict() satisfies z.ZodType<SyncChange>;

/**
 * A domain event as it travels to the server. `payload` is shape-checked
 * per event type by the decoder registry, not here.
 */
export const wireEventSchema = z
  .object({
    id,
    type: z.string().min(1).max(ID_MAX_LENGTH),
    aggregateId: id,
    occurredAt: timestamp,
    payload: z.record(z.string(), z.unknown()),
  })
  .strict();

export type WireEvent = z.infer<typeof wireEventSchema>;

export const pushRequestSchema = z
  .object({ events: z.array(wireEventSchema).max(PUSH_MAX_EVENTS) })
  .strict();

export type PushRequest = z.infer<typeof pushRequestSchema>;

export const pushResultSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("applied"), id }),
  z.object({ kind: z.literal("noop"), id }),
  z.object({ kind: z.literal("retryable"), id, reason: z.string() }),
  z.object({
    kind: z.literal("rejected"),
    id,
    reason: z.string(),
    change: syncChangeSchema.nullable(),
  }),
]);

export const pushResponseSchema = z.object({
  results: z.array(pushResultSchema),
});

export type PushResponse = z.infer<typeof pushResponseSchema>;

export const pullQuerySchema = z.object({
  since: z.coerce.number().pipe(seq).default(0),
  limit: z.coerce
    .number()
    .pipe(z.number().int().positive().max(PULL_MAX_LIMIT))
    .default(PULL_DEFAULT_LIMIT),
});

export const pullResponseSchema = z.object({
  changes: z.array(syncChangeSchema),
  cursor: seq,
  hasMore: z.boolean(),
});

export type PullResponse = z.infer<typeof pullResponseSchema>;

/**
 * Server → client frames on `/sync/ws`. `ready` is sent once the
 * connection is registered as a subscriber, so a client that pulls after
 * `ready` cannot miss a commit between the two; it names the user the
 * socket was authorised for, as `X-Sync-User` does over HTTP.
 */
export const serverMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ready"), userId: userIdSchema }),
  z.object({ type: z.literal("change"), change: syncChangeSchema }),
]);

export type ServerMessage = z.infer<typeof serverMessageSchema>;

export function toWireEvent(event: DomainEvent): WireEvent {
  return {
    id: event.id,
    type: event.type,
    aggregateId: event.aggregateId,
    occurredAt: event.occurredAt.getTime(),
    payload: event.payload,
  };
}
