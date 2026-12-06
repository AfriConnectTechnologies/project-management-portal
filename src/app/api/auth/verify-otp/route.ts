import { NextRequest, NextResponse } from "next/server";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { users } from "@/db/schema";
import {
  clearOtpPendingCookie,
  createSession,
  getOtpPendingUserId,
  resolveUserRole,
  setSessionCookie,
} from "@/lib/auth";
import { OtpError, verifyOtp } from "@/lib/otp";

export async function POST(request: NextRequest) {
  try {
    const body = await request.json().catch(() => null);
    const userId = body?.userId;
    const code = body?.code;

    if (typeof userId !== "string" || !userId || code === undefined || code === null || code === "") {
      return NextResponse.json(
        { error: "User ID and verification code are required" },
        { status: 400 }
      );
    }

    const pendingUserId = await getOtpPendingUserId();
    if (!pendingUserId || pendingUserId !== userId) {
      return NextResponse.json(
        { error: "Verification session expired. Sign in again." },
        { status: 401 }
      );
    }

    const user = await db.query.users.findFirst({
      where: and(eq(users.id, userId), isNull(users.firstLoginAt), eq(users.isActive, true)),
    });

    if (!user) {
      return NextResponse.json({ error: "Verification session not found" }, { status: 404 });
    }

    await verifyOtp(userId, code);

    const role = await resolveUserRole(user.id, user.role);
    const token = await createSession(user);
    await setSessionCookie(token);
    await clearOtpPendingCookie();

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
    if (error instanceof OtpError) {
      const status = error.code === "too_many_attempts" ? 429 : 401;
      return NextResponse.json({ error: error.message, code: error.code }, { status });
    }

    console.error("OTP verification failed:", error);
    return NextResponse.json({ error: "OTP verification failed" }, { status: 500 });
  }
}
