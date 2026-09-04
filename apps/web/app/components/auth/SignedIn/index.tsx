import { useLocation, useNavigate } from "@tanstack/react-router";
import { type ReactNode, useEffect } from "react";
import { type AuthUser, authClient } from "@/auth/client";
import { RoutePendingFallback } from "@/components/ui/RoutePendingFallback";

/**
 * Gate for the public-but-signed-in pages (`/workspaces`, `/invite/*`):
 * asks Better Auth for the session and sends a visitor without one to
 * `/login`, coming back here afterwards. Unlike `_authed`, this does hit
 * the network — these pages need the server anyway.
 */
export function SignedIn({
  children,
}: {
  children: (user: AuthUser) => ReactNode;
}) {
  const { data, isPending } = authClient.useSession();
  const navigate = useNavigate();
  const location = useLocation();

  useEffect(() => {
    if (!isPending && data === null) {
      void navigate({
        to: "/login",
        search: { redirect: location.href },
        replace: true,
      });
    }
  }, [isPending, data, navigate, location.href]);

  if (isPending) return <RoutePendingFallback />;
  if (data === null) return null;
  return <>{children(data.user)}</>;
}
