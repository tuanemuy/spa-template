import type { SyncChange } from "@repo/core/application/sync/change";

export type ChangeListener = (change: SyncChange) => void;

export type ChangeHub = Readonly<{
  /** Registers synchronously: every commit published after this call is delivered. */
  subscribe(listener: ChangeListener): () => void;
  publish(change: SyncChange): void;
  readonly size: number;
}>;

/**
 * In-process fan-out of committed changes to WebSocket subscribers.
 * Publication happens inside the push applier's serialised section, so
 * listeners observe commits in `seq` order. A listener that throws is
 * dropped from the current publish only; it stays subscribed.
 */
export function createChangeHub(): ChangeHub {
  const listeners = new Set<ChangeListener>();
  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    publish: (change) => {
      for (const listener of listeners) {
        try {
          listener(change);
        } catch {
          // A broken socket must not stall the others.
        }
      }
    },
    get size() {
      return listeners.size;
    },
  };
}
