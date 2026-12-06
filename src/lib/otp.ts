import "server-only";
import { randomInt } from "crypto";
import { and, eq, isNull, lt, sql } from "drizzle-orm";
import bcrypt from "bcryptjs";
import { db } from "@/db";
import { emailOutbox, otpCodes, users } from "@/db/schema";
import { processPendingEmailOutbox } from "@/lib/email-outbox";

const OTP_EXPIRY_MS = 10 * 60 * 1000;
const OTP_RESEND_COOLDOWN_MS = 60 * 1000;
const OTP_HASH_ROUNDS = 10;
const BCRYPT_HASH_PATTERN = /^\$2[aby]\$/;
const MAX_OTP_ATTEMPTS = 5;

function toEpochMs(value: Date | string | number | null | undefined): number | null {
  if (value instanceof Date) {
    return value.getTime();
  }

  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }

  if (typeof value === "string") {
    const parsedMs = Date.parse(value);
    return Number.isNaN(parsedMs) ? null : parsedMs;
  }

  return null;
}

export class OtpError extends Error {
  constructor(
    message: string,
    public readonly code: "invalid_code" | "expired_code" | "cooldown" | "too_many_attempts"
  ) {
    super(message);
  }
}

export function generateOtp(): string {
  return randomInt(1_000_000).toString().padStart(6, "0");
}

export async function getOtpResendCooldownRemaining(userId: string): Promise<number> {
  const latestOtp = await db.query.otpCodes.findFirst({
    where: eq(otpCodes.userId, userId),
    orderBy: (codes, { desc }) => [desc(codes.createdAt)],
  });

  if (!latestOtp) {
    return 0;
  }

  const latestCreatedAtMs = toEpochMs(latestOtp.createdAt);
  if (latestCreatedAtMs === null) {
    return 0;
  }

  const remainingMs = latestCreatedAtMs + OTP_RESEND_COOLDOWN_MS - Date.now();
  if (remainingMs <= 0) {
    return 0;
  }

  return Math.ceil(remainingMs / 1000);
}

export async function createOtpForUser(
  userId: string,
  email: string,
  firstName: string,
  enforceCooldown = false
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT id FROM ${users} WHERE id = ${userId} FOR UPDATE`
    );

    const latestOtpRows = await tx.execute<{ createdAt: Date }>(
      sql`
        SELECT created_at AS "createdAt"
        FROM ${otpCodes}
        WHERE user_id = ${userId}
        ORDER BY created_at DESC
        LIMIT 1
        FOR UPDATE
      `
    );

    const latestOtp = latestOtpRows.rows[0];

    if (enforceCooldown && latestOtp) {
      const latestCreatedAtMs = toEpochMs(latestOtp.createdAt);
      if (latestCreatedAtMs === null) {
        throw new Error("Invalid OTP creation timestamp");
      }

      const remainingMs = latestCreatedAtMs + OTP_RESEND_COOLDOWN_MS - Date.now();
      if (remainingMs > 0) {
        const remainingSeconds = Math.ceil(remainingMs / 1000);
        throw new OtpError(`Please wait ${remainingSeconds} seconds before requesting a new code`, "cooldown");
      }
    }

    const code = generateOtp();
    const otpHash = await bcrypt.hash(code, OTP_HASH_ROUNDS);
    const expiresAt = new Date(Date.now() + OTP_EXPIRY_MS);

    await tx
      .update(otpCodes)
      .set({ used: true })
      .where(and(eq(otpCodes.userId, userId), eq(otpCodes.used, false)));

    await tx.insert(otpCodes).values({
      userId,
      otpHash,
      expiresAt,
    });

    await tx.insert(emailOutbox).values({
      kind: "otp_verification",
      recipientEmail: email,
      payload: {
        code,
        firstName,
      },
      status: "pending",
    });
  });

  try {
    await processPendingEmailOutbox(10);
  } catch (error) {
    console.error("Failed to process OTP email outbox", error);
  }
}

export async function verifyOtp(userId: string, code: unknown): Promise<void> {
  const normalizedCode = typeof code === "string" ? code.trim() : "";

  if (!/^\d{6}$/.test(normalizedCode)) {
    throw new OtpError("Invalid verification code", "invalid_code");
  }

  const otp = await db.query.otpCodes.findFirst({
    where: and(eq(otpCodes.userId, userId), eq(otpCodes.used, false)),
    orderBy: (codes, { desc }) => [desc(codes.createdAt)],
  });

  if (!otp) {
    throw new OtpError("This code is no longer valid. Request a new verification code.", "invalid_code");
  }

  if (!BCRYPT_HASH_PATTERN.test(otp.otpHash)) {
    await db.update(otpCodes).set({ used: true }).where(eq(otpCodes.id, otp.id));
    throw new OtpError("Invalid verification code", "invalid_code");
  }

  if (otp.expiresAt.getTime() < Date.now()) {
    throw new OtpError("Verification code has expired", "expired_code");
  }

  // Claim the attempt before comparing, so parallel guesses can't exceed the limit.
  const [claimed] = await db
    .update(otpCodes)
    .set({ attempts: sql`${otpCodes.attempts} + 1` })
    .where(and(eq(otpCodes.id, otp.id), eq(otpCodes.used, false), lt(otpCodes.attempts, MAX_OTP_ATTEMPTS)))
    .returning({ attempts: otpCodes.attempts });

  if (!claimed) {
    await db.update(otpCodes).set({ used: true }).where(eq(otpCodes.id, otp.id));
    throw new OtpError("Too many attempts. Request a new verification code.", "too_many_attempts");
  }

  const isValid = await bcrypt.compare(normalizedCode, otp.otpHash);
  if (!isValid) {
    if (claimed.attempts >= MAX_OTP_ATTEMPTS) {
      await db.update(otpCodes).set({ used: true }).where(eq(otpCodes.id, otp.id));
      throw new OtpError("Too many attempts. Request a new verification code.", "too_many_attempts");
    }
    throw new OtpError("Invalid verification code", "invalid_code");
  }

  await db.transaction(async (tx) => {
    const consumedRows = await tx
      .update(otpCodes)
      .set({ used: true })
      .where(and(eq(otpCodes.id, otp.id), eq(otpCodes.used, false)))
      .returning({ id: otpCodes.id });

    if (consumedRows.length === 0) {
      throw new OtpError("Invalid verification code", "invalid_code");
    }

    await tx
      .update(users)
      .set({
        firstLoginAt: new Date(),
        updatedAt: new Date(),
      })
      .where(and(eq(users.id, userId), isNull(users.firstLoginAt)));
  });
}
