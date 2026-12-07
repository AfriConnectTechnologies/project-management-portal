import { NextRequest, NextResponse } from "next/server";
import { db, disbursementLogs, type DisbursementDirection } from "@/db";
import { and, desc, eq, inArray } from "drizzle-orm";
import { getSession } from "@/lib/auth";
import { canAccessDonor, canAccessProject, ensureEditAccess, ensureProjectManageAccess, getAccessibleProjectIds } from "@/lib/rbac";
import { isUuid, parseAmount, parseDateInput, parseText } from "@/lib/validation";
import { resolveProjectRefs } from "../expenditures/project-refs";
import { logAuditEvent } from "@/lib/audit";
import { ensureNotDonor } from "@/lib/donor-access";

function parseDisbursementDirection(value: unknown): DisbursementDirection | null {
  return value === "outward" || value === "inward" ? value : null;
}

export async function GET(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const donorError = ensureNotDonor(session.user);
    if (donorError) return donorError;

    const { searchParams } = new URL(request.url);
    const projectId = searchParams.get("projectId");
    const donorId = searchParams.get("donorId");
    const requestedDirection = searchParams.get("direction");
    const direction = requestedDirection ? parseDisbursementDirection(requestedDirection) : null;
    const accessibleProjectIds = await getAccessibleProjectIds(session.user);

    if (requestedDirection && !direction) {
      return NextResponse.json({ error: "direction must be either inward or outward" }, { status: 400 });
    }

    if ((projectId && !isUuid(projectId)) || (donorId && !isUuid(donorId))) {
      return NextResponse.json({ error: "Invalid id filter" }, { status: 400 });
    }

    if (projectId) {
      const hasAccess = await canAccessProject(session.user, projectId);
      if (!hasAccess) {
        return NextResponse.json({ error: "Project not found" }, { status: 404 });
      }
    }

    if (typeof donorId === "string" && donorId) {
      const hasDonorAccess = await canAccessDonor(session.user, donorId);
      if (!hasDonorAccess) {
        return NextResponse.json({ error: "Donor not found" }, { status: 404 });
      }
    }

    if (accessibleProjectIds?.length === 0) {
      return NextResponse.json({ disbursements: [] });
    }

    const filters = [
      projectId ? eq(disbursementLogs.projectId, projectId) : undefined,
      !projectId && accessibleProjectIds ? inArray(disbursementLogs.projectId, accessibleProjectIds) : undefined,
      donorId ? eq(disbursementLogs.donorId, donorId) : undefined,
      direction ? eq(disbursementLogs.direction, direction) : undefined,
    ].filter(Boolean);

    const logs = await db.query.disbursementLogs.findMany({
      where: filters.length > 0 ? and(...filters) : undefined,
      with: {
        project: {
          columns: { id: true, name: true },
        },
        donor: {
          columns: { id: true, name: true, type: true },
        },
        budgetAllocation: {
          columns: { id: true, activityName: true, plannedAmount: true },
        },
        expenditure: {
          columns: { id: true, amount: true, expenditureDate: true },
        },
        creator: {
          columns: { id: true, firstName: true, lastName: true },
        },
      },
      orderBy: [desc(disbursementLogs.disbursedAt), desc(disbursementLogs.createdAt)],
    });

    return NextResponse.json({ disbursements: logs });
  } catch (error) {
    console.error("Error fetching disbursement logs:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    const accessError = ensureEditAccess(session?.user);
    if (accessError) return accessError;
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }
    const { projectId, direction: rawDirection, amount: rawAmount, disbursedAt: rawDate } = body;

    const direction = rawDirection == null ? "outward" : parseDisbursementDirection(rawDirection);
    if (!direction) {
      return NextResponse.json({ error: "direction must be either inward or outward" }, { status: 400 });
    }

    const activityName = parseText(body.activityName, 255);
    if (!projectId || !activityName || rawAmount === undefined || !rawDate) {
      return NextResponse.json(
        { error: "projectId, activityName (up to 255 characters), amount, and disbursedAt are required" },
        { status: 400 }
      );
    }
    if (typeof projectId !== "string" || !isUuid(projectId)) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }

    const amount = parseAmount(rawAmount);
    if (amount === null) {
      return NextResponse.json(
        { error: "amount must be a positive number of at most 2,000,000,000" },
        { status: 400 }
      );
    }

    const disbursedAt = parseDateInput(rawDate);
    if (!disbursedAt) {
      return NextResponse.json({ error: "disbursedAt is not a valid date" }, { status: 400 });
    }

    const reference = parseText(body.reference, 255);
    const notes = parseText(body.notes, 10000);
    if (reference === undefined || notes === undefined) {
      return NextResponse.json({ error: "reference and notes must be text (reference up to 255 characters)" }, { status: 400 });
    }

    const manageError = await ensureProjectManageAccess(session.user, projectId);
    if (manageError) return manageError;

    const refsResult = await resolveProjectRefs(projectId, {
      budgetAllocationId: body.budgetAllocationId,
      expenditureId: body.expenditureId,
      donorId: body.donorId,
    });
    if (!refsResult.ok) {
      return NextResponse.json({ error: refsResult.error }, { status: refsResult.status });
    }
    const { budgetAllocationId, expenditureId, donorId } = refsResult.refs;

    const [newDisbursement] = await db
      .insert(disbursementLogs)
      .values({
        projectId,
        donorId,
        budgetAllocationId,
        expenditureId,
        direction,
        activityName,
        amount,
        disbursedAt,
        reference,
        notes,
        createdBy: session.userId,
      })
      .returning();

    await logAuditEvent({
      actorUserId: session.userId,
      action: "create",
      entityType: "disbursement_log",
      entityId: newDisbursement.id,
      changes: { after: newDisbursement },
      request,
    });

    const disbursementWithRelations = await db.query.disbursementLogs.findFirst({
      where: eq(disbursementLogs.id, newDisbursement.id),
      with: {
        project: {
          columns: { id: true, name: true },
        },
        donor: {
          columns: { id: true, name: true, type: true },
        },
        budgetAllocation: {
          columns: { id: true, activityName: true, plannedAmount: true },
        },
        expenditure: {
          columns: { id: true, amount: true, expenditureDate: true },
        },
      },
    });

    return NextResponse.json({ disbursement: disbursementWithRelations }, { status: 201 });
  } catch (error) {
    console.error("Error creating disbursement log:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
