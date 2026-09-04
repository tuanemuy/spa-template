import type { UnitOfWorkProvider } from "@repo/core/application/execution/unitOfWork";
import type { IdGenerator } from "@repo/core/application/ports/idGenerator";
import type { OutboxRepository } from "@repo/core/application/ports/outboxRepository";
import { type EventDraft, EventId } from "@repo/core/domain/common/event";
import { type TodoEvent, TodoEvents } from "@repo/core/domain/todo/events";
import { TodoId, TodoTitle } from "@repo/core/domain/todo/valueObject";
import { describe, expect, it } from "vitest";

export type OutboxContractContainer = Readonly<{
  outboxRepository: OutboxRepository;
  unitOfWorkProvider: UnitOfWorkProvider;
  idGenerator: IdGenerator;
}>;

type EventKind = "created" | "toggled" | "renamed";

const T0 = new Date("2026-01-01T00:00:00.000Z");
const at = (ms: number): Date => new Date(T0.getTime() + ms);

const claimArgs = (now: Date, limit = 10) => ({
  limit,
  now,
  workerId: "w1",
  leaseMs: 60_000,
});

function draftOf(
  kind: EventKind,
  id: TodoId,
  title: TodoTitle,
): EventDraft<TodoEvent> {
  switch (kind) {
    case "created":
      return TodoEvents.created(id, title, T0);
    case "toggled":
      return TodoEvents.statusChanged(id, "completed", T0);
    case "renamed":
      return TodoEvents.renamed(id, TodoTitle.create("t2"), T0);
  }
}

/**
 * Aggregate-level scheduling contract of `OutboxRepository`, run against
 * every adapter. `setup` registers the suite hooks and returns a getter
 * for the per-test container.
 */
