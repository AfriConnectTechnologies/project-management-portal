import { NextRequest, NextResponse } from "next/server";
import { db, donors } from "@/db";
import { eq } from "drizzle-orm";
import { getSession } from "@/lib/auth";
import { canAccessDonor, canManageDonor, getAccessibleProposalIds, ensureEditAccess } from "@/lib/rbac";
import { logAuditEvent } from "@/lib/audit";
import { isUuid, pgErrorCode, PG_FOREIGN_KEY_VIOLATION } from "@/lib/validation";
import { findDonorWithName, isDonorInUse, parseDonorInput } from "../donor-input";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { id } = await params;
    if (!isUuid(id)) {
      return NextResponse.json({ error: "Donor not found" }, { status: 404 });
    }
    const hasAccess = await canAccessDonor(session.user, id);
    if (!hasAccess) {
      return NextResponse.json({ error: "Donor not found" }, { status: 404 });
    }

    const accessibleProposalIds = await getAccessibleProposalIds(session.user);
    const donor = await db.query.donors.findFirst({
      where: eq(donors.id, id),
      with: {
        proposals: true,
      },
    });

    if (!donor) {
      return NextResponse.json({ error: "Donor not found" }, { status: 404 });
    }

    return NextResponse.json({
      donor: {
        ...donor,
        proposals: accessibleProposalIds === null
          ? donor.proposals
          : donor.proposals.filter((proposal) => accessibleProposalIds.includes(proposal.id)),
      },
    });
  } catch (error) {
    console.error("Error fetching donor:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getSession();
    const accessError = ensureEditAccess(session?.user);
    if (accessError) return accessError;
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { id } = await params;
    if (!isUuid(id) || !(await canAccessDonor(session.user, id))) {
      return NextResponse.json({ error: "Donor not found" }, { status: 404 });
    }
    if (!(await canManageDonor(session.user, id))) {
      return NextResponse.json(
        { error: "Only an admin can change a donor that funds projects you don't manage" },
        { status: 403 }
      );
    }

    const body = await request.json().catch(() => null);
    const parsed = parseDonorInput(body, true);
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }

    const existingDonor = await db.query.donors.findFirst({
      where: eq(donors.id, id),
    });

    if (!existingDonor) {
      return NextResponse.json({ error: "Donor not found" }, { status: 404 });
    }

    if (parsed.data.name && (await findDonorWithName(parsed.data.name, id))) {
      return NextResponse.json({ error: "A donor with this name already exists" }, { status: 409 });
    }

    const [updatedDonor] = await db
      .update(donors)
      .set({
        ...parsed.data,
        updatedAt: new Date(),
      })
      .where(eq(donors.id, id))
      .returning();

    if (!updatedDonor) {
      return NextResponse.json({ error: "Donor not found" }, { status: 404 });
    }

    await logAuditEvent({
      actorUserId: session.userId,
      action: "update",
      entityType: "donor",
      entityId: id,
      changes: { before: existingDonor, after: updatedDonor },
      request,
    });

    return NextResponse.json({ donor: updatedDonor });
  } catch (error) {
    console.error("Error updating donor:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getSession();
    const accessError = ensureEditAccess(session?.user);
    if (accessError) return accessError;
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { id } = await params;
    if (!isUuid(id) || !(await canAccessDonor(session.user, id))) {
      return NextResponse.json({ error: "Donor not found" }, { status: 404 });
    }
    if (!(await canManageDonor(session.user, id))) {
      return NextResponse.json(
        { error: "Only an admin can delete a donor that funds projects you don't manage" },
        { status: 403 }
      );
    }

    const inUseMessage =
      "This donor is linked to projects, expenditures, disbursements or proposals and can't be deleted. Set it to inactive instead.";
    if (await isDonorInUse(id)) {
      return NextResponse.json({ error: inUseMessage }, { status: 409 });
    }

    let deletedDonor: typeof donors.$inferSelect | undefined;
    try {
      [deletedDonor] = await db.delete(donors).where(eq(donors.id, id)).returning();
    } catch (error) {
      if (pgErrorCode(error) === PG_FOREIGN_KEY_VIOLATION) {
        return NextResponse.json({ error: inUseMessage }, { status: 409 });
      }
      throw error;
    }

    if (!deletedDonor) {
      return NextResponse.json({ error: "Donor not found" }, { status: 404 });
    }

    await logAuditEvent({
      actorUserId: session.userId,
      action: "delete",
      entityType: "donor",
      entityId: id,
      changes: { before: deletedDonor },
      request,
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Error deleting donor:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
