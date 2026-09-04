import {
  createTestDatabase,
  type TestDatabase,
} from "@repo/core/adapters/libsql/__tests__/helpers";
import { LibsqlMembershipReader } from "@repo/core/adapters/libsql/repositories/membershipReader";
import type { Logger } from "@repo/core/application/ports/logger";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Auth, createAuth, createAuthenticate } from "../auth";

const silentLogger: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

/**
 * The real wiring the sync server boots with: Better Auth over the
 * migrated schema, a session cookie it issued, and `createAuthenticate`
 * resolving that cookie plus a workspace into an `Actor` through the
 * `member` table. The HTTP tests fake identity with a header; this is
 * the one place the cookie path itself is exercised.
 */
describe("createAuthenticate over Better Auth", () => {
  let database: TestDatabase;
  let auth: Auth;
  let authenticate: ReturnType<typeof createAuthenticate>;

  beforeEach(async () => {
    database = await createTestDatabase();
    auth = createAuth({
      db: database.db,
      env: {
        BETTER_AUTH_SECRET: "t".repeat(32),
        BETTER_AUTH_URL: "http://localhost:3000",
        TRUSTED_ORIGINS: [],
      },
      logger: silentLogger,
    });
    authenticate = createAuthenticate(
      auth,
      new LibsqlMembershipReader(database.db),
    );
  });
  afterEach(() => database.close());

  async function signUp(email: string): Promise<{
    userId: string;
    headers: Headers;
  }> {
    const { headers, response } = await auth.api.signUpEmail({
      body: { email, password: "correct horse battery", name: email },
      returnHeaders: true,
    });
    const cookie = headers
      .getSetCookie()
      .map((entry) => entry.split(";")[0] ?? "")
      .join("; ");
    return { userId: response.user.id, headers: new Headers({ cookie }) };
  }

  const request = (headers: Headers) =>
    new Request("http://localhost:3000/sync/pull?since=0", { headers });

  it("resolves the cookie's user and their membership into an actor", async () => {
    const alice = await signUp("alice@example.test");
    const workspace = await auth.api.createOrganization({
      body: { name: "Team", slug: "team" },
      headers: alice.headers,
    });
    if (workspace === null) throw new Error("no organization created");

    expect(await authenticate(request(alice.headers), workspace.id)).toEqual({
      kind: "actor",
      actor: { userId: alice.userId, workspaceId: workspace.id },
    });
  });

  it("answers forbidden to a user outside the workspace and unauthenticated without a session", async () => {
    const alice = await signUp("alice@example.test");
    const bob = await signUp("bob@example.test");
    const workspace = await auth.api.createOrganization({
      body: { name: "Team", slug: "team" },
      headers: alice.headers,
    });
    if (workspace === null) throw new Error("no organization created");

    expect(await authenticate(request(bob.headers), workspace.id)).toEqual({
      kind: "forbidden",
    });
    expect(await authenticate(request(new Headers()), workspace.id)).toEqual({
      kind: "unauthenticated",
    });
  });

  it("cuts a session off once it has been signed out", async () => {
    const alice = await signUp("alice@example.test");
    const workspace = await auth.api.createOrganization({
      body: { name: "Team", slug: "team" },
      headers: alice.headers,
    });
    if (workspace === null) throw new Error("no organization created");

    await auth.api.signOut({ headers: alice.headers });

    expect(await authenticate(request(alice.headers), workspace.id)).toEqual({
      kind: "unauthenticated",
    });
  });
});
