import { describe, expect, it, vi } from "vitest";
import {
  createAppUpdateStore,
  type RegisterServiceWorker,
} from "../updateStore";

type Hooks = Parameters<RegisterServiceWorker>[0];

function setup(options: { updateTimeoutMs?: number } = {}) {
  let hooks: Hooks = {};
  const updateWorker = vi.fn(async (_reload?: boolean) => {});
  const registration = {
    update: vi.fn(async () => {}),
  } as unknown as ServiceWorkerRegistration;
  const reloadPage = vi.fn();
  const register: RegisterServiceWorker = (given) => {
    hooks = given;
    return updateWorker;
  };
  const store = createAppUpdateStore({
    register,
    reloadPage,
    ...(options.updateTimeoutMs !== undefined
      ? { updateTimeoutMs: options.updateTimeoutMs }
      : {}),
  });
  hooks.onRegisteredSW?.("/sw.js", registration);
  return { store, hooks: () => hooks, updateWorker, registration, reloadPage };
}

describe("createAppUpdateStore", () => {
  it("publishes needRefresh / offlineReady from the worker's callbacks", () => {
    const { store, hooks } = setup();
    const listener = vi.fn();
    store.subscribe(listener);

    hooks().onOfflineReady?.();
    expect(store.get()).toEqual({ needRefresh: false, offlineReady: true });
    hooks().onNeedRefresh?.();
    expect(store.get()).toEqual({ needRefresh: true, offlineReady: true });
    hooks().onNeedRefresh?.();
    expect(listener).toHaveBeenCalledTimes(2);

    store.dismissOfflineReady();
    expect(store.get().offlineReady).toBe(false);
  });

  it("apply activates the waiting worker with a reload", async () => {
    const { store, updateWorker } = setup();
    await store.apply();
    expect(updateWorker).toHaveBeenCalledWith(true);
  });

  it("reload checks for a new build and applies the one that arrives", async () => {
    const { store, hooks, updateWorker, registration, reloadPage } = setup();
    const reloading = store.reload();
    expect(registration.update).toHaveBeenCalledTimes(1);

    hooks().onNeedRefresh?.();
    await reloading;

    expect(updateWorker).toHaveBeenCalledWith(true);
    expect(reloadPage).not.toHaveBeenCalled();
  });

  it("reload falls back to a plain reload when no new build turns up", async () => {
    const { store, updateWorker, reloadPage } = setup({ updateTimeoutMs: 5 });
    await store.reload();
    expect(reloadPage).toHaveBeenCalledTimes(1);
    expect(updateWorker).not.toHaveBeenCalled();
  });

  it("reload applies immediately when a build is already waiting", async () => {
    const { store, hooks, updateWorker, registration } = setup();
    hooks().onNeedRefresh?.();
    await store.reload();
    expect(registration.update).toHaveBeenCalledTimes(1);
    expect(updateWorker).toHaveBeenCalledWith(true);
  });
});
