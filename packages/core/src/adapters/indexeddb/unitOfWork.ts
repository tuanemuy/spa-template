import type {
  UnitOfWorkContext,
  UnitOfWorkProvider,
} from "@repo/core/application/execution/unitOfWork";
import type { Clock } from "@repo/core/application/ports/clock";
import type { IdGenerator } from "@repo/core/application/ports/idGenerator";
import {
  NoopRelayTrigger,
  type RelayTrigger,
} from "@repo/core/application/ports/relayTrigger";
import {
  attachEventIds,
  type DomainEvent,
  EventId,
} from "@repo/core/domain/common/event";
import type { IndexedDbDatabase } from "./client";
import { mapIdbError } from "./helpers";
import { IndexedDbOutboxRepository } from "./outboxRepository";
import { IndexedDbTodoRepository } from "./todoRepository";

/**
 * IndexedDB `UnitOfWorkProvider`. One `run` is one `readwrite`
 * transaction spanning `todos` and `outbox`, so the aggregate write and
 * the outbox append either both land or neither does.
 *
 * Two IndexedDB rules shape the contract:
 *
 * - A transaction auto-commits as soon as control returns to the event
 *   loop with no request in flight. `fn` must therefore only `await`
 *   repository calls on `ctx`; awaiting anything else (a fetch, a timer,
 *   an unrelated promise) commits the transaction early and every later
 *   repository call fails with a `SystemError`.
 * - There is no explicit commit; the transaction completes on its own.
 *   `run` waits for that completion (`tx.done`) before resolving, so the
 *   caller sees durable state, and calls `tx.abort()` when `fn` throws
 *   so partial writes are discarded.
 */
export class IndexedDbUnitOfWorkProvider implements UnitOfWorkProvider {
  constructor(
    private readonly db: IndexedDbDatabase,
    private readonly clock: Clock,
    private readonly idGenerator: IdGenerator,
    // Default no-op so relay contexts can construct without a trigger.
    private readonly relayTrigger: RelayTrigger = NoopRelayTrigger,
  ) {}

  async run<T>(fn: (ctx: UnitOfWorkContext) => Promise<T>): Promise<T> {
    const tx = this.db.transaction(["todos", "outbox"], "readwrite");
    // Attach a handler up front: an aborted transaction rejects `done`,
    // and nobody awaits it on the failure path.
    const done = tx.done;
    done.catch(() => {});

    const todoRepository = new IndexedDbTodoRepository(
      tx.objectStore("todos"),
      this.clock,
      this.idGenerator,
    );
    const outbox = new IndexedDbOutboxRepository(
      this.db,
      this.clock,
      this.idGenerator,
      tx.objectStore("outbox"),
    );

    const collected: DomainEvent[] = [];
    const ctx: UnitOfWorkContext = {
      todoRepository,
      // EventId is minted here so domain factories stay identity-less.
      collectEvents: (drafts) => {
        collected.push(
          ...attachEventIds(drafts, () =>
            EventId.create(this.idGenerator.next()),
          ),
        );
      },
    };

    let result: T;
    try {
      result = await fn(ctx);
      if (collected.length > 0) {
        await outbox.save(collected);
      }
    } catch (error) {
      abortQuietly(tx);
      throw error;
    }

    await mapIdbError("Failed to commit unit of work", () => done);

    // Post-commit: kicking before the tx completes would race the relay
    // against rows that may still roll back.
    if (collected.length > 0) {
      this.relayTrigger.kick();
    }

    return result;
  }
}

// `abort()` throws `InvalidStateError` if the transaction already
// finished (auto-committed after a foreign `await`, or failed on its
// own). Either way there is nothing left to roll back.
function abortQuietly(tx: { abort(): void }): void {
  try {
    tx.abort();
  } catch {
    // already finished
  }
}
