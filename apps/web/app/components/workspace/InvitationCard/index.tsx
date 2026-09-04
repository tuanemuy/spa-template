import { Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { type AuthUser, authClient } from "@/auth/client";
import { writeSessionHint } from "@/auth/sessionHint";
import { displayError } from "@/presentation/errorDisplay";

type Invitation = Readonly<{
  id: string;
  organizationId: string;
  organizationName: string;
  inviterEmail: string;
  email: string;
  role: string;
  status: string;
}>;

type Props = {
  invitationId: string;
  user: AuthUser;
};

/** Shows one invitation and lets the signed-in user accept or decline it. */
export function InvitationCard({ invitationId, user }: Props) {
  const navigate = useNavigate();
  const [invitation, setInvitation] = useState<Invitation | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    authClient.organization
      .getInvitation({ query: { id: invitationId } })
      .then((result) => {
        if (cancelled) return;
        if (result.error) {
          setMessage(result.error.message ?? "招待が見つかりません");
          return;
        }
        setInvitation(result.data);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setMessage(displayError(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [invitationId]);

  const accept = async () => {
    if (invitation === null) return;
    setBusy(true);
    setMessage(null);
    try {
      const result = await authClient.organization.acceptInvitation({
        invitationId,
      });
      if (result.error) {
        setMessage(result.error.message ?? "参加できませんでした");
        return;
      }
      writeSessionHint({
        userId: user.id,
        userName: user.name,
        workspaceId: invitation.organizationId,
        workspaceName: invitation.organizationName,
      });
      window.location.assign("/todo");
    } finally {
      setBusy(false);
    }
  };

  const reject = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const result = await authClient.organization.rejectInvitation({
        invitationId,
      });
      if (result.error) {
        setMessage(result.error.message ?? "辞退できませんでした");
        return;
      }
      void navigate({ to: "/workspaces" });
    } finally {
      setBusy(false);
    }
  };

  if (invitation === null) {
    return (
      <p role="alert" aria-live="polite">
        {message ?? "読み込み中…"}
      </p>
    );
  }

  return (
    <div>
      <p>
        <strong>{invitation.organizationName}</strong> から {invitation.role}{" "}
        として招待されています（招待者: {invitation.inviterEmail}）。
      </p>
      {invitation.email.toLowerCase() !== user.email.toLowerCase() ? (
        <p className="text-red-500">
          この招待は {invitation.email} 宛です。ログイン中のアカウント（
          {user.email}）では受け取れません。
        </p>
      ) : invitation.status !== "pending" ? (
        <p>この招待はすでに処理されています。</p>
      ) : (
        <p>
          <button type="button" disabled={busy} onClick={() => void accept()}>
            参加する
          </button>{" "}
          <button type="button" disabled={busy} onClick={() => void reject()}>
            辞退する
          </button>
        </p>
      )}
      <p role="alert" className="text-red-500" aria-live="polite">
        {message ?? ""}
      </p>
      <p>
        <Link to="/workspaces">ワークスペース一覧へ</Link>
      </p>
    </div>
  );
}
