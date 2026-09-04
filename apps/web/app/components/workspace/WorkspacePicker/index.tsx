import { type FormEvent, useCallback, useEffect, useId, useState } from "react";
import { type AuthUser, authClient } from "@/auth/client";
import { signOutEverywhere } from "@/auth/logout";
import { safeRedirect } from "@/auth/redirect";
import { writeSessionHint } from "@/auth/sessionHint";
import { displayError } from "@/presentation/errorDisplay";
import { validateInput } from "@/presentation/validator";
import { useOptionalRuntime } from "@/store/context";
import { createWorkspaceSchema } from "../../auth/schema";

const validateCreateWorkspace = validateInput(createWorkspaceSchema);

type Workspace = Readonly<{ id: string; name: string }>;
type Invitation = Readonly<{
  id: string;
  organizationId: string;
  organizationName: string;
  role: string;
  status: string;
}>;

type Props = {
  user: AuthUser;
  redirect?: string;
};

/**
 * Lists the user's workspaces and pending invitations, creates a new
 * workspace, and — the one thing that matters — records the choice in
 * the session hint and reloads. From then on the app boots straight
 * into that workspace's database without asking the server.
 */
export function WorkspacePicker({ user, redirect }: Props) {
  const runtime = useOptionalRuntime();
  const [workspaces, setWorkspaces] = useState<readonly Workspace[] | null>(
    null,
  );
  const [invitations, setInvitations] = useState<readonly Invitation[]>([]);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const nameId = useId();

  const load = useCallback(async () => {
    const [list, invited] = await Promise.all([
      authClient.organization.list(),
      authClient.organization.listUserInvitations(),
    ]);
    if (list.error) throw new Error(list.error.message);
    setWorkspaces(list.data.map(({ id, name }) => ({ id, name })));
    setInvitations(
      invited.error
        ? []
        : invited.data.filter((invitation) => invitation.status === "pending"),
    );
  }, []);

  useEffect(() => {
    load().catch((cause: unknown) => setMessage(displayError(cause)));
  }, [load]);

  const select = (workspace: Workspace): void => {
    writeSessionHint({
      userId: user.id,
      userName: user.name,
      workspaceId: workspace.id,
      workspaceName: workspace.name,
    });
    window.location.assign(safeRedirect(redirect) ?? "/todo");
  };

  const create = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setMessage(null);
    setBusy(true);
    try {
      const input = validateCreateWorkspace({ name });
      const result = await authClient.organization.create({
        name: input.name,
        slug: `ws-${crypto.randomUUID().slice(0, 8)}`,
      });
      if (result.error) {
        setMessage(result.error.message ?? "作成できませんでした");
        return;
      }
      select(result.data);
    } catch (cause) {
      setMessage(displayError(cause));
    } finally {
      setBusy(false);
    }
  };

  const accept = async (invitation: Invitation) => {
    setMessage(null);
    setBusy(true);
    try {
      const result = await authClient.organization.acceptInvitation({
        invitationId: invitation.id,
      });
      if (result.error) {
        setMessage(result.error.message ?? "参加できませんでした");
        return;
      }
      select({
        id: invitation.organizationId,
        name: invitation.organizationName,
      });
    } finally {
      setBusy(false);
    }
  };

  const logout = async () => {
    setBusy(true);
    try {
      let result = await signOutEverywhere(runtime);
      if (result.kind === "unsynced") {
        const total = result.pending + result.quarantined;
        const discard = window.confirm(
          `未同期の変更が ${total} 件あります。破棄してログアウトしますか？`,
        );
        if (!discard) return;
        result = await signOutEverywhere(runtime, { discardUnsynced: true });
      }
      window.location.assign("/login");
    } catch (cause) {
      setMessage(displayError(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <p>
        {user.name} としてログイン中{" "}
        <button type="button" onClick={() => void logout()} disabled={busy}>
          ログアウト
        </button>
      </p>
      <section>
        <h2>参加しているワークスペース</h2>
        {workspaces === null ? (
          <p>読み込み中…</p>
        ) : workspaces.length === 0 ? (
          <p>
            まだワークスペースがありません。下のフォームから作成してください。
          </p>
        ) : (
          <ul>
            {workspaces.map((workspace) => (
              <li key={workspace.id}>
                <button type="button" onClick={() => select(workspace)}>
                  {workspace.name}
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
      {invitations.length > 0 ? (
        <section>
          <h2>届いている招待</h2>
          <ul>
            {invitations.map((invitation) => (
              <li key={invitation.id}>
                {invitation.organizationName}（{invitation.role}）{" "}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void accept(invitation)}
                >
                  参加する
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <section>
        <h2>新しいワークスペース</h2>
        <form onSubmit={(event) => void create(event)}>
          <label htmlFor={nameId}>名前</label>
          <input
            id={nameId}
            name="name"
            type="text"
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={64}
            required
          />
          <button type="submit" disabled={busy || name.trim().length === 0}>
            作成して開く
          </button>
        </form>
      </section>
      <p role="alert" className="text-red-500" aria-live="polite">
        {message ?? ""}
      </p>
    </div>
  );
}
