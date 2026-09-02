import type { QuarantinedAggregate } from "@repo/core/application/ports/outboxRepository";
import type { SyncState } from "./ports";

/** What the sync indicator and the quarantine panel render. */
export type SyncStatus = Readonly<{
  state: SyncState;
  /** Unsynced rows still eligible for dispatch. */
  pending: number;
  /** Aggregates whose changes could not be synced, awaiting the user. */
  quarantined: readonly QuarantinedAggregate[];
  /** Whether this tab runs the relay. */
  leader: boolean;
}>;

export type SyncStatusStore = Readonly<{
  get(): SyncStatus;
  set(patch: Partial<SyncStatus>): void;
  subscribe(listener: () => void): () => void;
}>;

export const INITIAL_SYNC_STATUS: SyncStatus = {
  state: "offline",
  pending: 0,
  quarantined: [],
  leader: false,
};

/**
 * Minimal external store (`useSyncExternalStore`-shaped). Snapshots are
 * immutable; `set` publishes a new one only when a field actually
 * changed, so subscribers are not re-rendered by the relay's idle ticks.
 */
export function createSyncStatusStore(
  initial: SyncStatus = INITIAL_SYNC_STATUS,
): SyncStatusStore {
  let snapshot = initial;
  const listeners = new Set<() => void>();

  return {
    get: () => snapshot,
    set: (patch) => {
      const next: SyncStatus = { ...snapshot, ...patch };
      if (
        next.state === snapshot.state &&
        next.pending === snapshot.pending &&
        next.leader === snapshot.leader &&
        sameQuarantine(next.quarantined, snapshot.quarantined)
      ) {
        return;
      }
      snapshot = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

// The quarantine list is re-read from IndexedDB on every status message;
// comparing by content keeps an unchanged list from re-rendering.
function sameQuarantine(
  a: readonly QuarantinedAggregate[],
  b: readonly QuarantinedAggregate[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return a.every((group, i) => {
    const other = b[i];
    if (other === undefined || other.aggregateId !== group.aggregateId) {
      return false;
    }
    if (other.entries.length !== group.entries.length) return false;
    return group.entries.every((entry, j) => {
      const otherEntry = other.entries[j];
      return (
        otherEntry !== undefined &&
        otherEntry.id === entry.id &&
        otherEntry.attempts === entry.attempts &&
        otherEntry.lastError === entry.lastError &&
        otherEntry.failedAt.getTime() === entry.failedAt.getTime()
      );
    });
  });
}
