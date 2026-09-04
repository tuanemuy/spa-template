import { z } from "zod";

/**
 * The client's answer to "do we have something to show?" — the same
 * trick as Linear's `localStorage.ApplicationStore`. Written on sign-in
 * once a workspace is chosen, read synchronously at boot to pick the
 * workspace database to open, and never validated against the server
 * before the first paint: the session cookie is checked by the first
 * sync request, and a `401` there sends the user to `/login`.
 *
 * It is a hint, not a credential. Nothing in it grants access; the
 * cookie does.
 */
export const SESSION_STORAGE_KEY = "spa-template:session";

export const sessionHintSchema = z
  .object({
    userId: z.string().min(1),
    userName: z.string(),
    workspaceId: z.string().min(1),
    workspaceName: z.string(),
  })
  .strict();

export type SessionHint = z.infer<typeof sessionHintSchema>;

/** What the hint is read from and written to; `localStorage` in the app. */
export type HintStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function defaultStorage(): HintStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** `null` when absent, unreadable, or not the shape this build writes. */
export function readSessionHint(
  storage: HintStorage | null = defaultStorage(),
): SessionHint | null {
  if (storage === null) return null;
  let raw: string | null;
  try {
    raw = storage.getItem(SESSION_STORAGE_KEY);
  } catch {
    return null;
  }
  if (raw === null) return null;
  try {
    const parsed = sessionHintSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function writeSessionHint(
  hint: SessionHint,
  storage: HintStorage | null = defaultStorage(),
): void {
  try {
    storage?.setItem(SESSION_STORAGE_KEY, JSON.stringify(hint));
  } catch {
    // Private mode or a full quota: the next boot starts at /login.
  }
}

export function clearSessionHint(
  storage: HintStorage | null = defaultStorage(),
): void {
  try {
    storage?.removeItem(SESSION_STORAGE_KEY);
  } catch {
    // Nothing to clear.
  }
}
