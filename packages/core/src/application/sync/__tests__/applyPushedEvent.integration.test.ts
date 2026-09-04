import {
  createTestContainer as createLibsqlTestContainer,
  type TestContainer as LibsqlTestContainer,
} from "@repo/core/adapters/libsql/__tests__/helpers";
import { createSyncServerContainer } from "@repo/core/application/di/syncServer";
import type { SyncServerContainer } from "@repo/core/application/di/types";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeIdGenerator, FakeLogger } from "../../__tests__/fakes";
import { createPushApplier, type PushApplier } from "../applyPushedEvent";
import type { SyncChange } from "../change";
import type { WireEvent } from "../wire";

const ids = new FakeIdGenerator();
const T0 = 1_000;

function wire(
  type: string,
  aggregateId: string,
  payload: Record<string, unknown>,
  occurredAt = T0,
): WireEvent {
  return { id: ids.next(), type, aggregateId, occurredAt, payload };
}

const created = (id: string, title = "a") =>
  wire("todo.created", id, { todoId: id, title });
const renamed = (id: string, title: string, at = T0) =>
  wire("todo.renamed", id, { todoId: id, title }, at);
const toggled = (id: string, completed: boolean, at = T0) =>
  wire("todo.toggled", id, { todoId: id, completed }, at);
const deleted = (id: string) => wire("todo.deleted", id, { todoId: id });

describe("applyPushedEvent (libSQL)", () => {
  let libsql: LibsqlTestContainer;
  let server: SyncServerContainer;
  let applier: PushApplier;
  let published: SyncChange[];

  beforeEach(async () => {
    libsql = await createLibsqlTestContainer();
    server = createSyncServerContainer({
      db: libsql.db,
      logger: new FakeLogger(),
    });
    published = [];
    applier = createPushApplier(server, {
      onCommitted: (change) => published.push(change),
    });
  });
  afterEach(() => libsql.close());

  async function push(...events: WireEvent[]) {
    const results = [];
    for (const event of events) results.push(await applier.apply(event));
    return results;
  }

  const snapshotOf = async (id: string) =>
    (await server.syncStore.findChange(id))?.snapshot ?? null;

  it("applies `created` → `renamed` from one batch in array order", async () => {
    const id = ids.next();
    const results = await push(created(id), renamed(id, "b"));

    expect(results.map((r) => r.kind)).toEqual(["applied", "applied"]);
    expect(await snapshotOf(id)).toMatchObject({ title: "b" });
    expect(published.map((c) => c.seq)).toEqual([1, 2]);
  });

  it("toggle and rename commute", async () => {
    const a = ids.next();
    const b = ids.next();
    await push(created(a), toggled(a, true), renamed(a, "x"));
    await push(created(b), renamed(b, "x"), toggled(b, true));

    const [sa, sb] = [await snapshotOf(a), await snapshotOf(b)];
    expect(sa).toMatchObject({ title: "x", status: "completed" });
    expect(sb).toMatchObject({ title: "x", status: "completed" });
    expect(sa?.updatedAt).toBe(sb?.updatedAt);
  });

  it("resolves a same-field conflict to arrival order (last writer wins)", async () => {
    const a = ids.next();
    const b = ids.next();
    // Arrival order, not `occurredAt`, decides: the later-stamped rename
    // arrives first on `b` and still loses.
    await push(created(a), renamed(a, "x", T0 + 10), renamed(a, "y", T0 + 5));
    await push(created(b), renamed(b, "y", T0 + 5), renamed(b, "x", T0 + 10));

    expect(await snapshotOf(a)).toMatchObject({ title: "y" });
    expect(await snapshotOf(b)).toMatchObject({ title: "x" });
  });

  it("a tombstone wins over everything that follows it", async () => {
    const id = ids.next();
    const results = await push(
      created(id),
      deleted(id),
      renamed(id, "late"),
      toggled(id, true),
    );

    expect(results.map((r) => r.kind)).toEqual([
      "applied",
      "applied",
      "noop",
      "noop",
    ]);
    const change = await server.syncStore.findChange(id);
    expect(change?.snapshot).toBeNull();
    expect(change?.seq).toBe(2);
  });

  it("answers `noop` to a re-delivered event without assigning a seq", async () => {
    const id = ids.next();
    const event = created(id);
    const [first, second] = await push(event, event);

    expect(first?.kind).toBe("applied");
    expect(second?.kind).toBe("noop");
    expect(published).toHaveLength(1);
  });

  it("reports `retryable` for an aggregate it has never seen", async () => {
    const id = ids.next();
    const [result] = await push(toggled(id, true));

    expect(result).toMatchObject({
      kind: "retryable",
      reason: "AGGREGATE_MISSING",
    });
    expect(await server.syncStore.findChange(id)).toBeNull();
    // Not recorded as processed: the same event must succeed once
    // `created` has arrived.
    const [later] = await push(created(id), toggled(id, true));
    expect(later?.kind).toBe("applied");
  });

  it("rejects a payload the domain refuses, carrying the server's current view", async () => {
    const id = ids.next();
    await push(created(id, "keep"));
    const [result] = await push(renamed(id, "x".repeat(141)));

    expect(result?.kind).toBe("rejected");
    if (result?.kind !== "rejected") return;
    expect(result.reason).toMatch(/^business: TODO_TITLE_TOO_LONG/);
    expect(result.change).toMatchObject({
      seq: 1,
      aggregateId: id,
      snapshot: { title: "keep" },
    });
    expect(published).toHaveLength(1);
  });

  it("rejects shape violations without touching the store", async () => {
    const id = ids.next();
    const other = ids.next();
    const results = await push(
      wire("todo.exploded", id, { todoId: id }),
      { ...created(id), id: "not-a-uuid" },
      { ...created(id), aggregateId: "not-a-uuid" },
      wire("todo.created", id, { todoId: other, title: "a" }),
      wire("todo.toggled", id, { todoId: id, completed: "yes" }),
    );

    expect(results.every((r) => r.kind === "rejected")).toBe(true);
    expect(results.map((r) => (r.kind === "rejected" ? r.reason : ""))).toEqual(
      [
        expect.stringMatching(/^validation: UNKNOWN_EVENT_TYPE/),
        "validation: MALFORMED_ID",
        "validation: MALFORMED_ID",
        "validation: AGGREGATE_ID_MISMATCH",
        expect.stringMatching(/^validation: /),
      ],
    );
    expect(await server.syncStore.findChange(id)).toBeNull();
    expect(published).toHaveLength(0);
  });

  it("publishes committed changes once each, in seq order, across interleaved pushes", async () => {
    const aggregates = Array.from({ length: 8 }, () => ids.next());
    await Promise.all(
      aggregates.flatMap((id) => [
        applier.apply(created(id)),
        applier.apply(renamed(id, "z")),
      ]),
    );

    expect(published.map((c) => c.seq)).toEqual(
      Array.from({ length: 16 }, (_, i) => i + 1),
    );
    for (const id of aggregates) {
      expect(await snapshotOf(id)).toMatchObject({ title: "z" });
    }
  });
});
