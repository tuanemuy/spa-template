/**
 * Answers "may this user act on this workspace?" for the sync server's
 * request boundary. Read on every request rather than trusted from the
 * session, so a member removed from a workspace loses access at once.
 */
export interface MembershipReader {
  isMember(userId: string, workspaceId: string): Promise<boolean>;
}
