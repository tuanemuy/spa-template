import { type FormEvent, useCallback, useEffect, useId, useState } from "react";
import { authClient } from "@/auth/client";
import { useRequiredSession } from "@/auth/context";
import { displayError } from "@/presentation/errorDisplay";
import { validateInput } from "@/presentation/validator";
import { inviteMemberSchema } from "../../auth/schema";

const validateInvite = validateInput(inviteMemberSchema);

type Member = Readonly<{
  id: string;
  userId: string;
  role: string;
  user: Readonly<{ name: string; email: string }>;
}>;

type Invitation = Readonly<{
  id: string;
  email: string;
  role: string;
  status: string;
}>;

const ROLE_LABEL: Record<string, string> = {
  owner: "オーナー",
  admin: "管理者",
  member: "メンバー",
};

/**
 * Who is in this workspace, plus invitations. Inviting and removing are
 * for owners and admins — the server enforces that; hiding the controls
 * from everyone else only keeps buttons that would fail off the page.
 * There is no mail transport in the template, so a pending invitation
 * shows the link to hand over; the invitee accepts it at `/invite/<id>`
 * after signing in.
 */
export function MembersPanel() {
  const session = useRequiredSession();
  const organizationId = session.workspaceId;
  const [members, setMembers] = useState<readonly Member[] | null>(null);
  const [invitations, setInvitations] = useState<readonly Invitation[]>([]);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<"member" | "admin">("member");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const emailId = useId();
  const roleId = useId();

  const load = useCallback(async () => {
    const [listed, invited] = await Promise.all([
      authClient.organization.listMembers({ query: { organizationId } }),
      authClient.organization.listInvitations({ query: { organizationId } }),
    ]);
    if (listed.error) throw new Error(listed.error.message);
    setMembers(listed.data.members);
    setInvitations(
      invited.error
        ? []
        : invited.data.filter((invitation) => invitation.status === "pending"),
    );
  }, [organizationId]);

  useEffect(() => {
    load().catch((cause: unknown) => setMessage(displayError(cause)));
  }, [load]);

  const run = async (
    action: () => Promise<{
      error: { message?: string | undefined } | null;
    }>,
  ) => {
    setMessage(null);
    setBusy(true);
    try {
      const result = await action();
      if (result.error) {
        setMessage(result.error.message ?? "操作に失敗しました");
        return;
      }
      await load();
    } catch (cause) {
      setMessage(displayError(cause));
    } finally {
      setBusy(false);
    }
  };

  const invite = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void run(async () => {
      const input = validateInvite({ email, role });
      const result = await authClient.organization.inviteMember({
        ...input,
        organizationId,
      });
      if (!result.error) setEmail("");
      return result;
    });
  };

  const inviteUrl = (invitation: Invitation): string =>
    `${window.location.origin}/invite/${invitation.id}`;

  const myRole = members?.find(
    (member) => member.userId === session.userId,
  )?.role;
  const canManage = myRole === "owner" || myRole === "admin";

  return (
    <section>
      <h1>メンバー — {session.workspaceName}</h1>
      {members === null ? (
        <p>読み込み中…</p>
      ) : (
        <ul>
          {members.map((member) => (
            <li key={member.id}>
              {member.user.name}（{member.user.email}）·{" "}
              {ROLE_LABEL[member.role] ?? member.role}
              {canManage &&
              member.userId !== session.userId &&
              member.role !== "owner" ? (
                <>
                  {" "}
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void run(() =>
                        authClient.organization.removeMember({
                          memberIdOrEmail: member.id,
                          organizationId,
                        }),
                      )
                    }
                  >
                    外す
                  </button>
                </>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {canManage ? (
        <>
          <h2>招待する</h2>
          <form onSubmit={invite}>
            <label htmlFor={emailId}>メールアドレス</label>
            <input
              id={emailId}
              name="email"
              type="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              required
            />
            <label htmlFor={roleId}>役割</label>
            <select
              id={roleId}
              name="role"
              value={role}
              onChange={(event) =>
                setRole(event.target.value === "admin" ? "admin" : "member")
              }
            >
              <option value="member">メンバー</option>
              <option value="admin">管理者</option>
            </select>
            <button type="submit" disabled={busy || email.trim().length === 0}>
              招待リンクを発行
            </button>
          </form>
        </>
      ) : null}
      {canManage && invitations.length > 0 ? (
        <>
          <h2>保留中の招待</h2>
          <ul>
            {invitations.map((invitation) => (
              <li key={invitation.id}>
                {invitation.email} ·{" "}
                {ROLE_LABEL[invitation.role] ?? invitation.role}{" "}
                <code>{inviteUrl(invitation)}</code>{" "}
                <button
                  type="button"
                  onClick={() =>
                    void navigator.clipboard?.writeText(inviteUrl(invitation))
                  }
                >
                  リンクをコピー
                </button>{" "}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void run(() =>
                      authClient.organization.cancelInvitation({
                        invitationId: invitation.id,
                      }),
                    )
                  }
                >
                  取り消す
                </button>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      <p role="alert" className="text-red-500" aria-live="polite">
        {message ?? ""}
      </p>
    </section>
  );
}
