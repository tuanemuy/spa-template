/**
 * The shape of `registerSW` from `virtual:pwa-register`, kept as a port
 * so the store (and its tests) never import the virtual module.
 */
export type RegisterServiceWorker = (options: {
  onNeedRefresh?: () => void;
  onOfflineReady?: () => void;
  onRegisteredSW?: (
    url: string,
    registration: ServiceWorkerRegistration | undefined,
  ) => void;
  onRegisterError?: (error: unknown) => void;
}) => (reloadPage?: boolean) => Promise<void>;

export type AppUpdateState = Readonly<{
  /** A new build is installed and waiting; `apply` activates it. */
  needRefresh: boolean;
  /** First install finished: the shell now works without the network. */
  offlineReady: boolean;
}>;

export type AppUpdateStore = Readonly<{
  get(): AppUpdateState;
  subscribe(listener: () => void): () => void;
  /** Activates the waiting worker and reloads the page. */
  apply(): Promise<void>;
  /**
   * For a `426` from the sync server: checks for a new build right now,
   * applies it if one turns up, and reloads either way.
   */
  reload(): Promise<void>;
  dismissOfflineReady(): void;
}>;

export type AppUpdateStoreDeps = Readonly<{
  register: RegisterServiceWorker;
  reloadPage: () => void;
  onError?: (error: unknown) => void;
  /** How long `reload` waits for a fresh worker before a plain reload. */
  updateTimeoutMs?: number;
}>;

const INITIAL: AppUpdateState = { needRefresh: false, offlineReady: false };
const DEFAULT_UPDATE_TIMEOUT_MS = 3_000;

export function createAppUpdateStore(deps: AppUpdateStoreDeps): AppUpdateStore {
  const timeoutMs = deps.updateTimeoutMs ?? DEFAULT_UPDATE_TIMEOUT_MS;
  let state = INITIAL;
  let registration: ServiceWorkerRegistration | undefined;
  const listeners = new Set<() => void>();

  const set = (patch: Partial<AppUpdateState>): void => {
    const next = { ...state, ...patch };
    if (
      next.needRefresh === state.needRefresh &&
      next.offlineReady === state.offlineReady
    ) {
      return;
    }
    state = next;
    for (const listener of listeners) listener();
  };

  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const updateWorker = deps.register({
    onNeedRefresh: () => set({ needRefresh: true }),
    onOfflineReady: () => set({ offlineReady: true }),
    onRegisteredSW: (_url, reg) => {
      registration = reg;
    },
    ...(deps.onError !== undefined ? { onRegisterError: deps.onError } : {}),
  });

  const apply = (): Promise<void> => updateWorker(true);

  const waitForRefresh = (): Promise<boolean> =>
    new Promise((resolve) => {
      if (state.needRefresh) {
        resolve(true);
        return;
      }
      const stop = subscribe(() => {
        if (!state.needRefresh) return;
        stop();
        clearTimeout(timer);
        resolve(true);
      });
      const timer = setTimeout(() => {
        stop();
        resolve(false);
      }, timeoutMs);
    });

  return {
    get: () => state,
    subscribe,
    apply,
    reload: async () => {
      // `update()` only starts the check; the new worker reports through
      // `onNeedRefresh` once installed, so wait for that (bounded).
      if (registration !== undefined) {
        await registration.update().catch(deps.onError ?? (() => {}));
      }
      if (await waitForRefresh()) {
        await apply();
        return;
      }
      deps.reloadPage();
    },
    dismissOfflineReady: () => set({ offlineReady: false }),
  };
}

/** No service worker (tests, unsupported browsers): reloads are plain. */
export function createNoopAppUpdateStore(
  reloadPage: () => void = () => {},
): AppUpdateStore {
  return {
    get: () => INITIAL,
    subscribe: () => () => {},
    apply: async () => reloadPage(),
    reload: async () => reloadPage(),
    dismissOfflineReady: () => {},
  };
}
