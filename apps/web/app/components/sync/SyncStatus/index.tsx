import { Link } from "@tanstack/react-router";
import { useAppUpdate } from "@/pwa/context";
import { useRuntime } from "@/store/context";
import type { SyncState } from "@/sync/ports";
import { useSyncStatus } from "@/sync/useSyncStatus";

const STATE_LABEL: Record<SyncState, string> = {
  online: "オンライン",
  offline: "オフライン",
  unauthorized: "再ログインが必要",
  forbidden: "このワークスペースにアクセスできません",
  outdated: "新しいバージョンがあります",
};

/**
 * Connection indicator. Reads the status store the leader tab publishes
 * into (directly on the leader, via the tab channel elsewhere).
 */
export function SyncStatus() {
  const { sync } = useRuntime();
  const update = useAppUpdate();
  const status = useSyncStatus(sync.status);

  return (
    <div role="status" aria-live="polite" data-sync-state={status.state}>
      <span>{STATE_LABEL[status.state]}</span>
      {status.pending > 0 ? <span> · 未同期 {status.pending} 件</span> : null}
      {status.leader ? <span> · このタブが同期を担当</span> : null}
      {status.state === "outdated" ? (
        // `426` means this build is behind the server: fetch the new
        // worker and reload into it (a plain reload would serve the
        // precached, still-outdated shell).
        <button type="button" onClick={() => void update.reload()}>
          更新して再読み込み
        </button>
      ) : null}
      {status.state === "unauthorized" ? (
        <Link to="/login" search={{ redirect: "/todo" }}>
          ログイン
        </Link>
      ) : null}
      {status.state === "forbidden" ? (
        <Link to="/workspaces" search={{ reason: "forbidden" }}>
          ワークスペースを選び直す
        </Link>
      ) : null}
    </div>
  );
}
