import { NextRequest, NextResponse } from "next/server";
import {
  createSession,
  loginUser,
  normalizeEmail,
  resolveUserRole,
  setOtpPendingCookie,
  setSessionCookie,
} from "@/lib/auth";
import { clearLoginFailures, loginLockedForSeconds, recordLoginFailure } from "@/lib/auth/throttle";
import { createOtpForUser } from "@/lib/otp";

const CLIENT_ERRORS = new Set(["Invalid credentials", "Account is deactivated"]);
const MAX_FAILURES_PER_EMAIL = 10;
const MAX_FAILURES_PER_IP = 50;

// Caddy sets X-Forwarded-For; the left-most entry is the client.
function clientIp(request: NextRequest): string {
  return request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || request.headers.get("x-real-ip") || "unknown";
}

export async function POST(request: NextRequest) {
  let throttleKey: string | null = null;
  const ipKey = `ip:${clientIp(request)}`;

  try {
    const body = await request.json().catch(() => null);
    const email = body?.email;
    const password = body?.password;

    if (typeof email !== "string" || typeof password !== "string" || !email.trim() || !password) {
      return NextResponse.json(
        { error: "Email and password are required" },
        { status: 400 }
      );
    }

    throttleKey = `email:${normalizeEmail(email)}`;
    const lockedFor = Math.max(
      loginLockedForSeconds(throttleKey, MAX_FAILURES_PER_EMAIL),
      loginLockedForSeconds(ipKey, MAX_FAILURES_PER_IP)
    );
    if (lockedFor > 0) {
      return NextResponse.json(
        { error: `Too many failed sign-in attempts. Try again in ${Math.ceil(lockedFor / 60)} minutes.` },
        { status: 429, headers: { "Retry-After": String(lockedFor) } }
      );
    }

    const user = await loginUser(email, password);
    clearLoginFailures(throttleKey);

    if (!user.firstLoginAt) {
      await createOtpForUser(user.id, user.email, user.firstName);
      await setOtpPendingCookie(user.id);
      return NextResponse.json({
        requiresOtp: true,
        userId: user.id,
      });
    }

    const role = await resolveUserRole(user.id, user.role);
    const token = await createSession(user);
    await setSessionCookie(token);

    return NextResponse.json({
      user: {
        id: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        role,
        department: user.department,
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message === "Invalid credentials" && throttleKey) {
      recordLoginFailure(throttleKey);
      recordLoginFailure(ipKey);
    }
    if (CLIENT_ERRORS.has(message)) {
      return NextResponse.json({ error: message }, { status: 401 });
    }
    console.error("Login failed:", error);
    return NextResponse.json({ error: "Login failed" }, { status: 500 });
  }
}
