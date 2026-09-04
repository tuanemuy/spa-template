import "fake-indexeddb/auto";
import {
  readOutboxRows,
  readTodoRows,
  setupTestContainer,
} from "@repo/core/adapters/indexeddb/__tests__/helpers";
import { describe, expect, it } from "vitest";
import { FakeIdGenerator } from "../../__tests__/fakes";
import { createTodo } from "../../todo/createTodo";
import { bootstrap } from "../bootstrap";
import type { SyncChange } from "../change";
import {
  type PullOutcome,
  type SyncGateway,
  UnreachableSyncGateway,
} from "../gateway";

const ids = new FakeIdGenerator();

function serverChange(seq: number, title: string): SyncChange {
  const id = ids.next();
  return {
    seq,
    aggregateId: id,
    snapshot: { id, title, status: "active", createdAt: 1, updatedAt: 1 },
  };
}

function gatewayWithPages(pages: readonly PullOutcome[]): SyncGateway & {
  pulls: number[];
} {
  const remaining = [...pages];
  const pulls: number[] = [];
  return {
    ...UnreachableSyncGateway,
    pulls,
    pull: async ({ since }) => {
      pulls.push(since);
      return (
        remaining.shift() ?? {
          kind: "unreachable",
          cause: new Error("no more pages"),
        }
      );
    },
  };
}

describe("bootstrap (IndexedDB)", () => {
  const get = setupTestContainer();

  it("rebuilds the store from a paged snapshot and sets the cursor to the head", async () => {
    const { container } = get();
    const gateway = gatewayWithPages([
      {
        kind: "ok",
        changes: [serverChange(1, "one"), serverChange(2, "two")],
        cursor: 2,
        hasMore: true,
      },
      {
        kind: "ok",
        changes: [serverChange(4, "four")],
        cursor: 9,
        hasMore: false,
      },
    ]);

    const outcome = await bootstrap(container, gateway, { pageSize: 2 });

    expect(outcome).toEqual({ kind: "done", cursor: 9 });
    expect(gateway.pulls).toEqual([0, 2]);
    const rows = await container.todoRepository.findAll();
    expect(rows.map((row) => row.title)).toEqual(["four", "two", "one"]);
    expect(await container.syncMetaRepository.getCursor()).toBe(9);
  });

  it("keeps the outbox and rebuilds aggregates that only exist locally", async () => {
    const { container, db } = get();
    const localId = ids.next();
    await createTodo({ container, input: { id: localId, title: "offline" } });
    const gateway = gatewayWithPages([
      {
        kind: "ok",
        changes: [serverChange(3, "remote")],
        cursor: 3,
        hasMore: false,
      },
    ]);

    const outcome = await bootstrap(container, gateway);

    expect(outcome.kind).toBe("done");
    const rows = await readTodoRows(db);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: localId, title: "offline" }),
        expect.objectContaining({ title: "remote", syncSeq: 3 }),
      ]),
    );
    const local = rows.find((row) => row.id === localId);
    expect(local !== undefined && "syncSeq" in local).toBe(false);
    expect(await readOutboxRows(db)).toHaveLength(1);
    expect(await container.outboxRepository.countUnprocessed()).toEqual({
      pending: 1,
      quarantined: 0,
    });
  });

  it("touches neither todos nor the cursor when a later page fails", async () => {
    const { container } = get();
    await createTodo({ container, input: { id: ids.next(), title: "keep" } });
    const gateway = gatewayWithPages([
      {
        kind: "ok",
        changes: [serverChange(1, "one")],
        cursor: 1,
        hasMore: true,
      },
      { kind: "unreachable", cause: new Error("dropped") },
    ]);

    const outcome = await bootstrap(container, gateway);

    expect(outcome.kind).toBe("unreachable");
    const rows = await container.todoRepository.findAll();
    expect(rows.map((row) => row.title)).toEqual(["keep"]);
    expect(await container.syncMetaRepository.getCursor()).toBeNull();
  });

  it.each([
    ["unauthorized", { kind: "unauthorized" }],
    ["outdated", { kind: "outdated" }],
  ] as const)("propagates %s", async (kind, page) => {
    const { container } = get();
    const outcome = await bootstrap(container, gatewayWithPages([page]));
    expect(outcome).toEqual({ kind });
    expect(await container.syncMetaRepository.getCursor()).toBeNull();
  });
});
