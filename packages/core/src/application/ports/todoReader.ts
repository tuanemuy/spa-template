import type { TodoState } from "@repo/core/domain/todo/applyEvent";
import type { Todo } from "@repo/core/domain/todo/entity";
import type { TodoId } from "@repo/core/domain/todo/valueObject";

/**
 * Read-only view of the local `todos` store for the presentation read
 * model. It is separate from `TodoRepository` on purpose: that port ties
 * every by-id read to an OCC token so a usecase cannot read without
 * declaring write intent, whereas the read model only ever *reflects*
 * state — it hydrates from `findAll` at startup and re-reads the rows
 * another tab reported as `changed`.
 *
 * `findStates` returns tombstones too, unlike the repository. The read
 * model needs to tell "deleted" (drop the row) from "never existed"
 * (nothing to drop) when it reconciles a `changed` notification.
 */
export interface TodoReader {
  /** Live todos, newest first. */
  findAll(): Promise<readonly Todo[]>;
  /** Current state of each id that has a row; ids without a row are omitted. */
  findStates(ids: readonly TodoId[]): Promise<readonly TodoState[]>;
}
