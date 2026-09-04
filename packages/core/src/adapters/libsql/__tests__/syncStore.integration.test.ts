import { createSyncServerContainer } from "@repo/core/application/di/syncServer";
import { ConflictError } from "@repo/core/application/errors";
import type { SyncStore } from "@repo/core/application/ports/syncStore";
import { EventId } from "@repo/core/domain/common/event";
import { Todo, TodoState } from "@repo/core/domain/todo/entity";
import { TodoId, TodoTitle } from "@repo/core/domain/todo/valueObject";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  FakeIdGenerator,
  FakeLogger,
} from "../../../application/__tests__/fakes";
import {
  createTestDatabase,
  seedWorkspace,
  type TestDatabase,
} from "./helpers";

const ids = new FakeIdGenerator();
const T0 = new Date("2026-01-01T00:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const W = "workspace-a";
const OTHER = "workspace-b";

describe("LibsqlSyncStore", () => {
  let libsql: TestDatabase;
  let store: SyncStore;

  beforeEach(async () => {
    libsql = await createTestDatabase();
    await seedWorkspace(libsql.db, { id: W });
    await seedWorkspace(libsql.db, { id: OTHER });
    store = createSyncServerContainer({
      db: libsql.db,
      logger: new FakeLogger(),
    }).syncStore;
  });
  afterEach(() => libsql.close());

  async function write(state: TodoState, workspaceId = W): Promise<number> {
    return store.apply(workspaceId, (ctx) => ctx.writeState(state));
  }

  const pull = (since: number, limit: number, workspaceId = W) =>
    store.pull({ workspaceId, since, limit });

  function live(title: string): Todo {
    return Todo.create(
      { id: TodoId.create(ids.next()), title: TodoTitle.create(title) },
      T0,
    ).entity;
  }

  it("assigns strictly increasing seqs and serves the head cursor", async () => {
    const a = live("a");
    const b = live("b");
    expect(await write(a)).toBe(1);
    expect(await write(b)).toBe(2);
    expect(await write({ ...a, title: TodoTitleOf("a2") })).toBe(3);

    const page = await pull(0, 10);
    expect(page.kind).toBe("page");
    if (page.kind !== "page") return;
    expect(page.changes.map((c) => c.seq)).toEqual([2, 3]);
    expect(page.cursor).toBe(3);
    expect(page.hasMore).toBe(false);
  });

  it("pages in seq order and points the cursor at the last returned seq", async () => {
    for (let i = 0; i < 5; i++) await write(live(`t${i}`));

    const first = await pull(0, 2);
    if (first.kind !== "page") throw new Error("expected a page");
    expect(first.changes.map((c) => c.seq)).toEqual([1, 2]);
    expect(first).toMatchObject({ cursor: 2, hasMore: true });

    const second = await pull(first.cursor, 2);
    if (second.kind !== "page") throw new Error("expected a page");
    expect(second.changes.map((c) => c.seq)).toEqual([3, 4]);

    const third = await pull(second.cursor, 2);
    if (third.kind !== "page") throw new Error("expected a page");
    expect(third.changes.map((c) => c.seq)).toEqual([5]);
    expect(third).toMatchObject({ cursor: 5, hasMore: false });
  });

  it("omits tombstones from a full pull but not from an incremental one", async () => {
    const a = live("a");
    await write(a);
    await write(live("b"));
    await write(TodoState.tombstone(a.id, at(1)));

    const full = await pull(0, 10);
    if (full.kind !== "page") throw new Error("expected a page");
    expect(full.changes.map((c) => c.seq)).toEqual([2]);
    expect(full.cursor).toBe(3);

    const incremental = await pull(2, 10);
    if (incremental.kind !== "page") throw new Error("expected a page");
    expect(incremental.changes).toEqual([
      { seq: 3, aggregateId: a.id, snapshot: null },
    ]);
  });

  it("answers `gone` to cursors older than a pruned tombstone", async () => {
    const a = live("a");
    await write(a);
    await write(live("b"));
    await write(TodoState.tombstone(a.id, at(1)));
    await write(live("c"));

    expect(await store.pruneTombstones(at(1_000))).toEqual({ deleted: 1 });

    expect((await pull(1, 10)).kind).toBe("gone");
    expect((await pull(2, 10)).kind).toBe("gone");
    const fresh = await pull(3, 10);
    expect(fresh.kind).toBe("page");
    if (fresh.kind !== "page") return;
    expect(fresh.changes.map((c) => c.seq)).toEqual([4]);
    expect((await pull(0, 10)).kind).toBe("page");
    // The pruned row no longer occupies a seq, but the counter keeps going.
    expect(await write(live("d"))).toBe(5);
  });

  it("keeps processed event ids until they are pruned", async () => {
    const id = EventId.create(ids.next());
    await store.apply(W, (ctx) => ctx.markProcessed(id));
    expect(await store.apply(W, (ctx) => ctx.isProcessed(id))).toBe(true);

    await store.pruneProcessedEvents(new Date(Date.now() + 60_000));
    expect(await store.apply(W, (ctx) => ctx.isProcessed(id))).toBe(false);
  });

  it("findState returns tombstones, findChange reports them as null snapshots", async () => {
    const a = live("a");
    await write(a);
    await write(TodoState.tombstone(a.id, at(5)));

    const stored = await store.apply(W, (ctx) =>
      ctx.findState(TodoId.create(a.id)),
    );
    expect(stored?.syncSeq).toBe(2);
    expect(stored?.state.status).toBe("deleted");
    expect(await store.findChange(W, a.id)).toEqual({
      seq: 2,
      aggregateId: a.id,
      snapshot: null,
    });
    expect(await store.findChange(W, ids.next())).toBeNull();
  });

  it("partitions rows by workspace while the seq stays global", async () => {
    const a = live("a");
    const b = live("b");
    expect(await write(a, W)).toBe(1);
    expect(await write(b, OTHER)).toBe(2);

    const mine = await pull(0, 10, W);
    if (mine.kind !== "page") throw new Error("expected a page");
    expect(mine.changes.map((c) => c.aggregateId)).toEqual([a.id]);
    // The cursor is the server head, not this workspace's last seq.
    expect(mine.cursor).toBe(2);

    const theirs = await pull(0, 10, OTHER);
    if (theirs.kind !== "page") throw new Error("expected a page");
    expect(theirs.changes.map((c) => c.aggregateId)).toEqual([b.id]);

    expect(
      await store.apply(OTHER, (ctx) => ctx.findState(TodoId.create(a.id))),
    ).toBeNull();
    expect(await store.findChange(OTHER, a.id)).toBeNull();
  });

  it("refuses to write an aggregate that belongs to another workspace", async () => {
    const a = live("a");
    await write(a, W);

    await expect(
      write({ ...a, title: TodoTitleOf("stolen") }, OTHER),
    ).rejects.toMatchObject({ code: "AGGREGATE_FOREIGN" });
    await expect(
      write(TodoState.tombstone(a.id, at(1)), OTHER),
    ).rejects.toBeInstanceOf(ConflictError);

    expect(await store.findChange(W, a.id)).toMatchObject({
      seq: 1,
      snapshot: { title: "a" },
    });
  });
});

function TodoTitleOf(raw: string): Todo["title"] {
  return raw as Todo["title"];
}
