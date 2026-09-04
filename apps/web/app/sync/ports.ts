import { z } from "zod";

/**
 * What the leader tab last learned about the sync server.
 *
 * - `online` — the last push was accepted.
 * - `offline` — the last push never reached the server (or none has been
 *   attempted yet). The outbox keeps accumulating; nothing is lost.
 * - `unauthorized` — the server answered 401. Relaying stops until the
 *   user signs in again.
 * - `forbidden` — the server answered 403: the session is fine but the
 *   user is no longer a member of this workspace. Relaying stops until
 *   another workspace is chosen.
 * - `outdated` — the server answered 426 (protocol mismatch). Relaying
 *   stops until this build has been reloaded.
 */
export type SyncState =
  | "online"
  | "offline"
  | "unauthorized"
  | "forbidden"
  | "outdated";

export const syncStateSchema = z.enum([
  "online",
  "offline",
  "unauthorized",
  "forbidden",
  "outdated",
]);

/**
 * Messages between the tabs of one workspace. IndexedDB is shared
 * storage only; this channel is how tabs learn that the storage changed.
 *
 * | message   | sender                          | receiver's job                                   |
 * | --------- | ------------------------------- | ------------------------------------------------ |
 * | `changed` | tab that committed a mutation   | re-read those aggregates into its read model     |
 * | `kick`    | tab that committed a mutation   | leader runs a relay tick                         |
 * | `status`  | leader, after each tick         | update the sync indicator                        |
 * | `handoff` | tab that just became visible    | a hidden leader releases the lock after its tick |
 * | `resync`  | leader, after a bootstrap       | re-hydrate the whole read model                  |
 *
 * Messages cross a trust boundary between tabs of the same origin, so
 * they are validated with `tabMessageSchema` on receipt.
 */
export const tabMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("changed"),
    aggregateIds: z.array(z.string().min(1)).max(1_000),
  }),
  z.object({ type: z.literal("kick") }),
  z.object({
    type: z.literal("status"),
    state: syncStateSchema,
    pending: z.number().int().nonnegative(),
    quarantined: z.number().int().nonnegative(),
  }),
  z.object({ type: z.literal("handoff") }),
  z.object({ type: z.literal("resync") }),
]);

export type TabMessage = z.infer<typeof tabMessageSchema>;

export interface TabChannel {
  /** Delivered to every *other* tab of the workspace, never to the sender. */
  post(message: TabMessage): void;
  subscribe(handler: (message: TabMessage) => void): () => void;
  close(): void;
}

/** Handle on a held leadership. `release` hands it to the next waiter. */
export type LeaderLease = Readonly<{
  isHeld(): boolean;
  release(): void;
}>;

/**
 * Exclusive, queued election of the one tab that runs the relay. The
 * lease is lost implicitly when the tab closes, so a crashed leader is
 * replaced without a heartbeat.
 */
export interface LeaderLock {
  /**
   * Resolves once this tab holds the lease. Rejects with the signal's
   * reason if `signal` aborts first; aborting after acquisition does
   * nothing — call `release` instead.
   */
  acquire(signal: AbortSignal): Promise<LeaderLease>;
}

export type Visibility = "visible" | "hidden";
