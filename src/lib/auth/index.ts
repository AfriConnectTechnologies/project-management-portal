import "server-only";
import { cookies } from "next/headers";
import { SignJWT, jwtVerify } from "jose";
import { db } from "@/db";
import { profiles, users } from "@/db/schema";
import { eq, sql } from "drizzle-orm";
import bcrypt from "bcryptjs";

const SESSION_SECRET = process.env.SESSION_SECRET!;
const COOKIE_NAME = "session";
const OTP_PENDING_COOKIE_NAME = "otp_pending";
const OTP_PENDING_TTL_SECONDS = 30 * 60;

if (!SESSION_SECRET) {
  throw new Error("SESSION_SECRET environment variable is required");
}

export function getSecretKey() {
  return new TextEncoder().encode(SESSION_SECRET);
}

export type ProfileRole = typeof profiles.$inferSelect.role;

function mapLegacyRoleToProfileRole(role: typeof users.$inferSelect.role): ProfileRole {
  if (role === "admin") return "admin";
  if (role === "manager") return "project_manager";
  return "team_member";
}

export function mapProfileRoleToLegacyRole(role: ProfileRole): typeof users.$inferSelect.role {
  if (role === "admin") return "admin";
  if (role === "project_manager") return "manager";
  return "user";
}

export async function resolveUserRole(
  userId: string,
  fallbackRole?: typeof users.$inferSelect.role
): Promise<ProfileRole> {
  const profile = await db.query.profiles.findFirst({
    where: eq(profiles.userId, userId),
  });

  if (profile?.role) {
    return profile.role;
  }

  return mapLegacyRoleToProfileRole(fallbackRole ?? "user");
}

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, 12);
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function findUserByEmail(email: string) {
  return db.query.users.findFirst({
    where: sql`lower(${users.email}) = ${normalizeEmail(email)}`,
  });
}

type SessionClaims = { userId: string; sv?: number; pwc?: boolean; purpose?: string };

// sv ties the token to users.session_version so logout and password changes revoke it;
// pwc lets the proxy block API use until a forced password change is done.
export async function createSession(user: {
  id: string;
  sessionVersion: number;
  mustChangePassword?: boolean;
  passwordChangedAt?: Date | null;
}): Promise<string> {
  const mustChangePassword = Boolean(user.mustChangePassword || !user.passwordChangedAt);
  const token = await new SignJWT({ userId: user.id, sv: user.sessionVersion, pwc: mustChangePassword })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("7d")
    .sign(getSecretKey());

  return token;
}

export async function verifySessionToken(token: string): Promise<SessionClaims | null> {
  try {
    const { payload } = await jwtVerify(token, getSecretKey());
    const claims = payload as SessionClaims;
    if (typeof claims.userId !== "string" || claims.purpose) {
      return null;
    }
    return claims;
  } catch {
    return null;
  }
}

export async function revokeSessions(userId: string): Promise<number | null> {
  const [updated] = await db
    .update(users)
    .set({ sessionVersion: sql`${users.sessionVersion} + 1` })
    .where(eq(users.id, userId))
    .returning({ sessionVersion: users.sessionVersion });
  return updated?.sessionVersion ?? null;
}

export async function setOtpPendingCookie(userId: string): Promise<void> {
  const token = await new SignJWT({ userId, purpose: "otp" })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime(`${OTP_PENDING_TTL_SECONDS}s`)
    .sign(getSecretKey());
  const cookieStore = await cookies();
  cookieStore.set(OTP_PENDING_COOKIE_NAME, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    maxAge: OTP_PENDING_TTL_SECONDS,
    path: "/",
  });
}

// Only the browser that passed the password check may request or submit a one-time code.
export async function getOtpPendingUserId(): Promise<string | null> {
  const cookieStore = await cookies();
  const token = cookieStore.get(OTP_PENDING_COOKIE_NAME)?.value;
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, getSecretKey());
    return payload.purpose === "otp" && typeof payload.userId === "string" ? payload.userId : null;
  } catch {
    return null;
  }
}

export async function clearOtpPendingCookie(): Promise<void> {
  const cookieStore = await cookies();
  cookieStore.delete(OTP_PENDING_COOKIE_NAME);
}

export type SessionUser = Omit<typeof users.$inferSelect, "role"> & {
  role: ProfileRole;
};

export async function getSession(): Promise<{ userId: string; user: SessionUser } | null> {
  const cookieStore = await cookies();
  const token = cookieStore.get(COOKIE_NAME)?.value;

  if (!token) {
    return null;
  }

  const session = await verifySessionToken(token);
  if (!session) {
    return null;
  }

  const user = await db.query.users.findFirst({
    where: eq(users.id, session.userId),
  });

  if (!user || !user.isActive || (session.sv ?? 0) !== user.sessionVersion) {
    return null;
  }

  const role = await resolveUserRole(user.id, user.role);
  const shouldForcePasswordChange = user.mustChangePassword || !user.passwordChangedAt;

  return { userId: session.userId, user: { ...user, role, mustChangePassword: shouldForcePasswordChange } };
}

export async function setSessionCookie(token: string): Promise<void> {
  const cookieStore = await cookies();
  cookieStore.set(COOKIE_NAME, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: 60 * 60 * 24 * 7,
    path: "/",
  });
}

export async function clearSessionCookie(): Promise<void> {
  const cookieStore = await cookies();
  cookieStore.delete(COOKIE_NAME);
}

export async function createUser(
  email: string,
  password: string,
  firstName: string,
  lastName: string,
  role: ProfileRole = "team_member",
  department?: string,
  options?: { mustChangePassword?: boolean }
) {
  email = normalizeEmail(email);
  const existingUser = await findUserByEmail(email);

  if (existingUser) {
    throw new Error("User with this email already exists");
  }

  const passwordHash = await hashPassword(password);

  const [newUser] = await db
    .insert(users)
    .values({
      email,
      passwordHash,
      firstName,
      lastName,
      role: mapProfileRoleToLegacyRole(role),
      department,
      mustChangePassword: options?.mustChangePassword ?? false,
      passwordChangedAt: options?.mustChangePassword ? null : new Date(),
    })
    .returning();

  await db.insert(profiles).values({
    userId: newUser.id,
    role,
  });

  return newUser;
}

export async function loginUser(email: string, password: string) {
  const user = await findUserByEmail(email);

  if (!user) {
    throw new Error("Invalid credentials");
  }

  const isValid = await verifyPassword(password, user.passwordHash);

  if (!isValid) {
    throw new Error("Invalid credentials");
  }

  if (!user.isActive) {
    throw new Error("Account is deactivated");
  }

  return user;
}

export async function changeUserPassword(
  userId: string,
  currentPassword: string,
  newPassword: string
) {
  const user = await db.query.users.findFirst({
    where: eq(users.id, userId),
  });

  if (!user) {
    throw new Error("User not found");
  }

  const isCurrentValid = await verifyPassword(currentPassword, user.passwordHash);
  if (!isCurrentValid) {
    throw new Error("Current password is incorrect");
  }

  if (newPassword.length < 8) {
    throw new Error("Password must be at least 8 characters");
  }

  if (await verifyPassword(newPassword, user.passwordHash)) {
    throw new Error("New password must be different from the current password");
  }

  const passwordHash = await hashPassword(newPassword);
  const [updated] = await db
    .update(users)
    .set({
      passwordHash,
      mustChangePassword: false,
      passwordChangedAt: new Date(),
      sessionVersion: sql`${users.sessionVersion} + 1`,
      updatedAt: new Date(),
    })
    .where(eq(users.id, userId))
    .returning();

  return updated;
}
