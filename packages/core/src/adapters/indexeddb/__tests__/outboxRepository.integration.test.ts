import { describeOutboxRepositoryContract } from "@repo/core/application/ports/__tests__/outboxRepository.contract";
import { createTodo } from "@repo/core/application/todo/createTodo";
import { processOutboxEvents } from "@repo/core/application/workers/eventRelayWorker";
import { type DomainEvent, EventId } from "@repo/core/domain/common/event";
import { TodoEvents } from "@repo/core/domain/todo/events";
import { TodoId } from "@repo/core/domain/todo/valueObject";
import { describe, expect, it, vi } from "vitest";
import { FakeIdGenerator } from "../../../application/__tests__/fakes";
import { readOutboxRows, setupTestContainer } from "./helpers";

const ids = new FakeIdGenerator();
const T0 = new Date("2026-01-01T00:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);

const claimArgs = (now: Date, limit = 10) => ({
  limit,
  now,
  workerId: "w1",
  leaseMs: 1_000,
});

describe("IndexedDbOutboxRepository", () => {
  const get = setupTestContainer();

  async function seed(count: number): Promise<string[]> {
    const { container } = get();
    const created: string[] = [];
    for (let i = 0; i < count; i++) {
      const id = ids.next();
      await createTodo({ container, input: { id, title: `t${i}` } });
      created.push(id);
    }
    return created;
  }

  it("refuses to save outside a unit of work", async () => {
    const { container } = get();
    await expect(
      container.outboxRepository.save([
        {
          id: EventId.create(ids.next()),
          ...TodoEvents.deleted(TodoId.create(ids.next()), T0),
        },
      ]),
    ).rejects.toThrow(/inside a UoW/);
  });

  it("claims pending rows in insertion order, honouring the limit", async () => {
    const aggregates = await seed(3);
    const { container } = get();

    const first = await container.outboxRepository.claimPending(
      claimArgs(at(0), 2),
    );
    expect(first.map((e) => e.aggregateId)).toEqual(aggregates.slice(0, 2));
    expect(first.every((e) => e.attempts === 0)).toBe(true);

    // Still leased: a second worker sees only the remaining row.
    const second = await container.outboxRepository.claimPending({
      ...claimArgs(at(10)),
      workerId: "w2",
    });
    expect(second.map((e) => e.aggregateId)).toEqual([aggregates[2]]);

    // Lease lapsed: the abandoned rows become claimable again.
    const third = await container.outboxRepository.claimPending(
      claimArgs(at(5_000)),
    );
    expect(third.map((e) => e.aggregateId)).toEqual(aggregates);
  });

  it("finalize marks processed rows and schedules or quarantines failures", async () => {
    await seed(3);
    const { container, db } = get();
    const claimed = await container.outboxRepository.claimPending(
      claimArgs(at(0)),
    );
    const [ok, retry, dead] = claimed.map((e) => EventId.create(e.id));
    if (!ok || !retry || !dead) throw new Error("expected 3 rows");

    await container.outboxRepository.finalize({
      processed: [ok],
      failures: [
        { id: retry, error: "transient", nextAttemptAt: at(60_000) },
        { id: dead, error: "poison", nextAttemptAt: null },
      ],
      released: [],
      now: at(1),
    });

    const rows = await readOutboxRows(db);
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get(ok)?.processedAt).toBe(at(1).getTime());
    expect(byId.get(ok)?.claimedAt).toBeNull();

    expect(byId.get(retry)?.attempts).toBe(1);
    expect(byId.get(retry)?.lastError).toBe("transient");
    expect(byId.get(retry)?.nextAttemptAt).toBe(at(60_000).getTime());
    expect(byId.get(retry)?.failedAt).toBeNull();

    expect(byId.get(dead)?.attempts).toBe(1);
    expect(byId.get(dead)?.failedAt).toBe(at(1).getTime());

    // Neither the processed row, the backed-off row, nor the quarantined
    // row is claimable right now.
    const next = await container.outboxRepository.claimPending(
      claimArgs(at(2)),
    );
    expect(next).toHaveLength(0);

    // Once the backoff elapses only the retry row comes back.
    const later = await container.outboxRepository.claimPending(
      claimArgs(at(60_001)),
    );
    expect(later.map((e) => e.id)).toEqual([retry]);
    expect(later[0]?.attempts).toBe(1);
  });

  it("pruneProcessed deletes only processed rows older than the cutoff", async () => {
    await seed(2);
    const { container, db } = get();
    const claimed = await container.outboxRepository.claimPending(
      claimArgs(at(0)),
    );
    const [oldOne, newOne] = claimed.map((e) => EventId.create(e.id));
    if (!oldOne || !newOne) throw new Error("expected 2 rows");

    await container.outboxRepository.finalize({
      processed: [oldOne],
      failures: [],
      released: [],
      now: at(0),
    });
    await container.outboxRepository.finalize({
      processed: [newOne],
      failures: [],
      released: [],
      now: at(10_000),
    });

    const { deleted } = await container.outboxRepository.pruneProcessed(
      at(5_000),
    );
    expect(deleted).toBe(1);
    const rows = await readOutboxRows(db);
    expect(rows.map((row) => row.id)).toEqual([newOne]);
  });

  it("drives processOutboxEvents end to end as the relay container", async () => {
    const aggregates = await seed(2);
    const { container, db } = get();
    const dispatch = vi.fn(async (events: readonly DomainEvent[]) =>
      events.map((event) => ({ kind: "success" as const, id: event.id })),
    );

    const { processed } = await processOutboxEvents(container, dispatch);

    expect(processed).toBe(2);
    expect(dispatch).toHaveBeenCalledTimes(1);
    const dispatched = dispatch.mock.calls[0]?.[0] ?? [];
    expect(dispatched.map((e) => e.aggregateId)).toEqual(aggregates);
    const rows = await readOutboxRows(db);
    expect(rows.every((row) => row.processedAt !== null)).toBe(true);
  });
});

describeOutboxRepositoryContract("IndexedDB", () => {
  const get = setupTestContainer();
  return () => get().container;
});
