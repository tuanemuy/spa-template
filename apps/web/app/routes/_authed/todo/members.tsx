import { createFileRoute } from "@tanstack/react-router";
import { MembersPanel } from "@/components/workspace/MembersPanel";

export const Route = createFileRoute("/_authed/todo/members")({
  component: MembersPanel,
});
