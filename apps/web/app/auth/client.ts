import { organizationClient } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";

/**
 * Better Auth's browser client. Same origin as the app, so it needs no
 * base URL: `/api/auth` is proxied to the sync server in development and
 * served by it in production (`AUTH_BASE_PATH` in `apps/sync-server`).
 * The `organization` plugin is what workspaces and memberships are.
 */
export const authClient = createAuthClient({
  plugins: [organizationClient()],
});

export type AuthUser = (typeof authClient.$Infer.Session)["user"];
