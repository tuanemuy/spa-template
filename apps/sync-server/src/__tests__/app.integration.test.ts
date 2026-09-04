import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { FakeIdGenerator } from "@repo/core/application/__tests__/fakes/fakeIdGenerator";
import type { SyncChange } from "@repo/core/application/sync/change";
import {
  SYNC_PROTOCOL_HEADER,
  SYNC_PROTOCOL_VERSION,
  type WireEvent,
} from "@repo/core/application/sync/wire";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createTestSyncServer,
  type TestSyncServer,
} from "../testing/testServer";

const ids = new FakeIdGenerator();
const headers = {
  "content-type": "application/json",
  [SYNC_PROTOCOL_HEADER]: String(SYNC_PROTOCOL_VERSION),
};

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
  });
  afterEach(() => server.close());

  const push = (events: WireEvent[], init: RequestInit = {}) =>
    server.app.request("/sync/push", {
      method: "POST",
      headers,
      body: JSON.stringify({ events }),
      ...init,
    });
  const pull = (query: string) =>
    server.app.request(`/sync/pull?${query}`, { headers });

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

  it("applies a push and serves it back through pull", async () => {
    const id = ids.next();
    const response = await push([created(id, "hello")]);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      results: [{ kind: "applied", id: expect.any(String) }],
    });

    const page = await (await pull("since=0")).json();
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

  it("delivers every commit to a subscriber registered before it, in seq order, across concurrent pushes", async () => {
    const received: SyncChange[] = [];
    const unsubscribe = server.hub.subscribe((change) => received.push(change));

    const responses = await Promise.all(
      Array.from({ length: 12 }, () => push([created(ids.next())])),
    );
    unsubscribe();

    expect(responses.every((r) => r.status === 200)).toBe(true);
    expect(received.map((c) => c.seq)).toEqual(
      Array.from({ length: 12 }, (_, i) => i + 1),
    );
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

  it("404s unknown sync paths and does not fall through to static", async () => {
    const response = await server.app.request("/sync/nope", { headers });
    expect(response.status).toBe(404);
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
    for (const url of ["/", "/sw.js", "/todo/about"]) {
      const response = await server.app.request(url);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-cache");
    }
    expect(await (await server.app.request("/todo/about")).text()).toBe(
      "<!doctype html>shell",
    );
  });
});
