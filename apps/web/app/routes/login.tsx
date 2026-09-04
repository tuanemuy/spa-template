import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { z } from "zod";
import { authClient } from "@/auth/client";
import { safeRedirect } from "@/auth/redirect";
import { clearSessionHint, readSessionHint } from "@/auth/sessionHint";
import { LoginForm } from "@/components/auth/LoginForm";
import { RoutePendingFallback } from "@/components/ui/RoutePendingFallback";

const searchSchema = z.object({
  redirect: z.string().max(2_048).optional(),
  error: z.string().max(200).optional(),
});

export const Route = createFileRoute("/login")({
  validateSearch: searchSchema,
  component: LoginPage,
});

/**
 * Sign in, and the landing spot of every OAuth callback. Once a session
 * exists — already in the cookie, or just created by the form, which
 * `useSession` picks up on its own — the page decides where to go: back
 * into the workspace the hint names when it belongs to this user (a full
 * reload, so the runtime restarts its relay), otherwise to the workspace
 * picker.
 */
function LoginPage() {
  const { redirect, error } = Route.useSearch();
  const navigate = useNavigate();
  const session = authClient.useSession();
  const userId = session.data?.user.id ?? null;

  useEffect(() => {
    if (userId === null) return;
    const hint = readSessionHint();
    const target = safeRedirect(redirect);
    if (hint !== null && hint.userId === userId) {
      window.location.assign(target ?? "/todo");
      return;
    }
    clearSessionHint();
    void navigate({
      to: "/workspaces",
      search: target !== null ? { redirect: target } : {},
      replace: true,
    });
  }, [userId, redirect, navigate]);

  if (session.isPending || userId !== null) return <RoutePendingFallback />;

  return (
    <main>
      <h1>ログイン</h1>
      {error !== undefined ? (
        <p role="alert" className="text-red-500">
          ログインに失敗しました（{error}）
        </p>
      ) : null}
      <LoginForm
        callbackPath={`/login${redirect !== undefined ? `?redirect=${encodeURIComponent(redirect)}` : ""}`}
      />
    </main>
  );
}
