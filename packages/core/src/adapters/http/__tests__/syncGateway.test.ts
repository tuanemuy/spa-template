import { attachEventIds, EventId } from "@repo/core/domain/common/event";
import { type TodoEvent, TodoEvents } from "@repo/core/domain/todo/events";
import { TodoId, TodoTitle } from "@repo/core/domain/todo/valueObject";
import { describe, expect, it, vi } from "vitest";
import { FakeIdGenerator } from "../../../application/__tests__/fakes";
import {
  SYNC_PROTOCOL_HEADER,
  SYNC_PROTOCOL_VERSION,
  SYNC_USER_HEADER,
  SYNC_WORKSPACE_HEADER,
} from "../../../application/sync/wire";
import {
  createHttpSyncGateway,
  type FetchLike,
  type WebSocketLike,
} from "../syncGateway";

const ids = new FakeIdGenerator();
const todoId = TodoId.create(ids.next());
const [created] = attachEventIds<TodoEvent>(
  [TodoEvents.created(todoId, TodoTitle.create("a"), new Date(1_000))],
  () => EventId.create(ids.next()),
);
if (created === undefined) throw new Error("fixture");

const USER = "u1";

/** An answer the server gives on this user's behalf, as the guard stamps it. */
const json = (status: number, body: unknown, userId = USER): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      [SYNC_USER_HEADER]: userId,
    },
  });

function gatewayAnswering(response: Response | Error) {
  const fetch = vi.fn<FetchLike>(async () => {
    if (response instanceof Error) throw response;
    return response;
  });
  return {
    gateway: createHttpSyncGateway({
      origin: "http://s",
      workspaceId: "w1",
      userId: USER,
      fetch,
    }),
    fetch,
  };
}

describe("createHttpSyncGateway: push", () => {
  it("sends the wire envelope with the protocol and workspace headers and maps the results", async () => {
    const { gateway, fetch } = gatewayAnswering(
      json(200, {
        results: [
          {
            kind: "rejected",
            id: created.id,
            reason: "nope",
            change: { seq: 1, aggregateId: todoId, snapshot: null },
          },
        ],
      }),
    );

    const outcome = await gateway.push([created]);

    const call = fetch.mock.calls[0];
    if (call === undefined) throw new Error("no request was sent");
    const [url, init] = call;
    if (init === undefined) throw new Error("no request init");
    expect(url).toBe("http://s/sync/push");
    expect(init.method).toBe("POST");
    const headers = init.headers as Record<string, string>;
    expect(headers[SYNC_PROTOCOL_HEADER]).toBe(String(SYNC_PROTOCOL_VERSION));
    expect(headers[SYNC_WORKSPACE_HEADER]).toBe("w1");
    expect(JSON.parse(String(init.body))).toEqual({
      events: [
        {
          id: created.id,
          type: "todo.created",
          aggregateId: todoId,
          occurredAt: 1_000,
          payload: { todoId, title: "a" },
        },
      ],
    });
    expect(outcome).toEqual({
      kind: "ok",
      results: [
        {
          kind: "rejected",
          id: created.id,
          reason: "nope",
          change: { seq: 1, aggregateId: todoId, snapshot: null },
        },
      ],
    });
  });

  it.each([
    ["401", json(401, {}), { kind: "unauthorized" }],
    ["403", json(403, {}), { kind: "forbidden" }],
    ["426", json(426, {}), { kind: "outdated" }],
  ])("maps %s", async (_label, response, expected) => {
    const { gateway } = gatewayAnswering(response);
    expect(await gateway.push([created])).toEqual(expected);
  });

  it("reports an answer given on another user's behalf as unauthorized", async () => {
    const { gateway } = gatewayAnswering(json(200, { results: [] }, "u2"));
    expect(await gateway.push([created])).toEqual({ kind: "unauthorized" });
  });

  it("turns a refused envelope (400) into retryable results", async () => {
    const { gateway } = gatewayAnswering(json(400, { error: "INVALID" }));
    expect(await gateway.push([created])).toEqual({
      kind: "ok",
      results: [
        {
          kind: "retryable",
          id: created.id,
          reason: "HTTP 400: request refused",
        },
      ],
    });
  });

  it.each([
    ["a network error", new TypeError("Failed to fetch")],
    ["a 5xx", json(503, {})],
    [
      "a body it cannot parse",
      new Response("<html>", {
        status: 200,
        headers: { [SYNC_USER_HEADER]: USER },
      }),
    ],
  ])("reports %s as unreachable", async (_label, response) => {
    const { gateway } = gatewayAnswering(response);
    expect((await gateway.push([created])).kind).toBe("unreachable");
  });
});

