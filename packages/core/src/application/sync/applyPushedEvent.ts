import { EventId } from "@repo/core/domain/common/event";
import { isBusinessRuleError } from "@repo/core/domain/error";
import { applyTodoEvent } from "@repo/core/domain/todo/applyEvent";
import type { TodoEvent } from "@repo/core/domain/todo/events";
import { TodoId } from "@repo/core/domain/todo/valueObject";
import { createSerialQueue } from "@repo/core/lib/serialQueue";
import type { SyncServerContainer } from "../di/types";
import { isSystemError, SystemErrorCode } from "../errors";
import { defaultEventDecoderRegistry, findDecoder } from "../events/registry";
import type { IdGenerator } from "../ports/idGenerator";
import type { Actor } from "./actor";
import { type SyncChange, toSyncChange } from "./change";
import type { PushResult } from "./gateway";
import type { WireEvent } from "./wire";

/**
 * `PushResult` as the server sees it: an `applied` verdict also carries
 * the change that was committed, for broadcasting. `toPushResult` strips
 * it for the wire.
 */
export type PushedEventResult =
  | {
      readonly kind: "applied";
      readonly id: EventId;
      readonly change: SyncChange;
    }
  | Exclude<PushResult, { kind: "applied" }>;

export function toPushResult(result: PushedEventResult): PushResult {
  return result.kind === "applied"
    ? { kind: "applied", id: result.id }
    : result;
}

export type SyncServerDeps = Pick<SyncServerContainer, "syncStore" | "logger">;

/**
 * Applies one pushed event in one server transaction, scoped to the
 * actor's workspace:
 *
 * - already in `processed_events` → `noop` (at-least-once delivery)
 * - `applyTodoEvent` says `missing` → `retryable` (its `created` may still
 *   be on its way; an aggregate of another workspace also reads as
 *   missing, so a client can neither see nor touch it)
 * - `noop` → recorded as processed, reported as `noop`
 * - `applied` → snapshot written at the next `seq`, recorded, and the
 *   resulting change returned for broadcast
 * - a `BusinessRuleError` → `rejected(business)` with the server's current
 *   view of the aggregate so the client can roll back
 * - anything else that throws (a conflict with a concurrent writer, a
 *   storage fault, an id already taken by another workspace) → `retryable`
 *
 * The event's own `occurredAt` is the clock, on the server and on every
 * replica that rebases the same event, so all of them compute the same
 * timestamps.
 */
export async function applyPushedEvent(
  container: SyncServerDeps,
  actor: Actor,
  event: TodoEvent,
): Promise<PushedEventResult> {
  const { syncStore, logger } = container;
  const aggregateId = TodoId.create(event.aggregateId);
  try {
    return await syncStore.apply<PushedEventResult>(
      actor.workspaceId,
      async (ctx) => {
        if (await ctx.isProcessed(event.id)) {
          return { kind: "noop", id: event.id };
        }
        const current = await ctx.findState(aggregateId);
        const result = applyTodoEvent(
          current?.state ?? null,
          event,
          event.occurredAt,
        );
        switch (result.kind) {
          case "missing":
            return {
              kind: "retryable",
              id: event.id,
              reason: "AGGREGATE_MISSING",
            };
          case "noop":
            await ctx.markProcessed(event.id);
            return { kind: "noop", id: event.id };
          case "applied": {
            const seq = await ctx.writeState(result.state);
            await ctx.markProcessed(event.id);
            return {
              kind: "applied",
              id: event.id,
              change: toSyncChange(seq, result.state),
            };
          }
        }
      },
    );
  } catch (error) {
    if (isBusinessRuleError(error)) {
      return {
        kind: "rejected",
        id: event.id,
        reason: `${error.code}: ${error.message}`,
        change: await currentChange(container, actor, event.aggregateId),
      };
    }
    logger.error(`[sync] applying event ${event.id} failed`, {
      eventId: event.id,
      eventType: event.type,
      aggregateId: event.aggregateId,
      workspaceId: actor.workspaceId,
      cause: error,
    });
    return { kind: "retryable", id: event.id, reason: describe(error) };
  }
}

