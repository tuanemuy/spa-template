import type { DomainEvent } from "@repo/core/domain/common/event";
import type {
  EventDispatcher,
  EventDispatchOutcome,
} from "../workers/eventRelayWorker";
import type { SyncChange } from "./change";
import type { PushOutcome, PushResult, SyncGateway } from "./gateway";

/** What the last push taught us about the connection to the server. */
export type TransportState =
  | "online"
  | "offline"
  | "unauthorized"
  | "forbidden"
  | "outdated";

export type RelayDispatcherDeps = Readonly<{
  gateway: SyncGateway;
  onTransport: (state: TransportState) => void;
}>;

/**
 * Adapts `SyncGateway.push` to the outbox relay's `EventDispatcher`.
 *
 * Per-event verdicts map one-to-one onto dispatch outcomes (`applied` /
 * `noop` → `success`, `retryable` → `failure`, `rejected` → `permanent`
 * carrying the server's `SyncChange`). Request-level outcomes release the
 * whole batch as `unreachable` so no row's retry budget is spent on a
 * connection problem, and are reported through `onTransport` so the
 * runner can stop relaying on `unauthorized` / `forbidden` / `outdated`.
 */
export function createRelayDispatcher(
  deps: RelayDispatcherDeps,
): EventDispatcher<SyncChange | null> {
  const { gateway, onTransport } = deps;

  return async (events: readonly DomainEvent[]) => {
    let outcome: PushOutcome;
    try {
      outcome = await gateway.push(events);
    } catch (cause) {
      outcome = { kind: "unreachable", cause };
    }

    switch (outcome.kind) {
      case "unreachable":
        onTransport("offline");
        return releaseAll(events);
      case "unauthorized":
        onTransport("unauthorized");
        return releaseAll(events);
      case "forbidden":
        onTransport("forbidden");
        return releaseAll(events);
      case "outdated":
        onTransport("outdated");
        return releaseAll(events);
      case "ok":
        onTransport("online");
        return outcome.results.map((result) => toOutcome(result));
    }
  };
}

function toOutcome(
  result: PushResult,
): EventDispatchOutcome<SyncChange | null> {
  switch (result.kind) {
    case "applied":
    case "noop":
      return { kind: "success", id: result.id };
    case "retryable":
      return {
        kind: "failure",
        id: result.id,
        error: new Error(result.reason),
      };
    case "rejected":
      return {
        kind: "permanent",
        id: result.id,
        error: new Error(result.reason),
        detail: result.change,
      };
  }
}

function releaseAll(
  events: readonly DomainEvent[],
): readonly EventDispatchOutcome<SyncChange | null>[] {
  return events.map((event) => ({ kind: "unreachable", id: event.id }));
}
