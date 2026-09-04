import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { FakeIdGenerator } from "@repo/core/application/__tests__/fakes/fakeIdGenerator";
import type { SyncChange } from "@repo/core/application/sync/change";
import {
  SYNC_PROTOCOL_HEADER,
  SYNC_PROTOCOL_VERSION,
  SYNC_USER_HEADER,
  SYNC_WORKSPACE_HEADER,
  type WireEvent,
} from "@repo/core/application/sync/wire";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createTestSyncServer,
  TEST_USER_HEADER,
  type TestSyncServer,
} from "../testing/testServer";

const ids = new FakeIdGenerator();
const W = "workspace-a";
const OTHER = "workspace-b";
const ALICE = "alice";
const BOB = "bob";

const headersFor = (
  userId: string | null,
  workspaceId: string | null = W,
): Record<string, string> => ({
  "content-type": "application/json",
  [SYNC_PROTOCOL_HEADER]: String(SYNC_PROTOCOL_VERSION),
  ...(workspaceId !== null ? { [SYNC_WORKSPACE_HEADER]: workspaceId } : {}),
  ...(userId !== null ? { [TEST_USER_HEADER]: userId } : {}),
});
const headers = headersFor(ALICE);

const created = (id: string, title = "a"): WireEvent => ({
  id: ids.next(),
  type: "todo.created",
  aggregateId: id,
  occurredAt: 1_000,
  payload: { todoId: id, title },
});