async function currentChange(
  container: SyncServerDeps,
  actor: Actor,
  aggregateId: string,
): Promise<SyncChange | null> {
  try {
    return await container.syncStore.findChange(actor.workspaceId, aggregateId);
  } catch (cause) {
    container.logger.error("[sync] failed to read current change", {
      aggregateId,
      workspaceId: actor.workspaceId,
      cause,
    });
    return null;
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : "";
}

export type DecodedPushedEvent =
  | { readonly kind: "event"; readonly event: TodoEvent }
  | { readonly kind: "rejected"; readonly result: PushedEventResult };

/**
 * Turns a wire event into a domain event, or into the `rejected` verdict
 * the server answers with. Shape violations (an unknown type, an id in
 * the wrong format, a payload the decoder refuses, an aggregate id that
 * disagrees with the payload) are `validation`; a value object refusing
 * the payload's content is `business`. Both are final for that event
 * only — the rest of the batch proceeds.
 */
export async function decodePushedEvent(
  container: SyncServerDeps & { idGenerator: IdGenerator },
  actor: Actor,
  wire: WireEvent,
): Promise<DecodedPushedEvent> {
  const id = EventId.create(wire.id);
  const rejected = (
    kind: "validation" | "business",
    reason: string,
    change: SyncChange | null,
  ): DecodedPushedEvent => ({
    kind: "rejected",
    result: { kind: "rejected", id, reason: `${kind}: ${reason}`, change },
  });

  if (
    !container.idGenerator.validate(wire.id) ||
    !container.idGenerator.validate(wire.aggregateId)
  ) {
    return rejected("validation", "MALFORMED_ID", null);
  }
  const decoder = findDecoder(defaultEventDecoderRegistry, wire.type);
  if (decoder === undefined) {
    return rejected("validation", `UNKNOWN_EVENT_TYPE ${wire.type}`, null);
  }
  let event: TodoEvent;
  try {
    event = decoder(wire.payload, {
      id,
      occurredAt: new Date(wire.occurredAt),
      aggregateId: wire.aggregateId,
    });
  } catch (error) {
    if (isBusinessRuleError(error)) {
      return rejected(
        "business",
        `${error.code}: ${error.message}`,
        await currentChange(container, actor, wire.aggregateId),
      );
    }
    if (
      isSystemError(error) &&
      error.code === SystemErrorCode.DataIntegrityError
    ) {
      return rejected("validation", error.message, null);
    }
    throw error;
  }
  if (event.payload.todoId !== event.aggregateId) {
    return rejected("validation", "AGGREGATE_ID_MISMATCH", null);
  }
  return { kind: "event", event };
}

export type PushApplier = Readonly<{
  /** Decodes and applies one wire event on the actor's workspace; broadcasts on `applied`. */
  apply(actor: Actor, wire: WireEvent): Promise<PushedEventResult>;
}>;

export type CommittedChange = Readonly<{
  workspaceId: string;
  change: SyncChange;
}>;

/**
 * The single-writer front door of the sync server. Events are applied
 * one at a time in arrival order, and `onCommitted` fires inside that
 * serialised section right after each commit — so subscribers observe
 * commits in exactly the order their `seq`s were assigned, even when
 * several push requests are in flight.
 */
export function createPushApplier(
  container: SyncServerDeps & { idGenerator: IdGenerator },
  options: Readonly<{ onCommitted: (committed: CommittedChange) => void }>,
): PushApplier {
  const queue = createSerialQueue();
  return {
    apply: (actor, wire) =>
      queue.run(async () => {
        const decoded = await decodePushedEvent(container, actor, wire);
        if (decoded.kind === "rejected") return decoded.result;
        const result = await applyPushedEvent(container, actor, decoded.event);
        if (result.kind === "applied") {
          options.onCommitted({
            workspaceId: actor.workspaceId,
            change: result.change,
          });
        }
        return result;
      }),
  };
}
