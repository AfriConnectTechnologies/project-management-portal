import { NextResponse } from "next/server";
import type { SessionUser } from "@/lib/auth";

// Donor-role accounts may see their projects, tasks and reports, but not internal
// procurement, proposal or finance-ledger data even on projects they belong to.
export function ensureNotDonor(user: SessionUser): NextResponse | null {
  if (user.role === "donor") {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  return null;
}
