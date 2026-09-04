/**
 * Who a sync request is from, and which workspace it acts on. Resolved
 * at the sync server's request boundary (session → user, `X-Sync-Workspace`
 * → membership check) and handed to `applyPushedEvent`, which scopes
 * every read and write to `workspaceId`. Both ids are opaque strings
 * minted by the auth system; the wire schema bounds their shape.
 */
export type Actor = Readonly<{
  userId: string;
  workspaceId: string;
}>;
