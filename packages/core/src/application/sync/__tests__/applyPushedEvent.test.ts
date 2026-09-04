import { attachEventIds, EventId } from "@repo/core/domain/common/event";
import { type TodoEvent, TodoEvents } from "@repo/core/domain/todo/events";
import { TodoId, TodoTitle } from "@repo/core/domain/todo/valueObject";
import { describe, expect, it } from "vitest";
import { FakeIdGenerator, FakeLogger } from "../../__tests__/fakes";
import { ConflictError, SystemError, SystemErrorCode } from "../../errors";
import type { SyncStore } from "../../ports/syncStore";
import { applyPushedEvent } from "../applyPushedEvent";

const ids = new FakeIdGenerator();
const todoId = TodoId.create(ids.next());
const [created] = attachEventIds<TodoEvent>(
  [TodoEvents.created(todoId, TodoTitle.create("a"), new Date(0))],
  () => EventId.create(ids.next()),
);
if (created === undefined) throw new Error("fixture");

function storeThrowing(error: Error): SyncStore {
  return {
    apply: async () => {
      throw error;
    },
    findChange: async () => null,
    pull: async () => ({
      kind: "page",
      changes: [],
      cursor: 0,
      hasMore: false,
    }),
    pruneTombstones: async () => ({ deleted: 0 }),
    pruneProcessedEvents: async () => ({ deleted: 0 }),
  };
}

describe("applyPushedEvent: failures of the store", () => {
  it.each([
    [
      "a concurrent writer's ConflictError",
      new ConflictError("OPTIMISTIC_LOCK_FAILURE", "lost the race"),
    ],
    [
      "a storage fault",
      new SystemError(SystemErrorCode.DatabaseError, "disk on fire"),
    ],
    ["an unexpected throw", new TypeError("boom")],
  ])("maps %s to `retryable`", async (_label, error) => {
    const logger = new FakeLogger();
    const result = await applyPushedEvent(
      { syncStore: storeThrowing(error), logger },
      created,
    );

    expect(result).toEqual({
      kind: "retryable",
      id: created.id,
      reason: `${error.name}: ${error.message}`,
    });
    expect(logger.byLevel("error")).toHaveLength(1);
  });
});
