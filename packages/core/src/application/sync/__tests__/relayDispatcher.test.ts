import { attachEventIds, EventId } from "@repo/core/domain/common/event";
import { type TodoEvent, TodoEvents } from "@repo/core/domain/todo/events";
import { TodoId, TodoTitle } from "@repo/core/domain/todo/valueObject";
import { describe, expect, it, vi } from "vitest";
import { FakeIdGenerator } from "../../__tests__/fakes";
import {
  type PushOutcome,
  type SyncGateway,
  UnreachableSyncGateway,
} from "../gateway";
import { createRelayDispatcher } from "../relayDispatcher";

const ids = new FakeIdGenerator();
const T0 = new Date(0);
const todoId = TodoId.create(ids.next());
const events = attachEventIds<TodoEvent>(
  [
    TodoEvents.created(todoId, TodoTitle.create("a"), T0),
    TodoEvents.statusChanged(todoId, "completed", T0),
    TodoEvents.renamed(todoId, TodoTitle.create("b"), T0),
    TodoEvents.deleted(todoId, T0),
  ],
  () => EventId.create(ids.next()),
);
const [created, toggled, renamed, deleted] = events;
if (!created || !toggled || !renamed || !deleted) throw new Error("fixture");

const gatewayReturning = (outcome: PushOutcome): SyncGateway => ({
  ...UnreachableSyncGateway,
  push: vi.fn(async () => outcome),
});

describe("createRelayDispatcher", () => {
  it("maps per-event verdicts onto dispatch outcomes and reports online", async () => {
    const change = { seq: 3, aggregateId: todoId, snapshot: null };
    const onTransport = vi.fn();
    const dispatch = createRelayDispatcher({
      gateway: gatewayReturning({
        kind: "ok",
        results: [
          { kind: "applied", id: created.id },
          { kind: "noop", id: toggled.id },
          { kind: "retryable", id: renamed.id, reason: "missing" },
          { kind: "rejected", id: deleted.id, reason: "invariant", change },
        ],
      }),
      onTransport,
    });

    const outcomes = await dispatch(events);

    expect(outcomes).toEqual([
      { kind: "success", id: created.id },
      { kind: "success", id: toggled.id },
      { kind: "failure", id: renamed.id, error: new Error("missing") },
      {
        kind: "permanent",
        id: deleted.id,
        error: new Error("invariant"),
        detail: change,
      },
    ]);
    expect(onTransport).toHaveBeenCalledWith("online");
  });

  it.each([
    [
      "unreachable",
      { kind: "unreachable", cause: new Error("ECONNREFUSED") },
      "offline",
    ],
    ["unauthorized", { kind: "unauthorized" }, "unauthorized"],
    ["forbidden", { kind: "forbidden" }, "forbidden"],
    ["outdated", { kind: "outdated" }, "outdated"],
  ] as const)(
    "releases the whole batch on %s and reports the transport state",
    async (_label, outcome, expectedState) => {
      const onTransport = vi.fn();
      const dispatch = createRelayDispatcher({
        gateway: gatewayReturning(outcome),
        onTransport,
      });

      const outcomes = await dispatch(events);

      expect(outcomes).toEqual(
        events.map((event) => ({ kind: "unreachable", id: event.id })),
      );
      expect(onTransport).toHaveBeenCalledWith(expectedState);
    },
  );

  it("treats a throwing gateway as unreachable", async () => {
    const onTransport = vi.fn();
    const dispatch = createRelayDispatcher({
      gateway: {
        ...UnreachableSyncGateway,
        push: async () => {
          throw new TypeError("Failed to fetch");
        },
      },
      onTransport,
    });

    const outcomes = await dispatch(events);

    expect(outcomes.every((o) => o.kind === "unreachable")).toBe(true);
    expect(onTransport).toHaveBeenCalledWith("offline");
  });
});