describe("sync app", () => {
  let server: TestSyncServer;
  beforeEach(async () => {
    server = await createTestSyncServer();
    await server.seedWorkspace({ id: W, members: [ALICE] });
    await server.seedWorkspace({ id: OTHER, members: [BOB] });
  });
  afterEach(() => server.close());

  const push = (events: WireEvent[], init: RequestInit = {}) =>
    server.app.request("/sync/push", {
      method: "POST",
      headers,
      body: JSON.stringify({ events }),
      ...init,
    });
  const pull = (query: string, as: Record<string, string> = headers) =>
    server.app.request(`/sync/pull?${query}`, { headers: as });

  it("answers 426 to every sync endpoint without the protocol version", async () => {
    const responses = await Promise.all([
      server.app.request("/sync/pull?since=0"),
      server.app.request("/sync/push", { method: "POST", body: "{}" }),
      server.app.request("/sync/ws?protocol=0"),
      server.app.request("/sync/pull?since=0", {
        headers: { [SYNC_PROTOCOL_HEADER]: "999" },
      }),
    ]);
    expect(responses.map((r) => r.status)).toEqual([426, 426, 426, 426]);
    expect(await responses[0]?.json()).toEqual({
      error: "PROTOCOL_MISMATCH",
      expected: SYNC_PROTOCOL_VERSION,
    });
  });

  it("answers 400 when the request names no workspace", async () => {
    const response = await pull("since=0", headersFor(ALICE, null));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "MISSING_WORKSPACE" });
  });

  it("answers 401 without a session and 403 to a non-member, on every endpoint", async () => {
    const anonymous = headersFor(null);
    const stranger = headersFor(BOB);
    const statuses = await Promise.all([
      pull("since=0", anonymous),
      push([created(ids.next())], { headers: anonymous }),
      server.app.request(
        `/sync/ws?protocol=${SYNC_PROTOCOL_VERSION}&workspace=${W}`,
      ),
      pull("since=0", stranger),
      push([created(ids.next())], { headers: stranger }),
    ]);
    expect(statuses.map((r) => r.status)).toEqual([401, 401, 401, 403, 403]);
    expect(await statuses[3]?.json()).toEqual({ error: "NOT_A_MEMBER" });
  });

  it("refuses a malformed envelope as a whole with 400", async () => {
    const notJson = await server.app.request("/sync/push", {
      method: "POST",
      headers,
      body: "{",
    });
    const wrongShape = await server.app.request("/sync/push", {
      method: "POST",
      headers,
      body: JSON.stringify({ events: "nope" }),
    });
    const badQuery = await pull("since=-1");
    expect([notJson.status, wrongShape.status, badQuery.status]).toEqual([
      400, 400, 400,
    ]);
  });

  it("applies a push and serves it back through pull, naming the user on both", async () => {
    const id = ids.next();
    const response = await push([created(id, "hello")]);
    expect(response.status).toBe(200);
    expect(response.headers.get(SYNC_USER_HEADER)).toBe(ALICE);
    expect(await response.json()).toEqual({
      results: [{ kind: "applied", id: expect.any(String) }],
    });

    const pulled = await pull("since=0");
    expect(pulled.headers.get(SYNC_USER_HEADER)).toBe(ALICE);
    const page = await pulled.json();
    expect(page).toEqual({
      changes: [
        {
          seq: 1,
          aggregateId: id,
          snapshot: expect.objectContaining({ id, title: "hello" }),
        },
      ],
      cursor: 1,
      hasMore: false,
    });
  });

  it("serves each workspace only its own rows", async () => {
    const mine = ids.next();
    const theirs = ids.next();
    await push([created(mine, "mine")]);
    await push([created(theirs, "theirs")], {
      headers: headersFor(BOB, OTHER),
    });

    const alice = await (await pull("since=0")).json();
    expect(alice.changes.map((c: SyncChange) => c.aggregateId)).toEqual([mine]);
    expect(alice.cursor).toBe(2);
    const bob = await (await pull("since=0", headersFor(BOB, OTHER))).json();
    expect(bob.changes.map((c: SyncChange) => c.aggregateId)).toEqual([theirs]);
  });

  it("delivers every commit to a subscriber registered before it, in seq order, across concurrent pushes", async () => {
    const received: SyncChange[] = [];
    const elsewhere: SyncChange[] = [];
    const unsubscribe = server.hub.subscribe(W, (change) =>
      received.push(change),
    );
    const unsubscribeOther = server.hub.subscribe(OTHER, (change) =>
      elsewhere.push(change),
    );

    const responses = await Promise.all(
      Array.from({ length: 12 }, () => push([created(ids.next())])),
    );
    unsubscribe();

    expect(responses.every((r) => r.status === 200)).toBe(true);
    expect(received.map((c) => c.seq)).toEqual(
      Array.from({ length: 12 }, (_, i) => i + 1),
    );
    // Another workspace's subscriber sees none of it.
    expect(elsewhere).toHaveLength(0);
    unsubscribeOther();
    // Nothing published after unsubscribing.
    await push([created(ids.next())]);
    expect(received).toHaveLength(12);
  });

  it("answers 410 once the cursor predates a pruned tombstone", async () => {
    const id = ids.next();
    await push([
      created(id),
      { ...created(id), type: "todo.deleted", payload: { todoId: id } },
    ]);
    await push([created(ids.next())]);
    await server.container.syncStore.pruneTombstones(new Date(Date.now() + 1));

    expect((await pull("since=1")).status).toBe(410);
    expect((await pull("since=2")).status).toBe(200);
    expect((await pull("since=0")).status).toBe(200);
  });

  it("404s unknown sync and api paths and does not fall through to static", async () => {
    expect((await server.app.request("/sync/nope", { headers })).status).toBe(
      404,
    );
    expect((await server.app.request("/api/nope")).status).toBe(404);
  });

  it("lists no social providers when Better Auth is not mounted", async () => {
    const response = await server.app.request("/api/auth-config");
    expect(await response.json()).toEqual({ socialProviders: [] });
  });
});

describe("static serving", () => {
  let server: TestSyncServer;
  let root: string;
  beforeEach(async () => {
    root = mkdtempSync(path.join(os.tmpdir(), "sync-static-"));
    mkdirSync(path.join(root, "assets"));
    writeFileSync(path.join(root, "index.html"), "<!doctype html>shell");
    writeFileSync(path.join(root, "sw.js"), "// worker");
    writeFileSync(path.join(root, "assets", "index-abc123.js"), "// chunk");
    server = await createTestSyncServer({ staticRoot: root });
  });
  afterEach(() => {
    server.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("marks hashed assets immutable", async () => {
    const response = await server.app.request("/assets/index-abc123.js");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable",
    );
  });

  it("revalidates the shell, the worker and client-side routes", async () => {
    for (const url of ["/", "/sw.js", "/todo/about", "/login"]) {
      const response = await server.app.request(url);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-cache");
    }
    expect(await (await server.app.request("/todo/about")).text()).toBe(
      "<!doctype html>shell",
    );
  });
});
