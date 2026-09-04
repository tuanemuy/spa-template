import type { AppRuntime, LogoutResult } from "@/store/runtime";
import { authClient } from "./client";
import { clearSessionHint } from "./sessionHint";

/**
 * Sign out, local data first: the workspace database is deleted only
 * once its outbox has drained (`AppRuntime.logout`), then the hint is
 * cleared so the next boot starts at `/login`, then the server session
 * is ended. The server call is best effort — offline, the cookie simply
 * expires on its own — and the caller reloads afterwards so nothing of
 * this page's runtime survives.
 */
export async function signOutEverywhere(
  runtime: AppRuntime | null,
  options: { discardUnsynced?: boolean } = {},
): Promise<LogoutResult> {
  if (runtime !== null) {
    const result = await runtime.logout(options);
    if (result.kind === "unsynced") return result;
  }
  clearSessionHint();
  try {
    await authClient.signOut();
  } catch {
    // Unreachable server: the session cookie lapses by itself.
  }
  return { kind: "done" };
}
