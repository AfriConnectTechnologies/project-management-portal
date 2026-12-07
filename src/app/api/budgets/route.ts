import { NextRequest, NextResponse } from "next/server";
import { db, budgetAllocations, projects, tasks } from "@/db";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { getSession } from "@/lib/auth";
import { canAccessProject, ensureProjectManageAccess, getAccessibleProjectIds } from "@/lib/rbac";
import { logAuditEvent } from "@/lib/audit";
import { buildBudgetLineTaskDescription, buildBudgetLineTaskTitle } from "@/lib/budget-line-tasks";
import { isEligibleAssignee } from "@/lib/project-people";
import { isUuid, parseAmount, parseText } from "@/lib/validation";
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
    const accessibleProjectIds = await getAccessibleProjectIds(session.user);

    if (projectId) {
      if (!isUuid(projectId) || !(await canAccessProject(session.user, projectId))) {
        return NextResponse.json({ error: "Project not found" }, { status: 404 });
      }
    }

    if (accessibleProjectIds?.length === 0) {
      return NextResponse.json({ budgetAllocations: [] });
    }

    const filters = [
      projectId ? eq(budgetAllocations.projectId, projectId) : undefined,
      !projectId && accessibleProjectIds ? inArray(budgetAllocations.projectId, accessibleProjectIds) : undefined,
    ].filter(Boolean);

    const allBudgetAllocations = await db.query.budgetAllocations.findMany({
      where: filters.length > 0 ? and(...filters) : undefined,
      with: {
        assignee: {
          columns: { id: true, firstName: true, lastName: true, email: true },
        },
        task: {
          columns: { id: true, title: true, status: true },
        },
        project: {
          columns: { id: true, name: true },
        },
        creator: {
          columns: { id: true, firstName: true, lastName: true },
        },
      },
      orderBy: [desc(budgetAllocations.createdAt)],
    });

    return NextResponse.json({ budgetAllocations: allBudgetAllocations });
  } catch (error) {
    console.error("Error fetching budget allocations:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await request.json().catch(() => null);
    const payload = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
    const { projectId, plannedAmount, q1Amount, q2Amount, q3Amount, q4Amount, assignedTo } = payload;

    if (typeof projectId !== "string" || !isUuid(projectId)) {
      return NextResponse.json({ error: "A valid projectId is required" }, { status: 400 });
    }
    const accessError = await ensureProjectManageAccess(session.user, projectId);
    if (accessError) return accessError;

    const activityName = parseText(payload.activityName, 255);
    if (!activityName) {
      return NextResponse.json({ error: "Activity name is required (max 255 characters)" }, { status: 400 });
    }
    const notes = parseText(payload.notes, 20000);
    if (notes === undefined) {
      return NextResponse.json({ error: "Invalid notes" }, { status: 400 });
    }

    const roundedPlannedAmount = parseAmount(plannedAmount);
    if (roundedPlannedAmount === null) {
      return NextResponse.json({ error: "Planned amount must be a whole amount between 1 and 2,000,000,000" }, { status: 400 });
    }

    const quarters = [q1Amount, q2Amount, q3Amount, q4Amount].map((value) =>
      value === undefined || value === null || value === "" ? 0 : parseAmount(value, { allowZero: true })
    );
    if (quarters.some((value) => value === null)) {
      return NextResponse.json({ error: "Quarter amounts must be zero or positive whole amounts" }, { status: 400 });
    }
    const [roundedQ1, roundedQ2, roundedQ3, roundedQ4] = quarters as number[];
    const roundedQuarterSum = roundedQ1 + roundedQ2 + roundedQ3 + roundedQ4;

    if (roundedQuarterSum > roundedPlannedAmount) {
      return NextResponse.json(
        {
          error: "Rounded quarter amounts cannot exceed the rounded planned amount",
        },
        { status: 400 }
      );
    }

    if (assignedTo !== undefined && assignedTo !== null && typeof assignedTo !== "string") {
      return NextResponse.json({ error: "assignedTo must be a valid user ID or null" }, { status: 400 });
    }
    const normalizedAssignedTo = typeof assignedTo === "string" ? assignedTo.trim() || null : null;
    if (normalizedAssignedTo && !(await isEligibleAssignee(normalizedAssignedTo))) {
      return NextResponse.json({ error: "Assignee must be an active staff user (not a donor)" }, { status: 400 });
    }

    const project = await db.query.projects.findFirst({
      where: eq(projects.id, projectId),
      columns: { totalBudget: true },
    });
    if (!project) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }
    const totalBudget = project.totalBudget ?? 0;
    if (totalBudget > 0) {
      const [{ allocated }] = await db
        .select({ allocated: sql<string>`coalesce(sum(${budgetAllocations.plannedAmount}), 0)` })
        .from(budgetAllocations)
        .where(eq(budgetAllocations.projectId, projectId));
      if (Number(allocated) + roundedPlannedAmount > totalBudget) {
        return NextResponse.json(
          {
            error: `Budget lines would total ${(Number(allocated) + roundedPlannedAmount).toLocaleString("en-US")}, more than the project budget of ${totalBudget.toLocaleString("en-US")}.`,
          },
          { status: 400 }
        );
      }
    }

    const [newBudgetAllocation] = await db.transaction(async (tx) => {
      const [insertedBudgetAllocation] = await tx
        .insert(budgetAllocations)
        .values({
          projectId,
          activityName,
          plannedAmount: roundedPlannedAmount,
          q1Amount: roundedQ1,
          q2Amount: roundedQ2,
          q3Amount: roundedQ3,
          q4Amount: roundedQ4,
          assignedTo: normalizedAssignedTo,
          notes,
          createdBy: session.userId,
        })
        .returning();

      await tx.insert(tasks).values({
        projectId,
        budgetAllocationId: insertedBudgetAllocation.id,
        title: buildBudgetLineTaskTitle(insertedBudgetAllocation.activityName),
        description: buildBudgetLineTaskDescription(insertedBudgetAllocation.notes),
        assignedTo: insertedBudgetAllocation.assignedTo ?? null,
        createdBy: session.userId,
      });

      return [insertedBudgetAllocation] as const;
    });

    await logAuditEvent({
      actorUserId: session.userId,
      action: "create",
      entityType: "budget_allocation",
      entityId: newBudgetAllocation.id,
      changes: { after: newBudgetAllocation },
      request,
    });

    const budgetAllocationWithRelations = await db.query.budgetAllocations.findFirst({
      where: eq(budgetAllocations.id, newBudgetAllocation.id),
      with: {
        assignee: {
          columns: { id: true, firstName: true, lastName: true, email: true },
        },
        task: {
          columns: { id: true, title: true, status: true },
        },
        project: {
          columns: { id: true, name: true },
        },
        creator: {
          columns: { id: true, firstName: true, lastName: true },
        },
      },
    });

    return NextResponse.json({ budgetAllocation: budgetAllocationWithRelations }, { status: 201 });
  } catch (error) {
    console.error("Error creating budget allocation:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
