import type { AddressInfo } from "node:net";
import {
  serve,
  upgradeWebSocket,
  type WebSocketServerLike,
} from "@hono/node-server";
import {
  createHttpSyncGateway,
  type HttpSyncGatewayOptions,
} from "@repo/core/adapters/http/syncGateway";
import { FakeIdGenerator } from "@repo/core/application/__tests__/fakes/fakeIdGenerator";
import type { SyncChange } from "@repo/core/application/sync/change";
import { attachEventIds, EventId } from "@repo/core/domain/common/event";
import { type TodoEvent, TodoEvents } from "@repo/core/domain/todo/events";
import { TodoId, TodoTitle } from "@repo/core/domain/todo/valueObject";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { createSyncApp } from "../app";
import { createChangeHub } from "../changeHub";
import {
  createTestSyncServer,
  TEST_USER_HEADER,
  type TestSyncServer,
} from "../testing/testServer";

const ids = new FakeIdGenerator();
const W = "workspace-a";
const ALICE = "alice";

function eventsFor(id: string): readonly TodoEvent[] {
  const todoId = TodoId.create(id);
  return attachEventIds<TodoEvent>(
    [
      TodoEvents.created(
        todoId,
        TodoTitle.create("over the wire"),
        new Date(1_000),
      ),
      TodoEvents.statusChanged(todoId, "completed", new Date(2_000)),
    ],
    () => EventId.create(ids.next()),
  );
}

/**
 * The real thing: `@hono/node-server` with a `ws` server on an ephemeral
 * port, talked to by the HTTP gateway over Node's global fetch and a
 * `ws` client. The test identity rides in a header on both.
 */
describe("sync server over sockets", () => {
  let backing: TestSyncServer;
  let origin: string;
  let close: () => Promise<void>;
  /** Members removed after their socket opened. */
  const revoked = new Set<string>();

  beforeEach(async () => {
    backing = await createTestSyncServer();
    await backing.seedWorkspace({ id: W, members: [ALICE] });
    revoked.clear();
    // Reuse the test database, but with a socket-capable app on top.
    const hub = createChangeHub();
    const wired = createSyncApp({
      container: backing.container,
      hub,
      authenticate: async (request, workspaceId) => {
        const userId = request.headers.get(TEST_USER_HEADER);
        if (userId === null) return { kind: "unauthenticated" };
        if (revoked.has(userId)) return { kind: "forbidden" };
        return { kind: "actor", actor: { userId, workspaceId } };
      },
      upgradeWebSocket,
      reauthorizeIntervalMs: 20,
    });
    const wss = new WebSocketServer({ noServer: true });
    const server = serve({
      fetch: wired.fetch,
      port: 0,
      hostname: "127.0.0.1",
      websocket: { server: wss as unknown as WebSocketServerLike },
    });
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const { port } = server.address() as AddressInfo;
    origin = `http://127.0.0.1:${port}`;
    close = () =>
      new Promise<void>((resolve) => {
        for (const client of wss.clients) client.terminate();
        server.close(() => resolve());
      });
  });
  afterEach(async () => {
    await close();
    backing.close();
  });

  function gatewayAs(
    userId: string | null,
    options: Partial<HttpSyncGatewayOptions> = {},
  ) {
    const identity = userId === null ? {} : { [TEST_USER_HEADER]: userId };
    return createHttpSyncGateway({
      origin,
      workspaceId: W,
      userId: userId ?? "anonymous",
      fetch: (input, init) =>
        fetch(input, {
          ...init,
          headers: {
            ...(init?.headers as Record<string, string>),
            ...identity,
          },
        }),
      webSocket: (url) => new WebSocket(url, { headers: identity }),
      ...options,
    });
  }

  it("pushes, pulls and receives live changes over a WebSocket subscription", async () => {
    const gateway = gatewayAs(ALICE);
    const received: SyncChange[] = [];
    const ready = new Promise<void>((resolve) => {
      gateway.subscribe({
        onReady: resolve,
        onChange: (change) => received.push(change),
        onClose: () => {},
      });
    });
    await ready;

    const id = ids.next();
    const outcome = await gateway.push(eventsFor(id));
    expect(outcome.kind).toBe("ok");
    if (outcome.kind !== "ok") return;
    expect(outcome.results.map((r) => r.kind)).toEqual(["applied", "applied"]);

    await vi.waitFor(() => expect(received).toHaveLength(2));
    expect(received.map((c) => c.seq)).toEqual([1, 2]);
    expect(received[1]?.snapshot).toMatchObject({ id, status: "completed" });

    const page = await gateway.pull({ since: 1 });
    expect(page).toMatchObject({ kind: "ok", cursor: 2, hasMore: false });
  });

  it("reports `unauthorized` without a session, over HTTP and on the socket", async () => {
    const gateway = gatewayAs(null);
    expect((await gateway.push(eventsFor(ids.next()))).kind).toBe(
      "unauthorized",
    );
    expect((await gateway.pull({ since: 0 })).kind).toBe("unauthorized");

    const onReady = vi.fn();
    const closed = new Promise<void>((resolve) => {
      gateway.subscribe({ onReady, onChange: vi.fn(), onClose: resolve });
    });
    await closed;
    expect(onReady).not.toHaveBeenCalled();
  });

  it("reports `unauthorized` when the session belongs to another user, over HTTP and on the socket", async () => {
    const gateway = gatewayAs(ALICE, { userId: "someone-else" });
    expect((await gateway.pull({ since: 0 })).kind).toBe("unauthorized");

    const onReady = vi.fn();
    const closed = new Promise<void>((resolve) => {
      gateway.subscribe({ onReady, onChange: vi.fn(), onClose: resolve });
    });
    await closed;
    expect(onReady).not.toHaveBeenCalled();
  });

  it("closes a subscription whose membership was revoked after it opened", async () => {
    const gateway = gatewayAs(ALICE);
    let onClose: () => void = () => {};
    const closed = new Promise<void>((resolve) => {
      onClose = resolve;
    });
    await new Promise<void>((ready) => {
      gateway.subscribe({ onReady: ready, onChange: vi.fn(), onClose });
    });

    revoked.add(ALICE);
    await closed;
    expect((await gateway.pull({ since: 0 })).kind).toBe("forbidden");
  });

  it("reports `outdated` on a protocol mismatch, over HTTP and on the socket", async () => {
    const gateway = gatewayAs(ALICE, { protocolVersion: 0 });
    expect((await gateway.push(eventsFor(ids.next()))).kind).toBe("outdated");
    expect((await gateway.pull({ since: 0 })).kind).toBe("outdated");

    const onReady = vi.fn();
    const closed = new Promise<void>((resolve) => {
      gateway.subscribe({ onReady, onChange: vi.fn(), onClose: resolve });
    });
    await closed;
    expect(onReady).not.toHaveBeenCalled();
  });
});
