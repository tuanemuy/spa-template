import type { CommittedChange } from "@repo/core/application/sync/applyPushedEvent";
import type { SyncChange } from "@repo/core/application/sync/change";

export type ChangeListener = (change: SyncChange) => void;

export type ChangeHub = Readonly<{
  /**
   * Registers synchronously for one workspace: every commit of that
   * workspace published after this call is delivered.
   */
  subscribe(workspaceId: string, listener: ChangeListener): () => void;
  publish(committed: CommittedChange): void;
  /** Subscribers across every workspace. */
  readonly size: number;
}>;

/**
 * In-process fan-out of committed changes to WebSocket subscribers,
 * partitioned by workspace so a subscriber only ever sees its own.
 * Publication happens inside the push applier's serialised section, so
 * listeners observe commits in `seq` order. A listener that throws is
 * dropped from the current publish only; it stays subscribed.
 */
export function createChangeHub(): ChangeHub {
  const rooms = new Map<string, Set<ChangeListener>>();
  return {
    subscribe: (workspaceId, listener) => {
      let room = rooms.get(workspaceId);
      if (room === undefined) {
        room = new Set();
        rooms.set(workspaceId, room);
      }
      room.add(listener);
      return () => {
        room.delete(listener);
        if (room.size === 0) rooms.delete(workspaceId);
      };
    },
    publish: ({ workspaceId, change }) => {
      for (const listener of rooms.get(workspaceId) ?? []) {
        try {
          listener(change);
        } catch {
          // A broken socket must not stall the others.
        }
      }
    },
    get size() {
      let total = 0;
      for (const room of rooms.values()) total += room.size;
      return total;
    },
  };
}
