import { Link, Outlet, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { useRequiredSession } from "@/auth/context";
import { signOutEverywhere } from "@/auth/logout";
import { useCommands } from "@/commands/context";
import { usePalette } from "@/components/palette/context";
import { QuarantinePanel } from "@/components/sync/QuarantinePanel";
import { SyncStatus } from "@/components/sync/SyncStatus";
import { Kbd } from "@/components/ui/Kbd";
import { displayError } from "@/presentation/errorDisplay";
import { useRuntime } from "@/store/context";

/**
 * Shared shell for `/todo/*` routes — rendered once by the parent route's
 * `component` so its client state (here: `sidebarOpen`) survives navigation
 * between sibling leaves.
 */
export function TodoShell() {
  const runtime = useRuntime();
  const session = useRequiredSession();
  const navigate = useNavigate();
  const palette = usePalette();
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [loggingOut, setLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState<string | null>(null);

  const onLogout = async () => {
    setLoggingOut(true);
    setLogoutError(null);
    try {
      let result = await signOutEverywhere(runtime);
      if (result.kind === "unsynced") {
        const total = result.pending + result.quarantined;
        const discard = window.confirm(
          `未同期の変更が ${total} 件あります。破棄してログアウトしますか？\n「キャンセル」を選ぶと同期の完了を待てます。`,
        );
        if (!discard) return;
        result = await signOutEverywhere(runtime, { discardUnsynced: true });
      }
      window.location.assign("/login");
    } catch (cause) {
      setLogoutError(displayError(cause));
    } finally {
      setLoggingOut(false);
    }
  };

  useCommands([
    {
      id: "view.sidebar",
      label: sidebarOpen ? "サイドバーを閉じる" : "サイドバーを開く",
      group: "表示",
      keys: ["["],
      run: () => setSidebarOpen((v) => !v),
    },
    {
      id: "session.logout",
      label: "ログアウト",
      group: "セッション",
      run: () => void onLogout(),
    },
  ]);

  return (
    <div>
      <header>
        <button type="button" onClick={() => setSidebarOpen((v) => !v)}>
          {sidebarOpen ? "サイドバーを閉じる" : "サイドバーを開く"}{" "}
          <Kbd chord="[" />
        </button>
        <nav>
          <Link to="/">← Home</Link>
        </nav>
        <button
          type="button"
          onClick={() => void navigate({ to: "/workspaces", search: {} })}
          title="ワークスペースを切り替え"
        >
          {session.workspaceName} <Kbd chord="g w" />
        </button>
        <button type="button" onClick={palette.open}>
          コマンド <Kbd chord="mod+k" />
        </button>
        <SyncStatus />
        <span>{session.userName}</span>
        <button type="button" onClick={onLogout} disabled={loggingOut}>
          ログアウト
        </button>
        <span aria-live="polite" className="text-red-500">
          {logoutError ?? ""}
        </span>
      </header>
      <div>
        {sidebarOpen ? (
          <aside className="motion-safe:animate-slide-in-left">
            <nav>
              <ul>
                <li>
                  <Link to="/todo">
                    一覧 <Kbd chord="g t" />
                  </Link>
                </li>
                <li>
                  <Link to="/todo/members">
                    メンバー <Kbd chord="g m" />
                  </Link>
                </li>
                <li>
                  <Link to="/todo/about">
                    このテンプレについて <Kbd chord="g a" />
                  </Link>
                </li>
              </ul>
            </nav>
          </aside>
        ) : null}
        <main>
          <QuarantinePanel />
          <Outlet />
        </main>
      </div>
    </div>
  );
}