export function describeOutboxRepositoryContract(
  name: string,
  setup: () => () => OutboxContractContainer,
): void {
  describe(`${name}: OutboxRepository aggregate contract`, () => {
    const get = setup();

    // One unit of work per aggregate so insertion order across
    // aggregates follows call order.
    async function seed(kinds: readonly EventKind[]): Promise<string> {
      const { unitOfWorkProvider, idGenerator } = get();
      const id = TodoId.create(idGenerator.next());
      const title = TodoTitle.create("t");
      const drafts = kinds.map((kind) => draftOf(kind, id, title));
      await unitOfWorkProvider.run(async ({ collectEvents }) => {
        collectEvents(drafts);
      });
      return id;
    }

    const eventIds = (
      entries: readonly { id: string }[],
      aggregateId: string,
      all: readonly { id: string; aggregateId: string }[] = entries as never,
    ): EventId[] =>
      all
        .filter((e) => e.aggregateId === aggregateId)
        .map((e) => EventId.create(e.id));

    it("holds back an aggregate whose head row is backing off", async () => {
      const a = await seed(["created", "toggled"]);
      const b = await seed(["created"]);
      const { outboxRepository } = get();

      const claimed = await outboxRepository.claimPending(claimArgs(at(0)));
      expect(claimed.map((e) => [e.type, e.aggregateId])).toEqual([
        ["todo.created", a],
        ["todo.statusChanged", a],
        ["todo.created", b],
      ]);
      const [aCreated, aToggled] = eventIds(claimed, a, claimed);
      const [bCreated] = eventIds(claimed, b, claimed);
      if (!aCreated || !aToggled || !bCreated) throw new Error("seed");

      await outboxRepository.finalize({
        processed: [bCreated],
        failures: [
          { id: aCreated, error: "transient", nextAttemptAt: at(60_000) },
        ],
        released: [aToggled],
        now: at(1),
      });

      // `aToggled` is due and unclaimed, but its head is backing off.
      expect(await outboxRepository.claimPending(claimArgs(at(2)))).toEqual([]);

      const later = await outboxRepository.claimPending(claimArgs(at(60_001)));
      expect(later.map((e) => [e.id, e.attempts])).toEqual([
        [aCreated, 1],
        [aToggled, 0],
      ]);
    });

    it("claims whole aggregates and never splits one across batches", async () => {
      const a = await seed(["created", "toggled", "renamed"]);
      const b = await seed(["created"]);
      const { outboxRepository } = get();

      // The first aggregate is taken in full even past the limit…
      const first = await outboxRepository.claimPending(claimArgs(at(0), 2));
      expect(first.map((e) => e.aggregateId)).toEqual([a, a, a]);

      // …and a following aggregate waits for the next batch.
      const second = await outboxRepository.claimPending(claimArgs(at(1), 2));
      expect(second.map((e) => e.aggregateId)).toEqual([b]);
    });

    it("stops before an aggregate that would exceed the limit", async () => {
      const a = await seed(["created"]);
      const b = await seed(["created", "toggled"]);
      const { outboxRepository } = get();

      const first = await outboxRepository.claimPending(claimArgs(at(0), 2));
      expect(first.map((e) => e.aggregateId)).toEqual([a]);

      const second = await outboxRepository.claimPending(claimArgs(at(1), 2));
      expect(second.map((e) => e.aggregateId)).toEqual([b, b]);
    });

    async function quarantineA(): Promise<{
      a: string;
      aIds: readonly EventId[];
    }> {
      const a = await seed(["created", "toggled", "renamed"]);
      const b = await seed(["created"]);
      const { outboxRepository } = get();
      const claimed = await outboxRepository.claimPending(claimArgs(at(0)));
      const aIds = eventIds(claimed, a, claimed);
      const [bCreated] = eventIds(claimed, b, claimed);
      const [aCreated, ...rest] = aIds;
      if (!aCreated || !bCreated) throw new Error("seed");
      await outboxRepository.finalize({
        processed: [bCreated],
        failures: [{ id: aCreated, error: "poison", nextAttemptAt: null }],
        released: rest,
        now: at(1),
      });
      return { a, aIds };
    }

    it("cascades a quarantine to the aggregate's later rows", async () => {
      const { a, aIds } = await quarantineA();
      const { outboxRepository } = get();

      const held = await outboxRepository.listQuarantined();
      expect(held).toHaveLength(1);
      const [group] = held;
      expect(group?.aggregateId).toBe(a);
      expect(group?.entries.map((e) => e.id)).toEqual(aIds);
      expect(group?.entries.map((e) => e.type)).toEqual([
        "todo.created",
        "todo.statusChanged",
        "todo.renamed",
      ]);
      expect(group?.entries[0]?.attempts).toBe(1);
      expect(group?.entries[0]?.lastError).toBe("poison");
      expect(group?.entries[1]?.attempts).toBe(0);
      expect(
        group?.entries.every((e) => e.failedAt.getTime() === at(1).getTime()),
      ).toBe(true);

      expect(await outboxRepository.countUnprocessed()).toEqual({
        pending: 0,
        quarantined: 3,
      });
      expect(await outboxRepository.claimPending(claimArgs(at(2)))).toEqual([]);
    });

    it("re-dispatches a requeued aggregate in insertion order with a fresh budget", async () => {
      const { a, aIds } = await quarantineA();
      const { outboxRepository } = get();

      await outboxRepository.requeueQuarantined(a);

      expect(await outboxRepository.listQuarantined()).toEqual([]);
      expect(await outboxRepository.countUnprocessed()).toEqual({
        pending: 3,
        quarantined: 0,
      });
      const claimed = await outboxRepository.claimPending(claimArgs(at(2)));
      expect(claimed.map((e) => e.id)).toEqual(aIds);
      expect(claimed.every((e) => e.attempts === 0)).toBe(true);
    });

    it("discards a quarantined aggregate's rows", async () => {
      const { a } = await quarantineA();
      const { outboxRepository } = get();

      await outboxRepository.discardQuarantined(a);

      expect(await outboxRepository.listQuarantined()).toEqual([]);
      expect(await outboxRepository.countUnprocessed()).toEqual({
        pending: 0,
        quarantined: 0,
      });
      expect(await outboxRepository.claimPending(claimArgs(at(2)))).toEqual([]);
    });

    it("released rows keep their attempts and are claimable right away", async () => {
      const a = await seed(["created"]);
      const { outboxRepository } = get();

      const claimed = await outboxRepository.claimPending(claimArgs(at(0)));
      const [aCreated] = eventIds(claimed, a, claimed);
      if (!aCreated) throw new Error("seed");

      await outboxRepository.finalize({
        processed: [],
        failures: [],
        released: [aCreated],
        now: at(1),
      });

      // Still inside the lease window of the first claim, yet claimable:
      // the release cleared the claim without counting a failure.
      const again = await outboxRepository.claimPending(claimArgs(at(2)));
      expect(again.map((e) => [e.id, e.attempts])).toEqual([[aCreated, 0]]);
      expect(await outboxRepository.countUnprocessed()).toEqual({
        pending: 1,
        quarantined: 0,
      });
    });
  });
}
