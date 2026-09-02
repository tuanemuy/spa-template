import { Link, Outlet } from "@tanstack/react-router";
import { useState } from "react";

/**
 * Shared shell for `/todo/*` routes — rendered once by the parent route's
 * `component` so its client state (here: `sidebarOpen`) survives navigation
 * between sibling leaves.
 */
export function TodoShell() {
  const [sidebarOpen, setSidebarOpen] = useState(true);
  return (
    <div>
      <header>
        <button type="button" onClick={() => setSidebarOpen((v) => !v)}>
          {sidebarOpen ? "サイドバーを閉じる" : "サイドバーを開く"}
        </button>
        <nav>
          <Link to="/">← Home</Link>
        </nav>
      </header>
      <div>
        {sidebarOpen ? (
          <aside>
            <nav>
              <ul>
                <li>
                  <Link to="/todo">一覧</Link>
                </li>
                <li>
                  <Link to="/todo/about">このテンプレについて</Link>
                </li>
              </ul>
            </nav>
          </aside>
        ) : null}
        <main>
          <Outlet />
        </main>
      </div>
    </div>
  );
}
