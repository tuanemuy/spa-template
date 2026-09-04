import { SystemError, SystemErrorCode } from "@repo/core/application/errors";
import type { Version } from "@repo/core/domain/common/version";
import { isRehydrationError } from "@repo/core/domain/error";
import { TodoState } from "@repo/core/domain/todo/applyEvent";
import { Todo } from "@repo/core/domain/todo/entity";

/** At-rest primitive projection of a live todo as the server holds it. */
export type TodoSnapshot = Readonly<{
  id: string;
  title: string;
  status: "active" | "completed";
  createdAt: number;
  updatedAt: number;
}>;

/**
 * The unit of state-based sync: the server's current snapshot of one
 * aggregate, stamped with the monotonically increasing `seq` at which it
 * was last written. `snapshot === null` is a tombstone.
 */
export type SyncChange = Readonly<{
  seq: number;
  aggregateId: string;
  snapshot: TodoSnapshot | null;
}>;

export function toTodoSnapshot(todo: Todo): TodoSnapshot {
  return {
    id: todo.id,
    title: todo.title,
    status: todo.status,
    createdAt: todo.createdAt.getTime(),
    updatedAt: todo.updatedAt.getTime(),
  };
}

export function toSyncChange(seq: number, state: TodoState): SyncChange {
  return {
    seq,
    aggregateId: state.id,
    snapshot: TodoState.isLive(state) ? toTodoSnapshot(state) : null,
  };
}

/**
 * Rebuilds a live todo from a server snapshot. `version` is the replica's
 * own OCC counter — it is not part of the snapshot because it never
 * leaves the replica that minted it.
 */
export function todoFromSnapshot(
  snapshot: TodoSnapshot,
  version: Version,
): Todo {
  try {
    return Todo.reconstruct({
      id: snapshot.id,
      title: snapshot.title,
      status: snapshot.status,
      version,
      createdAt: new Date(snapshot.createdAt),
      updatedAt: new Date(snapshot.updatedAt),
    });
  } catch (error) {
    if (isRehydrationError(error)) {
      throw new SystemError(
        SystemErrorCode.DataIntegrityError,
        `Server snapshot for ${snapshot.id} violates invariants`,
        error,
      );
    }
    throw error;
  }
}
