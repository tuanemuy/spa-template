import type { LeaderLease, LeaderLock } from "./ports";

function lockName(workspaceId: string): string {
  return `spa-template:${workspaceId}:relay-leader`;
}

/**
 * `LeaderLock` over the Web Locks API. The lock is held for as long as
 * the request callback's promise is pending, so `release` resolves that
 * promise; a closed tab's locks are released by the browser. Requests
 * are granted in FIFO order, which is what lets a hidden leader hand off
 * to the visible tab that queued after it.
 */
export function createWebLocksLeaderLock(workspaceId: string): LeaderLock {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (locks === undefined) return SingleTabLeaderLock;

  const name = lockName(workspaceId);
  return {
    acquire: (signal) =>
      new Promise<LeaderLease>((resolve, reject) => {
        let held = false;
        let release: () => void = () => {};
        const heldUntilReleased = new Promise<void>((done) => {
          release = () => {
            held = false;
            done();
          };
        });
        locks
          .request(name, { mode: "exclusive", signal }, async () => {
            held = true;
            resolve({ isHeld: () => held, release });
            await heldUntilReleased;
          })
          .catch((cause: unknown) => {
            // Rejected before the grant (aborted), or the callback threw.
            // Either way no lease was handed out.
            reject(cause);
          });
      }),
  };
}

/** Fallback when Web Locks are unavailable: this tab is always the leader. */
export const SingleTabLeaderLock: LeaderLock = {
  acquire: (signal) => {
    if (signal.aborted) return Promise.reject(signal.reason);
    let held = true;
    return Promise.resolve({
      isHeld: () => held,
      release: () => {
        held = false;
      },
    });
  },
};
