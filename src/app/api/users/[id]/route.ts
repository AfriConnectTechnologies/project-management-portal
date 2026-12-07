import { NextRequest, NextResponse } from "next/server";
import { and, count, eq, isNull, ne, or, sql } from "drizzle-orm";
import { db, profiles, users } from "@/db";
import {
  getSession,
  mapProfileRoleToLegacyRole,
  resolveUserRole,
  revokeSessions,
  type ProfileRole,
} from "@/lib/auth";
import { logAuditEvent } from "@/lib/audit";
import { isUuid } from "@/lib/validation";

const VALID_ROLES: ReadonlySet<string> = new Set<ProfileRole>(["admin", "project_manager", "team_member", "donor"]);

class UserUpdateError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (session.user.role !== "admin") {
      return NextResponse.json({ error: "Forbidden: admin access required" }, { status: 403 });
    }

    const { id } = await params;
    if (!isUuid(id)) {
      return NextResponse.json({ error: "User not found" }, { status: 404 });
    }

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }

    const { isActive, role } = body as { isActive?: unknown; role?: unknown };
    if (isActive !== undefined && typeof isActive !== "boolean") {
      return NextResponse.json({ error: "isActive must be true or false" }, { status: 400 });
    }
    if (role !== undefined && (typeof role !== "string" || !VALID_ROLES.has(role))) {
      return NextResponse.json(
        { error: `Invalid role. Must be one of: ${Array.from(VALID_ROLES).join(", ")}` },
        { status: 400 }
      );
    }
    if (isActive === undefined && role === undefined) {
      return NextResponse.json({ error: "Nothing to update: send isActive and/or role" }, { status: 400 });
    }

    if (id === session.userId) {
      return NextResponse.json(
        { error: "You can't deactivate your own account or change your own role" },
        { status: 400 }
      );
    }

    const result = await db.transaction(async (tx) => {
      // Serialises admin-set changes so two admins demoting each other can't both pass the last-admin check.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('users:admin-set'))`);

      const target = await tx.query.users.findFirst({
        where: eq(users.id, id),
        columns: { id: true, role: true, isActive: true },
        with: { profile: { columns: { id: true, role: true } } },
      });
      if (!target) {
        throw new UserUpdateError("User not found", 404);
      }

      const before = {
        role: target.profile?.role ?? (await resolveUserRole(target.id, target.role)),
        isActive: target.isActive,
      };
      const after = {
        role: (role as ProfileRole | undefined) ?? before.role,
        isActive: (isActive as boolean | undefined) ?? before.isActive,
      };

      if (before.role === after.role && before.isActive === after.isActive) {
        return { changed: false, user: { id: target.id, ...after } };
      }

      const losesAdmin = before.role === "admin" && before.isActive && (after.role !== "admin" || !after.isActive);
      if (losesAdmin) {
        const [{ value: otherActiveAdmins }] = await tx
          .select({ value: count() })
          .from(users)
          .leftJoin(profiles, eq(profiles.userId, users.id))
          .where(and(
            eq(users.isActive, true),
            ne(users.id, target.id),
            or(eq(profiles.role, "admin"), and(isNull(profiles.id), eq(users.role, "admin")))
          ));
        if (otherActiveAdmins === 0) {
          throw new UserUpdateError("At least one active admin must remain", 409);
        }
      }

      await tx
        .update(users)
        .set({
          isActive: after.isActive,
          role: mapProfileRoleToLegacyRole(after.role),
          updatedAt: new Date(),
        })
        .where(eq(users.id, target.id));

      if (target.profile) {
        await tx
          .update(profiles)
          .set({ role: after.role, updatedAt: new Date() })
          .where(eq(profiles.id, target.profile.id));
      } else {
        await tx.insert(profiles).values({ userId: target.id, role: after.role });
      }

      await logAuditEvent({
        actorUserId: session.userId,
        action: "update",
        entityType: "user",
        entityId: target.id,
        changes: { before, after },
        request,
        executor: tx,
      });

      return { changed: true, user: { id: target.id, ...after } };
    });

    if (result.changed) {
      await revokeSessions(id);
    }

    return NextResponse.json({ user: result.user });
  } catch (error) {
    if (error instanceof UserUpdateError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error("Error updating user:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
