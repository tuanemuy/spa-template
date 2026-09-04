import { createFileRoute } from "@tanstack/react-router";
import { SignedIn } from "@/components/auth/SignedIn";
import { InvitationCard } from "@/components/workspace/InvitationCard";

export const Route = createFileRoute("/invite/$id")({
  component: InvitePage,
});

/** The link an invitation points at. Accepting selects the workspace. */
function InvitePage() {
  const { id } = Route.useParams();
  return (
    <main>
      <h1>ワークスペースへの招待</h1>
      <SignedIn>
        {(user) => <InvitationCard invitationId={id} user={user} />}
      </SignedIn>
    </main>
  );
}
