import { createSyncServerContainer } from "@repo/core/application/di/syncServer";
import type { SyncStore } from "@repo/core/application/ports/syncStore";
import { EventId } from "@repo/core/domain/common/event";
import { Todo, TodoState } from "@repo/core/domain/todo/entity";
import { TodoId, TodoTitle } from "@repo/core/domain/todo/valueObject";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  FakeIdGenerator,
  FakeLogger,
} from "../../../application/__tests__/fakes";
import { createTestDatabase, type TestDatabase } from "./helpers";

const ids = new FakeIdGenerator();
const T0 = new Date("2026-01-01T00:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);

describe("LibsqlSyncStore", () => {
  let libsql: TestDatabase;
  let store: SyncStore;

  beforeEach(async () => {
    libsql = await createTestDatabase();
    store = createSyncServerContainer({
      db: libsql.db,
      logger: new FakeLogger(),
    }).syncStore;
  });
  afterEach(() => libsql.close());

  async function write(state: TodoState): Promise<number> {
    return store.apply((ctx) => ctx.writeState(state));
  }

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

    const page = await store.pull({ since: 0, limit: 10 });
    expect(page.kind).toBe("page");
    if (page.kind !== "page") return;
    expect(page.changes.map((c) => c.seq)).toEqual([2, 3]);
    expect(page.cursor).toBe(3);
    expect(page.hasMore).toBe(false);
  });

  it("pages in seq order and points the cursor at the last returned seq", async () => {
    for (let i = 0; i < 5; i++) await write(live(`t${i}`));

    const first = await store.pull({ since: 0, limit: 2 });
    if (first.kind !== "page") throw new Error("expected a page");
    expect(first.changes.map((c) => c.seq)).toEqual([1, 2]);
    expect(first).toMatchObject({ cursor: 2, hasMore: true });

    const second = await store.pull({ since: first.cursor, limit: 2 });
    if (second.kind !== "page") throw new Error("expected a page");
    expect(second.changes.map((c) => c.seq)).toEqual([3, 4]);

    const third = await store.pull({ since: second.cursor, limit: 2 });
    if (third.kind !== "page") throw new Error("expected a page");
    expect(third.changes.map((c) => c.seq)).toEqual([5]);
    expect(third).toMatchObject({ cursor: 5, hasMore: false });
  });

  it("omits tombstones from a full pull but not from an incremental one", async () => {
    const a = live("a");
    await write(a);
    await write(live("b"));
    await write(TodoState.tombstone(a.id, at(1)));

    const full = await store.pull({ since: 0, limit: 10 });
    if (full.kind !== "page") throw new Error("expected a page");
    expect(full.changes.map((c) => c.seq)).toEqual([2]);
    expect(full.cursor).toBe(3);

    const incremental = await store.pull({ since: 2, limit: 10 });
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

    expect((await store.pull({ since: 1, limit: 10 })).kind).toBe("gone");
    expect((await store.pull({ since: 2, limit: 10 })).kind).toBe("gone");
    const fresh = await store.pull({ since: 3, limit: 10 });
    expect(fresh.kind).toBe("page");
    if (fresh.kind !== "page") return;
    expect(fresh.changes.map((c) => c.seq)).toEqual([4]);
    expect((await store.pull({ since: 0, limit: 10 })).kind).toBe("page");
    // The pruned row no longer occupies a seq, but the counter keeps going.
    expect(await write(live("d"))).toBe(5);
  });

  it("keeps processed event ids until they are pruned", async () => {
    const id = EventId.create(ids.next());
    await store.apply((ctx) => ctx.markProcessed(id));
    expect(await store.apply((ctx) => ctx.isProcessed(id))).toBe(true);

    await store.pruneProcessedEvents(new Date(Date.now() + 60_000));
    expect(await store.apply((ctx) => ctx.isProcessed(id))).toBe(false);
  });

  it("findState returns tombstones, findChange reports them as null snapshots", async () => {
    const a = live("a");
    await write(a);
    await write(TodoState.tombstone(a.id, at(5)));

    const stored = await store.apply((ctx) =>
      ctx.findState(TodoId.create(a.id)),
    );
    expect(stored?.syncSeq).toBe(2);
    expect(stored?.state.status).toBe("deleted");
    expect(await store.findChange(a.id)).toEqual({
      seq: 2,
      aggregateId: a.id,
      snapshot: null,
    });
    expect(await store.findChange(ids.next())).toBeNull();
  });
});

function TodoTitleOf(raw: string): Todo["title"] {
  return raw as Todo["title"];
}
