import {
  createContext,
  type ReactNode,
  useContext,
  useSyncExternalStore,
} from "react";
import {
  type AppUpdateState,
  type AppUpdateStore,
  createNoopAppUpdateStore,
} from "./updateStore";

// Defaulting to the no-op store means components that mention updates
// (the sync indicator, the prompt) render in tests without a provider.
const AppUpdateContext = createContext<AppUpdateStore>(
  createNoopAppUpdateStore(() => {
    if (typeof window !== "undefined") window.location.reload();
  }),
);

export function AppUpdateProvider({
  store,
  children,
}: {
  store: AppUpdateStore;
  children: ReactNode;
}) {
  return (
    <AppUpdateContext.Provider value={store}>
      {children}
    </AppUpdateContext.Provider>
  );
}

export function useAppUpdate(): AppUpdateStore {
  return useContext(AppUpdateContext);
}

export function useAppUpdateState(): AppUpdateState {
  const store = useAppUpdate();
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}
