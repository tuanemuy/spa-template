import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { SignedIn } from "@/components/auth/SignedIn";
import { WorkspacePicker } from "@/components/workspace/WorkspacePicker";

const searchSchema = z.object({
  redirect: z.string().max(2_048).optional(),
  reason: z.enum(["forbidden"]).optional(),
});

export const Route = createFileRoute("/workspaces")({
  validateSearch: searchSchema,
  component: WorkspacesPage,
});

/**
 * Pick, create or join a workspace. Needs a server session (this page is
 * where the network is allowed) but no workspace database: choosing one
 * writes the hint and reloads into it.
 */
function WorkspacesPage() {
  const { redirect, reason } = Route.useSearch();
  return (
    <main>
      <h1>ワークスペース</h1>
      {reason === "forbidden" ? (
        <p role="alert" className="text-red-500">
          そのワークスペースにはアクセスできません。別のワークスペースを選んでください。
        </p>
      ) : null}
      <SignedIn>
        {(user) => (
          <WorkspacePicker
            user={user}
            {...(redirect !== undefined ? { redirect } : {})}
          />
        )}
      </SignedIn>
    </main>
  );
}
