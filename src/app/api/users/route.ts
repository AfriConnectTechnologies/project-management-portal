import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { users } from "@/db/schema";
import { createUser, getSession, normalizeEmail, resolveUserRole, type ProfileRole } from "@/lib/auth";
import { parseText } from "@/lib/validation";

const VALID_ROLES: ProfileRole[] = ["admin", "project_manager", "team_member", "donor"];
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_PASSWORD_LENGTH = 8;

export async function GET(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const isAdmin = session.user.role === "admin";
    if (!isAdmin && session.user.role !== "project_manager") {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const roleFilter = (request.nextUrl.searchParams.get("role") ?? "")
      .split(",")
      .map((role) => role.trim())
      .filter((role): role is ProfileRole => VALID_ROLES.includes(role as ProfileRole));

    const allUsers = await db.query.users.findMany({
      where: isAdmin ? undefined : eq(users.isActive, true),
      columns: {
        id: true,
        firstName: true,
        lastName: true,
        email: true,
        role: true,
        department: true,
        isActive: true,
        createdAt: true,
      },
      orderBy: (user, { asc }) => [asc(user.firstName), asc(user.lastName)],
    });

    const usersWithProfileRoles = await Promise.all(
      allUsers.map(async (user) => ({
        ...user,
        role: await resolveUserRole(user.id, user.role),
      }))
    );

    const filtered = roleFilter.length > 0
      ? usersWithProfileRoles.filter((user) => roleFilter.includes(user.role))
      : usersWithProfileRoles;

    return NextResponse.json({ users: filtered });
  } catch (error) {
    console.error("Error fetching users:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    if (session.user.role !== "admin") {
      return NextResponse.json({ error: "Forbidden: admin access required" }, { status: 403 });
    }

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Invalid request payload" }, { status: 400 });
    }

    const email = typeof body.email === "string" ? normalizeEmail(body.email) : "";
    const password = body.password;
    const firstName = parseText(body.firstName, 100);
    const lastName = parseText(body.lastName, 100);
    const department = parseText(body.department, 100);
    const role = body.role;

    if (!email || typeof password !== "string" || !password || !firstName || !lastName || !role) {
      return NextResponse.json(
        { error: "Missing required fields: email, password, firstName, lastName, role" },
        { status: 400 }
      );
    }

    if (!EMAIL_PATTERN.test(email) || email.length > 255) {
      return NextResponse.json({ error: "Enter a valid email address" }, { status: 400 });
    }

    if (department === undefined) {
      return NextResponse.json({ error: "Department must be at most 100 characters" }, { status: 400 });
    }

    if (!VALID_ROLES.includes(role)) {
      return NextResponse.json(
        { error: `Invalid role. Must be one of: ${VALID_ROLES.join(", ")}` },
        { status: 400 }
      );
    }

    if (password.length < MIN_PASSWORD_LENGTH) {
      return NextResponse.json(
        { error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters` },
        { status: 400 }
      );
    }

    const newUser = await createUser(email, password, firstName, lastName, role, department ?? undefined, {
      mustChangePassword: true,
    });

    return NextResponse.json({
      user: {
        id: newUser.id,
        email: newUser.email,
        firstName: newUser.firstName,
        lastName: newUser.lastName,
        role,
        department: newUser.department,
      },
    }, { status: 201 });
  } catch (error) {
    if (error instanceof Error && error.message.includes("already exists")) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    console.error("Error creating user:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
