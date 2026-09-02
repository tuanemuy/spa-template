import { useSyncExternalStore } from "react";
import type { SyncStatus, SyncStatusStore } from "./statusStore";

export function useSyncStatus(store: SyncStatusStore): SyncStatus {
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}
