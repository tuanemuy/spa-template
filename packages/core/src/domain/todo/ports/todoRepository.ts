import type { TransactionalRepository } from "@repo/core/domain/common/transactionalRepository";
import type { Todo, TodoTombstone } from "../entity";
import type { TodoId } from "../valueObject";

/**
 * `TodoRepository` inherits the OCC-enforced contract
 * (`insert` / `findById` / `save` / `delete`) from
 * `TransactionalRepository<Todo, TodoId, TodoTombstone>` and adds the
 * whole-collection read that the local-first read model hydrates from.
 *
 * Deletion is a tombstone write, not a row removal: `delete` takes the
 * `TodoTombstone` that `Todo.delete` produced, so `deletedAt` is the
 * domain's clock and matches the `todo.deleted` event. Both reads
 * exclude tombstones: a deleted todo is `null` to `findById` and absent
 * from `findAll`, exactly as if it had never existed — the tombstone
 * only matters to the sync layer.
 *
 * `findAll` orders by `id` descending. Ids are UUIDv7, so this is
 * creation order, newest first, without a separate timestamp index.
 *
 * The lookup key is the branded `TodoId`, not a raw `string`: callers
 * construct it through `TodoId.create` at the usecase boundary, so the
 * id-format invariant is checked before the lookup and a foreign id
 * cannot reach this port.
 *
 * Read-only single-item lookups are intentionally absent — any read
 * by id must declare its write intent via `findById` so the
 * captured `ExpectedVersion<Todo>` token reaches the matching write.
 */
export interface TodoRepository
  extends TransactionalRepository<Todo, TodoId, TodoTombstone> {
  findAll(): Promise<readonly Todo[]>;
}
