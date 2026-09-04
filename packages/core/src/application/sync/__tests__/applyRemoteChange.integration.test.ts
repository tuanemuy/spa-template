import "fake-indexeddb/auto";
import {
  readTodoRows,
  setupTestContainer,
} from "@repo/core/adapters/indexeddb/__tests__/helpers";
import { describe, expect, it } from "vitest";
import { FakeIdGenerator } from "../../__tests__/fakes";
import { createTodo } from "../../todo/createTodo";
import { renameTodo } from "../../todo/renameTodo";
import { applyRemoteChange } from "../applyRemoteChange";
import type { SyncChange, TodoSnapshot } from "../change";

const ids = new FakeIdGenerator();
const T0 = 1_000;

function snapshot(
  id: string,
  overrides: Partial<TodoSnapshot> = {},
): TodoSnapshot {
  return {
    id,
    title: "server",
    status: "active",
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  };
}

function change(
  seq: number,
  id: string,
  snap: TodoSnapshot | null = snapshot(id),
): SyncChange {
  return { seq, aggregateId: id, snapshot: snap };
}

describe("applyRemoteChange (IndexedDB)", () => {
  const get = setupTestContainer();

  async function quarantineAll(aggregateId: string): Promise<void> {
    const { container } = get();
    const claimed = await container.outboxRepository.claimPending({
      limit: 100,
      now: new Date(),
      workerId: "test",
      leaseMs: 1_000,
    });
    const head = claimed.find((row) => row.aggregateId === aggregateId);
    if (head === undefined) throw new Error("nothing to quarantine");
    await container.outboxRepository.finalize({
      processed: [],
      failures: [{ id: head.id, error: "rejected", nextAttemptAt: null }],
      released: claimed
        .filter((row) => row.aggregateId !== aggregateId)
        .map((row) => row.id as never),
      now: new Date(),
    });
  }

  it("writes a foreign change and advances the cursor", async () => {
    const { container, db } = get();
    const id = ids.next();

    const result = await applyRemoteChange(container, change(5, id), {
      advanceCursor: true,
    });

    expect(result).toEqual({ kind: "applied" });
    expect(await readTodoRows(db)).toEqual([
      expect.objectContaining({ id, title: "server", syncSeq: 5 }),
    ]);
    expect(await container.syncMetaRepository.getCursor()).toBe(5);
  });

  it("ignores a change older than the row's syncSeq and re-applies one at the same seq", async () => {
    const { container } = get();
    const id = ids.next();
    await applyRemoteChange(container, change(5, id), { advanceCursor: true });

    const older = await applyRemoteChange(
      container,
      change(4, id, snapshot(id, { title: "stale" })),
      { advanceCursor: true },
    );
    const same = await applyRemoteChange(container, change(5, id), {
      advanceCursor: true,
    });

    expect(older).toEqual({ kind: "ignored" });
    expect(same).toEqual({ kind: "applied" });
    const [row] = await container.todoRepository.findAll();
    expect(row?.title).toBe("server");
    expect(await container.syncMetaRepository.getCursor()).toBe(5);
  });

  it("applies the echo of a local push without clearing the pending row", async () => {
    const { container, db } = get();
    const id = ids.next();
    const { todo } = await createTodo({
      container,
      input: { id, title: "mine" },
    });

    const echo = change(
      1,
      id,
      snapshot(id, {
        title: "mine",
        createdAt: new Date(todo.createdAt).getTime(),
        updatedAt: new Date(todo.updatedAt).getTime(),
      }),
    );
    await applyRemoteChange(container, echo, { advanceCursor: true });

    expect(await container.outboxRepository.countUnprocessed()).toEqual({
      pending: 1,
      quarantined: 0,
    });
    expect(await readTodoRows(db)).toEqual([
      expect.objectContaining({ id, title: "mine", syncSeq: 1 }),
    ]);
  });

  it("replays pending local edits on top of another client's change", async () => {
    const { container } = get();
    const id = ids.next();
    await createTodo({ container, input: { id, title: "a" } });
    await renameTodo({ container, input: { id, title: "b" } });

    // The server saw `created` (title "a") and someone else's toggle.
    await applyRemoteChange(
      container,
      change(7, id, snapshot(id, { title: "a", status: "completed" })),
      { advanceCursor: true },
    );

    const [row] = await container.todoRepository.findAll();
    expect(row).toMatchObject({ title: "b", status: "completed" });
  });

  it("rolls back to the server's view without folding quarantined rows or moving the cursor", async () => {
    const { container } = get();
    const id = ids.next();
    await createTodo({ container, input: { id, title: "a" } });
    await renameTodo({ container, input: { id, title: "rejected" } });
    await container.syncMetaRepository.setCursor(3);
    await quarantineAll(id);

    const result = await applyRemoteChange(
      container,
      change(2, id, snapshot(id, { title: "a" })),
      { advanceCursor: false },
    );

    expect(result).toEqual({ kind: "applied" });
    const [row] = await container.todoRepository.findAll();
    expect(row?.title).toBe("a");
    expect(await container.syncMetaRepository.getCursor()).toBe(3);
  });

  it("turns a null snapshot into a tombstone the readers skip", async () => {
    const { container } = get();
    const id = ids.next();
    await applyRemoteChange(container, change(1, id), { advanceCursor: true });

    await applyRemoteChange(container, change(2, id, null), {
      advanceCursor: true,
    });

    expect(await container.todoRepository.findAll()).toEqual([]);
    const [state] = await container.todoRepository.findStates([id as never]);
    expect(state?.status).toBe("deleted");
    expect(await container.syncMetaRepository.getCursor()).toBe(2);
  });
});
