import type { MembershipReader } from "@repo/core/application/ports/membershipReader";
import { and, eq } from "drizzle-orm";
import type { Database } from "../client";
import { member } from "../schema";
import { mapDbError } from "./helpers";

/** `MembershipReader` over Better Auth's `member` table. */
export class LibsqlMembershipReader implements MembershipReader {
  constructor(private readonly db: Database) {}

  isMember(userId: string, workspaceId: string): Promise<boolean> {
    return mapDbError("Failed to read membership", async () => {
      const rows = await this.db
        .select({ id: member.id })
        .from(member)
        .where(
          and(
            eq(member.userId, userId),
            eq(member.organizationId, workspaceId),
          ),
        )
        .limit(1);
      return rows.length > 0;
    });
  }
}
