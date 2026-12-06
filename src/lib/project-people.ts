import "server-only";

import { and, eq } from "drizzle-orm";
import { db, users } from "@/db";
import { resolveUserRole, type ProfileRole } from "@/lib/auth";
import { isUuid } from "@/lib/validation";

const MANAGER_ROLES: ReadonlySet<ProfileRole> = new Set(["admin", "project_manager"]);
const ASSIGNEE_ROLES: ReadonlySet<ProfileRole> = new Set(["admin", "project_manager", "team_member"]);

async function getActiveUserRole(userId: unknown): Promise<ProfileRole | null> {
  if (typeof userId !== "string" || !isUuid(userId)) return null;
  const user = await db.query.users.findFirst({
    where: and(eq(users.id, userId), eq(users.isActive, true)),
    columns: { id: true, role: true },
  });
  if (!user) return null;
  return resolveUserRole(user.id, user.role);
}

export async function isEligibleProjectManager(userId: unknown): Promise<boolean> {
  const role = await getActiveUserRole(userId);
  return role !== null && MANAGER_ROLES.has(role);
}

export async function isEligibleAssignee(userId: unknown): Promise<boolean> {
  const role = await getActiveUserRole(userId);
  return role !== null && ASSIGNEE_ROLES.has(role);
}
