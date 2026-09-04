import type { AddressInfo } from "node:net";
import {
  serve,
  upgradeWebSocket,
  type WebSocketServerLike,
} from "@hono/node-server";
import { createHttpSyncGateway } from "@repo/core/adapters/http/syncGateway";
import { FakeIdGenerator } from "@repo/core/application/__tests__/fakes/fakeIdGenerator";
import type { SyncChange } from "@repo/core/application/sync/change";
import { attachEventIds, EventId } from "@repo/core/domain/common/event";
import { type TodoEvent, TodoEvents } from "@repo/core/domain/todo/events";
import { TodoId, TodoTitle } from "@repo/core/domain/todo/valueObject";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { createSyncApp } from "../app";
import { createChangeHub } from "../changeHub";
import {
  createTestSyncServer,
  type TestSyncServer,
} from "../testing/testServer";

const ids = new FakeIdGenerator();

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
 * port, talked to by the HTTP gateway over Node's global fetch / WebSocket.
 */
describe("sync server over sockets", () => {
  let backing: TestSyncServer;
  let origin: string;
  let close: () => Promise<void>;

  beforeEach(async () => {
    backing = await createTestSyncServer();
    // Reuse the test database, but with a socket-capable app on top.
    const hub = createChangeHub();
    const wired = createSyncApp({
      container: backing.container,
      hub,
      upgradeWebSocket,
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

  it("pushes, pulls and receives live changes over a WebSocket subscription", async () => {
    const gateway = createHttpSyncGateway({ origin });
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

  it("reports `outdated` on a protocol mismatch, over HTTP and on the socket", async () => {
    const gateway = createHttpSyncGateway({ origin, protocolVersion: 0 });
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
