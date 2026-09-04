import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import * as authSchema from "@repo/core/adapters/libsql/authSchema";
import type { Database } from "@repo/core/adapters/libsql/client";
import type { Logger } from "@repo/core/application/ports/logger";
import type { MembershipReader } from "@repo/core/application/ports/membershipReader";
import type { Actor } from "@repo/core/application/sync/actor";
import { betterAuth } from "better-auth";
import { organization } from "better-auth/plugins";
import type { Env } from "./env";

/** Where Better Auth's endpoints live; the SPA's `authClient` assumes the same. */
export const AUTH_BASE_PATH = "/api/auth";

export type SocialProviderId = "github" | "google";

export type AuthEnv = Pick<
  Env,
  | "BETTER_AUTH_SECRET"
  | "BETTER_AUTH_URL"
  | "TRUSTED_ORIGINS"
  | "GITHUB_CLIENT_ID"
  | "GITHUB_CLIENT_SECRET"
  | "GOOGLE_CLIENT_ID"
  | "GOOGLE_CLIENT_SECRET"
>;

export type CreateAuthOptions = Readonly<{
  db: Database;
  env: AuthEnv;
  logger: Logger;
}>;

/** A social provider is offered when both of its credentials are set. */
export function configuredSocialProviders(
  env: AuthEnv,
): readonly SocialProviderId[] {
  const providers: SocialProviderId[] = [];
  if (env.GITHUB_CLIENT_ID !== undefined && env.GITHUB_CLIENT_SECRET) {
    providers.push("github");
  }
  if (env.GOOGLE_CLIENT_ID !== undefined && env.GOOGLE_CLIENT_SECRET) {
    providers.push("google");
  }
  return providers;
}

/**
 * The Better Auth instance: email + password, the social providers the
 * environment configures, and the `organization` plugin, which is what
 * a workspace is — an organization with members. Better Auth owns the
 * auth tables (declared in `@repo/core`'s libSQL schema so one migration
 * run covers them); the sync server only reads `member`.
 *
 * Invitations are not emailed — there is no mail transport in the
 * template. The accept URL is logged instead, and the members page shows
 * it for copying. Better Auth lets whoever is signed in with the invited
 * address accept, and without a mail transport that address is never
 * verified — anyone can sign up as it. Until `sendVerificationEmail` and
 * `requireEmailVerification` are wired, the invitation URL together with
 * the invited address is the credential; hand both over privately.
 */
export function createAuth(options: CreateAuthOptions) {
  const { env, logger } = options;
  const social = configuredSocialProviders(env);
  return betterAuth({
    basePath: AUTH_BASE_PATH,
    ...(env.BETTER_AUTH_URL !== undefined
      ? { baseURL: env.BETTER_AUTH_URL }
      : {}),
    ...(env.BETTER_AUTH_SECRET !== undefined
      ? { secret: env.BETTER_AUTH_SECRET }
      : {}),
    trustedOrigins: env.TRUSTED_ORIGINS,
    database: drizzleAdapter(options.db, {
      provider: "sqlite",
      schema: authSchema,
    }),
    emailAndPassword: { enabled: true },
    socialProviders: {
      ...(social.includes("github")
        ? {
            github: {
              clientId: env.GITHUB_CLIENT_ID ?? "",
              clientSecret: env.GITHUB_CLIENT_SECRET ?? "",
            },
          }
        : {}),
      ...(social.includes("google")
        ? {
            google: {
              clientId: env.GOOGLE_CLIENT_ID ?? "",
              clientSecret: env.GOOGLE_CLIENT_SECRET ?? "",
            },
          }
        : {}),
    },
    plugins: [
      organization({
        sendInvitationEmail: async (data) => {
          logger.info("[auth] invitation issued", {
            email: data.email,
            organization: data.organization.name,
            path: `/invite/${data.id}`,
          });
        },
      }),
    ],
  });
}

export type Auth = ReturnType<typeof createAuth>;

/**
 * Outcome of resolving a sync request's caller. `unauthenticated` is
 * `401` (no usable session), `forbidden` is `403` (a session, but not a
 * member of the workspace the request names).
 */
export type AuthResult =
  | { readonly kind: "actor"; readonly actor: Actor }
  | { readonly kind: "unauthenticated" }
  | { readonly kind: "forbidden" };

export type Authenticate = (
  request: Request,
  workspaceId: string,
) => Promise<AuthResult>;

/**
 * The sync server's request boundary for identity: the session cookie
 * names the user, the request names the workspace, and the membership
 * table decides whether the two go together. Membership is read on
 * every request so a removed member is cut off immediately, whatever
 * their session still says.
 */
export function createAuthenticate(
  auth: Pick<Auth, "api">,
  membership: MembershipReader,
): Authenticate {
  return async (request, workspaceId) => {
    const session = await auth.api.getSession({ headers: request.headers });
    if (session === null) return { kind: "unauthenticated" };
    const userId = session.user.id;
    if (!(await membership.isMember(userId, workspaceId))) {
      return { kind: "forbidden" };
    }
    return { kind: "actor", actor: { userId, workspaceId } };
  };
}
