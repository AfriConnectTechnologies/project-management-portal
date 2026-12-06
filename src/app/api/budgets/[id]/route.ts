import { NextRequest, NextResponse } from "next/server";
import { db, budgetAllocations, expenditures, projects, tasks } from "@/db";
import { and, eq, ne, sql } from "drizzle-orm";
import { getSession } from "@/lib/auth";
import { canAccessProject, ensureProjectManageAccess } from "@/lib/rbac";
import { logAuditEvent } from "@/lib/audit";
import { buildBudgetLineTaskTitle } from "@/lib/budget-line-tasks";
import { isEligibleAssignee } from "@/lib/project-people";
import { isUuid, parseAmount, parseText } from "@/lib/validation";

export async function PUT(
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
      return NextResponse.json({ error: "Budget allocation not found" }, { status: 404 });
    }
    const existingBudgetAllocation = await db.query.budgetAllocations.findFirst({
      where: eq(budgetAllocations.id, id),
      with: {
        task: true,
      },
    });

    if (!existingBudgetAllocation) {
      return NextResponse.json({ error: "Budget allocation not found" }, { status: 404 });
    }

    const hasAccess = await canAccessProject(session.user, existingBudgetAllocation.projectId);
    if (!hasAccess) {
      return NextResponse.json({ error: "Budget allocation not found" }, { status: 404 });
    }
    const accessError = await ensureProjectManageAccess(session.user, existingBudgetAllocation.projectId);
    if (accessError) return accessError;

    const rawBody = await request.json().catch(() => null);
    const body = rawBody && typeof rawBody === "object" && !Array.isArray(rawBody) ? (rawBody as Record<string, unknown>) : {};
    const updateData: Record<string, unknown> = {
      updatedAt: new Date(),
    };
    const assignedToProvided = Object.prototype.hasOwnProperty.call(body, "assignedTo");

    if (body.activityName !== undefined) {
      const activityName = parseText(body.activityName, 255);
      if (!activityName) {
        return NextResponse.json({ error: "Activity name is required (max 255 characters)" }, { status: 400 });
      }
      updateData.activityName = activityName;
    }

    if (body.notes !== undefined) {
      const notes = parseText(body.notes, 20000);
      if (notes === undefined) {
        return NextResponse.json({ error: "Invalid notes" }, { status: 400 });
      }
      updateData.notes = notes;
    }

    if (body.plannedAmount !== undefined) {
      const plannedAmount = parseAmount(body.plannedAmount);
      if (plannedAmount === null) {
        return NextResponse.json({ error: "Planned amount must be a whole amount between 1 and 2,000,000,000" }, { status: 400 });
      }
      updateData.plannedAmount = plannedAmount;
    }

    for (const [key, rawValue] of [
      ["q1Amount", body.q1Amount],
      ["q2Amount", body.q2Amount],
      ["q3Amount", body.q3Amount],
      ["q4Amount", body.q4Amount],
    ] as const) {
      if (rawValue === undefined) continue;
      const value = rawValue === null || rawValue === "" ? 0 : parseAmount(rawValue, { allowZero: true });
      if (value === null) {
        return NextResponse.json({ error: `${key} must be zero or a positive number` }, { status: 400 });
      }
      updateData[key] = value;
    }

    if (assignedToProvided) {
      if (body.assignedTo !== null && typeof body.assignedTo !== "string") {
        return NextResponse.json({ error: "assignedTo must be a valid user ID or null" }, { status: 400 });
      }

      const normalizedAssignedTo = typeof body.assignedTo === "string" ? body.assignedTo.trim() || null : null;

      if (
        normalizedAssignedTo
        && normalizedAssignedTo !== existingBudgetAllocation.assignedTo
        && !(await isEligibleAssignee(normalizedAssignedTo))
      ) {
        return NextResponse.json({ error: "Assignee must be an active staff user (not a donor)" }, { status: 400 });
      }

      updateData.assignedTo = normalizedAssignedTo;
    }

    const plannedAmount = typeof updateData.plannedAmount === "number"
      ? updateData.plannedAmount
      : existingBudgetAllocation.plannedAmount;
    const q1Amount = typeof updateData.q1Amount === "number"
      ? updateData.q1Amount
      : existingBudgetAllocation.q1Amount;
    const q2Amount = typeof updateData.q2Amount === "number"
      ? updateData.q2Amount
      : existingBudgetAllocation.q2Amount;
    const q3Amount = typeof updateData.q3Amount === "number"
      ? updateData.q3Amount
      : existingBudgetAllocation.q3Amount;
    const q4Amount = typeof updateData.q4Amount === "number"
      ? updateData.q4Amount
      : existingBudgetAllocation.q4Amount;

    if (q1Amount + q2Amount + q3Amount + q4Amount > plannedAmount) {
      return NextResponse.json(
        { error: "Rounded quarter amounts cannot exceed the rounded planned amount" },
        { status: 400 }
      );
    }

    if (plannedAmount !== existingBudgetAllocation.plannedAmount) {
      const [{ spent }] = await db
        .select({ spent: sql<string>`coalesce(sum(${expenditures.amount}), 0)` })
        .from(expenditures)
        .where(eq(expenditures.budgetAllocationId, id));
      if (plannedAmount < Number(spent)) {
        return NextResponse.json(
          {
            error: `Planned amount cannot be less than the ${Number(spent).toLocaleString("en-US")} already spent on this line.`,
          },
          { status: 400 }
        );
      }

      const project = await db.query.projects.findFirst({
        where: eq(projects.id, existingBudgetAllocation.projectId),
        columns: { totalBudget: true },
      });
      const totalBudget = project?.totalBudget ?? 0;
      if (totalBudget > 0 && plannedAmount > existingBudgetAllocation.plannedAmount) {
        const [{ allocated }] = await db
          .select({ allocated: sql<string>`coalesce(sum(${budgetAllocations.plannedAmount}), 0)` })
          .from(budgetAllocations)
          .where(and(
            eq(budgetAllocations.projectId, existingBudgetAllocation.projectId),
            ne(budgetAllocations.id, id),
          ));
        if (Number(allocated) + plannedAmount > totalBudget) {
          return NextResponse.json(
            {
              error: `Budget lines would total ${(Number(allocated) + plannedAmount).toLocaleString("en-US")}, more than the project budget of ${totalBudget.toLocaleString("en-US")}.`,
            },
            { status: 400 }
          );
        }
      }
    }

    const [updatedBudgetAllocation] = await db.transaction(async (tx) => {
      const [nextBudgetAllocation] = await tx
        .update(budgetAllocations)
        .set(updateData)
        .where(eq(budgetAllocations.id, id))
        .returning();

      const linkedTask = existingBudgetAllocation.task;
      const previousTitle = buildBudgetLineTaskTitle(existingBudgetAllocation.activityName);
      const nextTitle = buildBudgetLineTaskTitle(nextBudgetAllocation.activityName);
      if (linkedTask && nextTitle !== previousTitle && linkedTask.title === previousTitle) {
        await tx
          .update(tasks)
          .set({ title: nextTitle, updatedAt: new Date() })
          .where(eq(tasks.id, linkedTask.id));
      }

      return [nextBudgetAllocation] as const;
    });

    await logAuditEvent({
      actorUserId: session.userId,
      action: "update",
      entityType: "budget_allocation",
      entityId: id,
      changes: { before: existingBudgetAllocation, after: updatedBudgetAllocation },
      request,
    });

    const budgetAllocationWithRelations = await db.query.budgetAllocations.findFirst({
      where: eq(budgetAllocations.id, id),
      with: {
        assignee: {
          columns: { id: true, firstName: true, lastName: true, email: true },
        },
        task: {
          columns: { id: true, title: true, status: true },
        },
        creator: {
          columns: { id: true, firstName: true, lastName: true },
        },
        project: {
          columns: { id: true, name: true },
        },
      },
    });

    return NextResponse.json({ budgetAllocation: budgetAllocationWithRelations });
  } catch (error) {
    console.error("Error updating budget allocation:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
