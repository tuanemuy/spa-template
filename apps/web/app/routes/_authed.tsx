import {
  createFileRoute,
  Outlet,
  redirect,
  useLocation,
  useNavigate,
} from "@tanstack/react-router";
import { useEffect } from "react";
import { useRuntime } from "@/store/context";
import { useSyncStatus } from "@/sync/useSyncStatus";

/**
 * The signed-in half of the app. The guard reads the session hint from
 * the router context — a synchronous `localStorage` read done at boot —
 * and never the network, so `/todo` paints from IndexedDB before the
 * server has said anything. The server's word arrives through the sync
 * status: `401` sends the user to sign in again, `403` to pick another
 * workspace, and the local data stays put in both cases.
 */
export const Route = createFileRoute("/_authed")({
  beforeLoad: ({ context, location }) => {
    if (context.session === null) {
      throw redirect({ to: "/login", search: { redirect: location.href } });
    }
  },
  component: AuthedLayout,
});

function AuthedLayout() {
  return (
    <>
      <SyncGuard />
      <Outlet />
    </>
  );
}

function SyncGuard() {
  const { sync } = useRuntime();
  const { state } = useSyncStatus(sync.status);
  const navigate = useNavigate();
  const location = useLocation();

  useEffect(() => {
    if (state === "unauthorized") {
      void navigate({ to: "/login", search: { redirect: location.href } });
    } else if (state === "forbidden") {
      void navigate({ to: "/workspaces", search: { reason: "forbidden" } });
    }
  }, [state, navigate, location.href]);

  return null;
}
