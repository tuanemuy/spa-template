import "fake-indexeddb/auto";
import {
  readOutboxRows,
  setupTestContainer,
} from "@repo/core/adapters/indexeddb/__tests__/helpers";
import { describe, expect, it, vi } from "vitest";
import { FakeIdGenerator } from "../../__tests__/fakes";
import { createTodo } from "../../todo/createTodo";
import type { SyncChange } from "../change";
import { createDownlink } from "../downlink";
import type {
  PullArgs,
  PullOutcome,
  SubscribeHandlers,
  SyncGateway,
} from "../gateway";
import { UnreachableSyncGateway } from "../gateway";

const ids = new FakeIdGenerator();

function serverChange(seq: number, title: string, id = ids.next()): SyncChange {
  return {
    seq,
    aggregateId: id,
    snapshot: { id, title, status: "active", createdAt: 1, updatedAt: 1 },
  };
}

/**
 * A gateway whose pulls are answered by a script and whose subscription
 * the test drives by hand (`ready`, `emit`, `drop`).
 */
function scriptedGateway() {
  const pulls: Array<(args: PullArgs) => Promise<PullOutcome>> = [];
  const pulled: number[] = [];
  let handlers: SubscribeHandlers | null = null;
  let subscriptions = 0;
  const gateway: SyncGateway = {
    ...UnreachableSyncGateway,
    pull: (args) => {
      pulled.push(args.since);
      const next = pulls.shift();
      return next !== undefined
        ? next(args)
        : Promise.resolve({
            kind: "unreachable",
            cause: new Error("unscripted pull"),
          });
    },
    subscribe: (h) => {
      subscriptions += 1;
      handlers = h;
      return {
        close: () => {
          if (handlers === h) handlers = null;
        },
      };
    },
  };
  return {
    gateway,
    pulled,
    get subscriptions() {
      return subscriptions;
    },
    onPull: (fn: (args: PullArgs) => Promise<PullOutcome>) => pulls.push(fn),
    page: (changes: SyncChange[], cursor: number, hasMore = false) =>
      pulls.push(async () => ({ kind: "ok", changes, cursor, hasMore })),
    ready: () => handlers?.onReady(),
    emit: (change: SyncChange) => handlers?.onChange(change),
    drop: () => {
      const h = handlers;
      handlers = null;
      h?.onClose();
    },
  };
}

describe("createDownlink (IndexedDB)", () => {
  const get = setupTestContainer();

  function open(server: ReturnType<typeof scriptedGateway>) {
    const { container } = get();
    const onTransport = vi.fn();
    const onApplied = vi.fn();
    const onResync = vi.fn();
    const downlink = createDownlink({
      container,
      gateway: server.gateway,
      onTransport,
      onApplied,
      onResync,
      pageSize: 10,
    });
    return { container, downlink, onTransport, onApplied, onResync };
  }

  it("buffers live changes until the catch-up pull is applied, then drains them in seq order", async () => {
    const server = scriptedGateway();
    const { container, downlink, onApplied } = open(server);
    await container.syncMetaRepository.setCursor(2);

    let releasePull: () => void = () => {};
    const three = serverChange(3, "three");
    server.onPull(
      () =>
        new Promise((resolve) => {
          releasePull = () =>
            resolve({
              kind: "ok",
              changes: [three],
              cursor: 3,
              hasMore: false,
            });
        }),
    );

    const connected = downlink.connect();
    server.ready();
    await new Promise((resolve) => setTimeout(resolve, 5));
    // Live commits arrive while the pull is still in flight — out of order.
    const five = serverChange(5, "five");
    const four = serverChange(4, "four");
    server.emit(five);
    server.emit(four);
    releasePull();
    await connected;

    expect(server.pulled).toEqual([2]);
    expect(onApplied.mock.calls.map(([idList]) => idList)).toEqual([
      [three.aggregateId],
      [four.aggregateId],
      [five.aggregateId],
    ]);
    expect(await container.syncMetaRepository.getCursor()).toBe(5);
    expect(downlink.isConnected()).toBe(true);

    // After the drain, live changes apply straight away.
    const six = serverChange(6, "six");
    server.emit(six);
    await vi.waitFor(async () => {
      expect(await container.syncMetaRepository.getCursor()).toBe(6);
    });
  });

  it("bootstraps again on `gone` and keeps the outbox", async () => {
    const server = scriptedGateway();
    const { container, downlink, onResync } = open(server);
    const { db } = get();
    await container.syncMetaRepository.setCursor(2);
    const localId = ids.next();
    await createTodo({ container, input: { id: localId, title: "pending" } });
    server.onPull(async () => ({ kind: "gone" }));
    server.page([serverChange(8, "fresh")], 8);

    await downlink.catchUp();

    expect(server.pulled).toEqual([2, 0]);
    expect(onResync).toHaveBeenCalledTimes(1);
    expect(await container.syncMetaRepository.getCursor()).toBe(8);
    expect(
      (await container.todoRepository.findAll()).map((row) => row.title),
    ).toEqual(expect.arrayContaining(["fresh", "pending"]));
    expect(await readOutboxRows(db)).toHaveLength(1);
  });

  it("bootstraps when the replica has no cursor yet", async () => {
    const server = scriptedGateway();
    const { container, downlink, onResync, onTransport } = open(server);
    server.page([serverChange(1, "one")], 1);

    const connected = downlink.connect();
    server.ready();
    await connected;

    expect(server.pulled).toEqual([0]);
    expect(onResync).toHaveBeenCalledTimes(1);
    expect(onTransport).toHaveBeenLastCalledWith("online");
    expect(await container.syncMetaRepository.getCursor()).toBe(1);
  });

  it("reports the transport state of a failed catch-up and of a dropped subscription", async () => {
    const server = scriptedGateway();
    const { container, downlink, onTransport } = open(server);
    await container.syncMetaRepository.setCursor(1);
    server.onPull(async () => ({ kind: "unreachable", cause: new Error("x") }));
    server.onPull(async () => ({ kind: "unauthorized" }));

    await downlink.catchUp();
    expect(onTransport).toHaveBeenLastCalledWith("offline");

    await downlink.catchUp();
    expect(onTransport).toHaveBeenLastCalledWith("unauthorized");

    const connected = downlink.connect();
    server.drop();
    await connected;
    expect(downlink.isConnected()).toBe(false);
    expect(onTransport).toHaveBeenLastCalledWith("offline");
  });

  it("does not open a second subscription while one is up, and closes it on disconnect", async () => {
    const server = scriptedGateway();
    const { container, downlink } = open(server);
    await container.syncMetaRepository.setCursor(1);
    server.page([], 1);
    server.page([], 1);

    const first = downlink.connect();
    server.ready();
    await first;
    await downlink.connect();

    expect(server.subscriptions).toBe(1);
    downlink.disconnect();
    expect(downlink.isConnected()).toBe(false);
  });
});
