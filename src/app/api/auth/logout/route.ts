import { NextResponse } from "next/server";
import { clearSessionCookie, getSession, revokeSessions } from "@/lib/auth";

export async function POST() {
  const session = await getSession().catch(() => null);
  if (session) {
    await revokeSessions(session.userId);
  }
  await clearSessionCookie();
  return NextResponse.json({ success: true });
}
