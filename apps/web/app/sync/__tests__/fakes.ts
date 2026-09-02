import type { LeaderLease, LeaderLock, TabChannel, TabMessage } from "../ports";

/**
 * In-memory bus standing in for `BroadcastChannel`: every channel
 * connected to the bus receives what the *other* channels post. Delivery
 * is asynchronous (a microtask) like the real thing.
 */
export function createFakeTabBus() {
  type Endpoint = { handlers: Set<(message: TabMessage) => void> };
  const endpoints = new Set<Endpoint>();
  const log: TabMessage[] = [];

  return {
    /** Every message posted through the bus, in order. */
    log,
    connect(): TabChannel {
      const self: Endpoint = { handlers: new Set() };
      endpoints.add(self);
      return {
        post: (message) => {
          log.push(message);
          for (const endpoint of endpoints) {
            if (endpoint === self) continue;
            for (const handler of endpoint.handlers) {
              queueMicrotask(() => handler(message));
            }
          }
        },
        subscribe: (handler) => {
          self.handlers.add(handler);
          return () => {
            self.handlers.delete(handler);
          };
        },
        close: () => {
          self.handlers.clear();
          endpoints.delete(self);
        },
      };
    },
  };
}

/**
 * Queued exclusive lock shared by every "tab" in a test — the Web Locks
 * semantics the runner depends on: FIFO grants, release hands over to
 * the next waiter, abort before the grant rejects.
 */
export function createFakeLockManager() {
  type Waiter = {
    token: symbol;
    resolve: (lease: LeaderLease) => void;
    reject: (reason: unknown) => void;
    signal: AbortSignal;
  };
  let holder: symbol | null = null;
  const queue: Waiter[] = [];

  const lease = (token: symbol): LeaderLease => ({
    isHeld: () => holder === token,
    release: () => {
      if (holder !== token) return;
      holder = null;
      queueMicrotask(grant);
    },
  });

  function grant(): void {
    while (holder === null) {
      const next = queue.shift();
      if (next === undefined) return;
      if (next.signal.aborted) {
        next.reject(next.signal.reason);
        continue;
      }
      holder = next.token;
      next.resolve(lease(next.token));
    }
  }

  const lock: LeaderLock = {
    acquire: (signal) =>
      new Promise<LeaderLease>((resolve, reject) => {
        const token = Symbol("lease");
        signal.addEventListener(
          "abort",
          () => {
            const index = queue.findIndex((w) => w.token === token);
            if (index >= 0) {
              queue.splice(index, 1);
              reject(signal.reason);
            }
          },
          { once: true },
        );
        queue.push({ token, resolve, reject, signal });
        grant();
      }),
  };

  return {
    lock,
    get held(): boolean {
      return holder !== null;
    },
    get waiting(): number {
      return queue.length;
    },
  };
}

/** Polls `predicate` until it holds or `timeoutMs` elapses. */
export async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2_000,
  label = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