describe("createHttpSyncGateway: pull", () => {
  it("passes since / limit and returns the page", async () => {
    const { gateway, fetch } = gatewayAnswering(
      json(200, { changes: [], cursor: 7, hasMore: false }),
    );
    const outcome = await gateway.pull({ since: 3, limit: 50 });
    expect(fetch.mock.calls[0]?.[0]).toBe(
      "http://s/sync/pull?since=3&limit=50",
    );
    const pullHeaders = fetch.mock.calls[0]?.[1]?.headers as
      | Record<string, string>
      | undefined;
    expect(pullHeaders?.[SYNC_WORKSPACE_HEADER]).toBe("w1");
    expect(outcome).toEqual({
      kind: "ok",
      changes: [],
      cursor: 7,
      hasMore: false,
    });
  });

  it.each([
    ["410", json(410, {}), "gone"],
    ["401", json(401, {}), "unauthorized"],
    ["403", json(403, {}), "forbidden"],
    ["426", json(426, {}), "outdated"],
    ["network", new TypeError("offline"), "unreachable"],
    [
      "another user's page",
      json(200, { changes: [], cursor: 0, hasMore: false }, "u2"),
      "unauthorized",
    ],
  ])("maps %s", async (_label, response, kind) => {
    const { gateway } = gatewayAnswering(response);
    expect((await gateway.pull({ since: 0 })).kind).toBe(kind);
  });
});

describe("createHttpSyncGateway: subscribe", () => {
  class FakeSocket implements WebSocketLike {
    static last: FakeSocket | null = null;
    readonly url: string;
    readonly listeners = new Map<string, Array<(event: unknown) => void>>();
    closed = false;
    constructor(url: string) {
      this.url = url;
      FakeSocket.last = this;
    }
    addEventListener(type: string, listener: (event: never) => void): void {
      const list = this.listeners.get(type) ?? [];
      list.push(listener as (event: unknown) => void);
      this.listeners.set(type, list);
    }
    fire(type: string, event: unknown = {}): void {
      for (const listener of this.listeners.get(type) ?? []) listener(event);
    }
    close(): void {
      this.closed = true;
    }
  }

  const socketGateway = () =>
    createHttpSyncGateway({
      origin: "https://s",
      workspaceId: "w1",
      userId: USER,
      webSocket: (url) => new FakeSocket(url),
    });

  it("dispatches ready / change frames and closes once", () => {
    const gateway = socketGateway();
    const onReady = vi.fn();
    const onChange = vi.fn();
    const onClose = vi.fn();

    const subscription = gateway.subscribe({ onReady, onChange, onClose });
    const socket = FakeSocket.last;
    if (socket === null) throw new Error("no socket");

    expect(socket.url).toBe(
      `wss://s/sync/ws?protocol=${SYNC_PROTOCOL_VERSION}&workspace=w1`,
    );
    socket.fire("message", {
      data: JSON.stringify({ type: "ready", userId: USER }),
    });
    socket.fire("message", { data: "not json" });
    socket.fire("message", { data: JSON.stringify({ type: "unknown" }) });
    socket.fire("message", {
      data: JSON.stringify({
        type: "change",
        change: { seq: 2, aggregateId: todoId, snapshot: null },
      }),
    });
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith({
      seq: 2,
      aggregateId: todoId,
      snapshot: null,
    });

    socket.fire("error");
    socket.fire("close");
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(socket.closed).toBe(true);

    subscription.close();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes without ready when the socket was authorised for another user", () => {
    const gateway = socketGateway();
    const onReady = vi.fn();
    const onClose = vi.fn();
    gateway.subscribe({ onReady, onChange: vi.fn(), onClose });
    const socket = FakeSocket.last;
    if (socket === null) throw new Error("no socket");

    socket.fire("message", {
      data: JSON.stringify({ type: "ready", userId: "u2" }),
    });
    expect(onReady).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(socket.closed).toBe(true);
  });

  it("closes the subscription when the socket cannot be created", async () => {
    const gateway = createHttpSyncGateway({
      origin: "http://s",
      workspaceId: "w1",
      userId: USER,
      webSocket: () => {
        throw new Error("no WebSocket here");
      },
    });
    const onClose = vi.fn();
    gateway.subscribe({ onReady: vi.fn(), onChange: vi.fn(), onClose });
    await Promise.resolve();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
