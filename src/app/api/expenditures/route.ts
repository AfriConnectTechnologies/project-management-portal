import { NextRequest, NextResponse } from "next/server";
import { db, expenditures, projects } from "@/db";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { getSession } from "@/lib/auth";
import { canAccessProject, ensureEditAccess, ensureProjectManageAccess, getAccessibleProjectIds } from "@/lib/rbac";
import { isUuid, parseAmount, parseDateInput, parseText, pgErrorCode, PG_NUMERIC_OUT_OF_RANGE } from "@/lib/validation";
import { getOverBudgetWarning, resolveProjectRefs } from "./project-refs";
import { logAuditEvent } from "@/lib/audit";
import { ensureNotDonor } from "@/lib/donor-access";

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
    const budgetAllocationId = searchParams.get("budgetAllocationId");
    if ((projectId && !isUuid(projectId)) || (budgetAllocationId && !isUuid(budgetAllocationId))) {
      return NextResponse.json({ error: "Invalid id filter" }, { status: 400 });
    }

    const accessibleProjectIds = await getAccessibleProjectIds(session.user);

    if (projectId) {
      const hasAccess = await canAccessProject(session.user, projectId);
      if (!hasAccess) {
        return NextResponse.json({ error: "Project not found" }, { status: 404 });
      }
    }

    if (accessibleProjectIds?.length === 0) {
      return NextResponse.json({ expenditures: [] });
    }

    const filters = [
      projectId ? eq(expenditures.projectId, projectId) : undefined,
      !projectId && accessibleProjectIds ? inArray(expenditures.projectId, accessibleProjectIds) : undefined,
      budgetAllocationId ? eq(expenditures.budgetAllocationId, budgetAllocationId) : undefined,
    ].filter(Boolean);

    const allExpenditures = await db.query.expenditures.findMany({
      where: filters.length > 0 ? and(...filters) : undefined,
      with: {
        project: {
          columns: { id: true, name: true },
        },
        donor: {
          columns: { id: true, name: true },
        },
        budgetAllocation: {
          columns: { id: true, activityName: true, plannedAmount: true },
        },
        task: {
          columns: { id: true, title: true, status: true },
        },
        creator: {
          columns: { id: true, firstName: true, lastName: true },
        },
        supplierInvoices: {
          columns: { id: true, procurementRequestId: true },
        },
      },
      orderBy: [desc(expenditures.expenditureDate)],
    });

    return NextResponse.json({ expenditures: allExpenditures });
  } catch (error) {
    console.error("Error fetching expenditures:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    const roleError = ensureEditAccess(session?.user);
    if (roleError) return roleError;
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }
    const { projectId, amount: rawAmount, expenditureDate: rawDate } = body;

    if (!projectId || rawAmount === undefined || !rawDate) {
      return NextResponse.json(
        { error: "projectId, amount, and expenditureDate are required" },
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

    const expenditureDate = parseDateInput(rawDate);
    if (!expenditureDate) {
      return NextResponse.json({ error: "expenditureDate is not a valid date" }, { status: 400 });
    }

    const activityName = parseText(body.activityName, 255);
    if (activityName === undefined) {
      return NextResponse.json({ error: "activityName must be text of up to 255 characters" }, { status: 400 });
    }
    const description = parseText(body.description, 10000);
    if (description === undefined) {
      return NextResponse.json({ error: "description must be text" }, { status: 400 });
    }

    const accessError = await ensureProjectManageAccess(session.user, projectId);
    if (accessError) return accessError;

    const refsResult = await resolveProjectRefs(projectId, {
      budgetAllocationId: body.budgetAllocationId,
      taskId: body.taskId,
      donorId: body.donorId,
    });
    if (!refsResult.ok) {
      return NextResponse.json({ error: refsResult.error }, { status: refsResult.status });
    }
    const { budgetAllocationId, taskId, donorId } = refsResult.refs;

    let newExpenditure: typeof expenditures.$inferSelect;
    try {
      newExpenditure = await db.transaction(async (tx) => {
        const [created] = await tx
          .insert(expenditures)
          .values({
            projectId,
            budgetAllocationId,
            taskId,
            donorId,
            activityName,
            amount,
            expenditureDate,
            description,
            createdBy: session.userId,
          })
          .returning();

        await tx
          .update(projects)
          .set({
            spentBudget: sql`COALESCE(${projects.spentBudget}, 0) + ${amount}`,
            updatedAt: new Date(),
          })
          .where(eq(projects.id, projectId));

        return created;
      });
    } catch (error) {
      if (pgErrorCode(error) === PG_NUMERIC_OUT_OF_RANGE) {
        return NextResponse.json(
          { error: "This project's total spend would exceed the largest amount the system can store." },
          { status: 400 }
        );
      }
      throw error;
    }

    await logAuditEvent({
      actorUserId: session.userId,
      action: "create",
      entityType: "expenditure",
      entityId: newExpenditure.id,
      changes: { after: newExpenditure },
      request,
    });

    const expenditureWithRelations = await db.query.expenditures.findFirst({
      where: eq(expenditures.id, newExpenditure.id),
      with: {
        project: {
          columns: { id: true, name: true },
        },
        donor: {
          columns: { id: true, name: true },
        },
        budgetAllocation: {
          columns: { id: true, activityName: true, plannedAmount: true },
        },
        task: {
          columns: { id: true, title: true, status: true },
        },
      },
    });

    const warning = await getOverBudgetWarning(projectId, budgetAllocationId);

    return NextResponse.json({ expenditure: expenditureWithRelations, warning }, { status: 201 });
  } catch (error) {
    console.error("Error creating expenditure:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
