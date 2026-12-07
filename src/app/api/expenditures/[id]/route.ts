import { NextRequest, NextResponse } from "next/server";
import { eq, sql } from "drizzle-orm";
import { db, expenditures, projects, supplierInvoices } from "@/db";
import { getSession } from "@/lib/auth";
import { logAuditEvent } from "@/lib/audit";
import { ensureProjectManageAccess } from "@/lib/rbac";
import { isUuid, parseAmount, parseDateInput, parseText, pgErrorCode, PG_NUMERIC_OUT_OF_RANGE } from "@/lib/validation";
import { getOverBudgetWarning, resolveProjectRefs } from "../project-refs";

type Expenditure = typeof expenditures.$inferSelect;

class ExpenditureError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const PROCUREMENT_LINKED_ERROR =
  "This expenditure was posted from a supplier invoice. Change it through the procurement request instead.";

async function loadExpenditure(id: string) {
  if (!isUuid(id)) return null;
  return db.query.expenditures.findFirst({ where: eq(expenditures.id, id) });
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function lockEditableExpenditure(tx: Tx, id: string): Promise<Expenditure> {
  await tx.execute(sql`SELECT ${expenditures.id} FROM ${expenditures} WHERE ${expenditures.id} = ${id} FOR UPDATE`);
  const [current] = await tx.select().from(expenditures).where(eq(expenditures.id, id)).limit(1);
  if (!current) {
    throw new ExpenditureError(404, "Expenditure not found");
  }
  const [linkedInvoice] = await tx
    .select({ id: supplierInvoices.id })
    .from(supplierInvoices)
    .where(eq(supplierInvoices.linkedExpenditureId, id))
    .limit(1);
  if (linkedInvoice) {
    throw new ExpenditureError(409, PROCUREMENT_LINKED_ERROR);
  }
  return current;
}

function adjustSpentBudget(tx: Tx, projectId: string, delta: number) {
  return tx
    .update(projects)
    .set({ spentBudget: sql`GREATEST(COALESCE(${projects.spentBudget}, 0) + ${delta}, 0)`, updatedAt: new Date() })
    .where(eq(projects.id, projectId));
}

export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { id } = await params;
    const existing = await loadExpenditure(id);
    if (!existing) {
      return NextResponse.json({ error: "Expenditure not found" }, { status: 404 });
    }

    const accessError = await ensureProjectManageAccess(session.user, existing.projectId);
    if (accessError) return accessError;

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }

    if ("projectId" in body && body.projectId !== existing.projectId) {
      return NextResponse.json({ error: "An expenditure cannot be moved to another project" }, { status: 400 });
    }

    const updates: Partial<Expenditure> = {};

    if ("amount" in body) {
      const amount = parseAmount(body.amount);
      if (amount === null) {
        return NextResponse.json(
          { error: "amount must be a positive number of at most 2,000,000,000" },
          { status: 400 }
        );
      }
      updates.amount = amount;
    }

    if ("expenditureDate" in body) {
      const expenditureDate = parseDateInput(body.expenditureDate);
      if (!expenditureDate) {
        return NextResponse.json({ error: "expenditureDate is not a valid date" }, { status: 400 });
      }
      updates.expenditureDate = expenditureDate;
    }

    if ("activityName" in body) {
      const activityName = parseText(body.activityName, 255);
      if (activityName === undefined) {
        return NextResponse.json({ error: "activityName must be text of up to 255 characters" }, { status: 400 });
      }
      updates.activityName = activityName;
    }

    if ("description" in body) {
      const description = parseText(body.description, 10000);
      if (description === undefined) {
        return NextResponse.json({ error: "description must be text" }, { status: 400 });
      }
      updates.description = description;
    }

    const refKeys = ["budgetAllocationId", "taskId", "donorId"] as const;
    const refsResult = await resolveProjectRefs(existing.projectId, {
      budgetAllocationId: body.budgetAllocationId,
      taskId: body.taskId,
      donorId: body.donorId,
    });
    if (!refsResult.ok) {
      return NextResponse.json({ error: refsResult.error }, { status: refsResult.status });
    }
    for (const key of refKeys) {
      if (key in body) updates[key] = refsResult.refs[key];
    }

    let after: Expenditure;
    try {
      ({ after } = await db.transaction(async (tx) => {
        const current = await lockEditableExpenditure(tx, id);
        const [updated] = await tx
          .update(expenditures)
          .set({ ...updates, updatedAt: new Date() })
          .where(eq(expenditures.id, id))
          .returning();

        const delta = updated.amount - current.amount;
        if (delta !== 0) {
          await adjustSpentBudget(tx, current.projectId, delta);
        }

        await logAuditEvent({
          actorUserId: session.userId,
          action: "update",
          entityType: "expenditure",
          entityId: id,
          changes: { before: current, after: updated },
          request,
          executor: tx,
        });

        return { before: current, after: updated };
      }));
    } catch (error) {
      if (error instanceof ExpenditureError) {
        return NextResponse.json({ error: error.message }, { status: error.status });
      }
      if (pgErrorCode(error) === PG_NUMERIC_OUT_OF_RANGE) {
        return NextResponse.json(
          { error: "This project's total spend would exceed the largest amount the system can store." },
          { status: 400 }
        );
      }
      throw error;
    }

    const expenditureWithRelations = await db.query.expenditures.findFirst({
      where: eq(expenditures.id, id),
      with: {
        project: { columns: { id: true, name: true } },
        donor: { columns: { id: true, name: true } },
        budgetAllocation: { columns: { id: true, activityName: true, plannedAmount: true } },
        task: { columns: { id: true, title: true, status: true } },
      },
    });
    const warning = await getOverBudgetWarning(after.projectId, after.budgetAllocationId);

    return NextResponse.json({ expenditure: expenditureWithRelations, warning });
  } catch (error) {
    console.error("Error updating expenditure:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { id } = await params;
    const existing = await loadExpenditure(id);
    if (!existing) {
      return NextResponse.json({ error: "Expenditure not found" }, { status: 404 });
    }

    const accessError = await ensureProjectManageAccess(session.user, existing.projectId);
    if (accessError) return accessError;

    try {
      await db.transaction(async (tx) => {
        const current = await lockEditableExpenditure(tx, id);
        await tx.delete(expenditures).where(eq(expenditures.id, id));

        await adjustSpentBudget(tx, current.projectId, -current.amount);

        await logAuditEvent({
          actorUserId: session.userId,
          action: "delete",
          entityType: "expenditure",
          entityId: id,
          changes: { before: current },
          request,
          executor: tx,
        });
      });
    } catch (error) {
      if (error instanceof ExpenditureError) {
        return NextResponse.json({ error: error.message }, { status: error.status });
      }
      throw error;
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Error deleting expenditure:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
