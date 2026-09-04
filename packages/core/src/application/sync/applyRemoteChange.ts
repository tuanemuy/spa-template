import { Version } from "@repo/core/domain/common/version";
import { applyTodoEvent } from "@repo/core/domain/todo/applyEvent";
import { TodoState } from "@repo/core/domain/todo/entity";
import { TodoId } from "@repo/core/domain/todo/valueObject";
import type { ReplicaContainer } from "../di/types";
import {
  decodeOutboxEntry,
  defaultEventDecoderRegistry,
  type EventDecoderRegistry,
} from "../events/registry";
import type { OutboxEntry } from "../ports/outboxRepository";
import type {
  ReplicaTodoState,
  ReplicaUnitOfWorkContext,
} from "../ports/replicaUnitOfWork";
import { type SyncChange, todoFromSnapshot } from "./change";

export type ApplyRemoteChangeOptions = Readonly<{
  /**
   * Whether the change moves the replica's cursor. `false` for the
   * snapshot that rides along a `rejected` push result: it rolls one
   * aggregate back to the server's view without claiming that every
   * earlier `seq` has been seen.
   */
  advanceCursor: boolean;
  decoderRegistry?: EventDecoderRegistry;
}>;

export type ApplyRemoteChangeResult =
  | { readonly kind: "applied" }
  /** The replica already holds this `seq` (or a later one) for the aggregate. */
  | { readonly kind: "ignored" };

export type ReplicaDeps = Pick<
  ReplicaContainer,
  "replicaUnitOfWorkProvider" | "clock" | "logger"
>;

/**
 * Takes one server change on board: writes the snapshot, replays the
 * aggregate's pending local events on top of it, and (optionally)
 * advances the cursor — all in one replica transaction.
 *
 * Replaying the pending events is what makes an echo of this replica's
 * own push harmless (the event is already reflected in the snapshot, so
 * `applyTodoEvent` reports `noop`) and what keeps a not-yet-pushed local
 * edit visible when another client's change for the same aggregate
 * arrives first.
 */
export async function applyRemoteChange(
  container: ReplicaDeps,
  change: SyncChange,
  options: ApplyRemoteChangeOptions,
): Promise<ApplyRemoteChangeResult> {
  const registry = options.decoderRegistry ?? defaultEventDecoderRegistry;
  return container.replicaUnitOfWorkProvider.run(async (ctx) => {
    const result = await rebaseAggregate(ctx, change, registry, container);
    if (options.advanceCursor) {
      const cursor = await ctx.getCursor();
      if (cursor === null || change.seq > cursor) {
        await ctx.setCursor(change.seq);
      }
    }
    return result;
  });
}

/**
 * Snapshot + pending replay for one aggregate inside an open replica
 * transaction. Shared with `bootstrap`, which runs it for every change
 * of the initial pull.
 */
export async function rebaseAggregate(
  ctx: ReplicaUnitOfWorkContext,
  change: SyncChange,
  registry: EventDecoderRegistry,
  deps: Pick<ReplicaDeps, "clock" | "logger">,
): Promise<ApplyRemoteChangeResult> {
  const local = await ctx.findState(TodoId.create(change.aggregateId));
  // Strictly older only: a change at the row's own seq is re-applied so
  // a rollback (the server's unchanged view, minus the pending rows that
  // were just quarantined) actually re-folds the aggregate.
  if (local !== null && local.syncSeq !== null && change.seq < local.syncSeq) {
    return { kind: "ignored" };
  }

  const base = baseState(change, local, deps.clock.now());
  const pending = await ctx.pendingEvents(change.aggregateId);
  const state = foldPending(base, pending, registry, deps.logger);
  await ctx.replaceState(state, change.seq);
  return { kind: "applied" };
}

function baseState(
  change: SyncChange,
  local: ReplicaTodoState | null,
  now: Date,
): TodoState {
  const id = TodoId.create(change.aggregateId);
  if (change.snapshot === null) {
    const deletedAt =
      local !== null && TodoState.isTombstone(local.state)
        ? local.state.deletedAt
        : now;
    return TodoState.tombstone(id, deletedAt);
  }
  // Keep the local OCC counter moving so a write racing this one (they
  // are serialised by IndexedDB, but the token may have been read
  // earlier) fails its version check instead of clobbering the snapshot.
  const version =
    local !== null && TodoState.isLive(local.state)
      ? Version.next(local.state.version)
      : Version.initial();
  return todoFromSnapshot(change.snapshot, version);
}

/**
 * Replays pending local events on top of `base`, in insertion order,
 * using each event's own `occurredAt` as the clock so the result matches
 * what the server will compute when the events arrive. Events the
 * current state cannot take (`noop`, `missing`) are skipped, exactly as
 * the server would skip them; a row that no longer decodes is skipped
 * too — the relay is the place that quarantines it.
 *
 * Folding never loses a state, so a `TodoState` base yields a
 * `TodoState`. A `null` base (bootstrap rebuilding an aggregate the
 * server does not know) yields `null` only when the pending rows cannot
 * stand on their own, i.e. no `created` at the head.
 */
export function foldPending<TBase extends TodoState | null>(
  base: TBase,
  pending: readonly OutboxEntry[],
  registry: EventDecoderRegistry,
  logger: ReplicaDeps["logger"],
): TBase | TodoState {
  let state: TBase | TodoState = base;
  for (const entry of pending) {
    try {
      const event = decodeOutboxEntry(entry, registry);
      const result = applyTodoEvent(state, event, entry.occurredAt);
      if (result.kind === "applied") state = result.state;
    } catch (cause) {
      logger.error(
        `[sync] skipping undecodable pending event ${entry.id} (${entry.type}) during rebase`,
        { eventId: entry.id, eventType: entry.type, cause },
      );
    }
  }
  return state;
}
