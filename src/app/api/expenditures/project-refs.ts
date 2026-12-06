import { and, eq, sql } from "drizzle-orm";
import { budgetAllocations, db, expenditures, projectDonors, projects, tasks } from "@/db";
import { isUuid } from "@/lib/validation";
import { resolvePlannedBudget } from "@/lib/reports/metrics";
import { formatCurrency } from "@/lib/currency";

type RefError = { error: string; status: number };

function optionalId(value: unknown): string | null | undefined {
  if (value === undefined || value === null || value === "") return null;
  return typeof value === "string" && isUuid(value) ? value : undefined;
}

export type ProjectRefs = {
  budgetAllocationId: string | null;
  taskId: string | null;
  expenditureId: string | null;
  donorId: string | null;
};

// Every referenced row must belong to the same project, so spend can't land on another project's books.
export async function resolveProjectRefs(
  projectId: string,
  input: { budgetAllocationId?: unknown; taskId?: unknown; expenditureId?: unknown; donorId?: unknown }
): Promise<{ ok: true; refs: ProjectRefs } | ({ ok: false } & RefError)> {
  const budgetAllocationId = optionalId(input.budgetAllocationId);
  const taskId = optionalId(input.taskId);
  const expenditureId = optionalId(input.expenditureId);
  const donorId = optionalId(input.donorId);

  if (budgetAllocationId === undefined) return { ok: false, error: "budgetAllocationId is not a valid id", status: 400 };
  if (taskId === undefined) return { ok: false, error: "taskId is not a valid id", status: 400 };
  if (expenditureId === undefined) return { ok: false, error: "expenditureId is not a valid id", status: 400 };
  if (donorId === undefined) return { ok: false, error: "donorId is not a valid id", status: 400 };

  const [budgetLine, task, expenditure, project, donorLink] = await Promise.all([
    budgetAllocationId
      ? db.query.budgetAllocations.findFirst({
          where: and(eq(budgetAllocations.id, budgetAllocationId), eq(budgetAllocations.projectId, projectId)),
          columns: { id: true },
        })
      : null,
    taskId
      ? db.query.tasks.findFirst({
          where: and(eq(tasks.id, taskId), eq(tasks.projectId, projectId)),
          columns: { id: true },
        })
      : null,
    expenditureId
      ? db.query.expenditures.findFirst({
          where: and(eq(expenditures.id, expenditureId), eq(expenditures.projectId, projectId)),
          columns: { id: true },
        })
      : null,
    donorId
      ? db.query.projects.findFirst({ where: eq(projects.id, projectId), columns: { donorId: true } })
      : null,
    donorId
      ? db.query.projectDonors.findFirst({
          where: and(eq(projectDonors.projectId, projectId), eq(projectDonors.donorId, donorId)),
          columns: { id: true },
        })
      : null,
  ]);

  if (budgetAllocationId && !budgetLine) {
    return { ok: false, error: "Budget line not found in this project", status: 404 };
  }
  if (taskId && !task) {
    return { ok: false, error: "Task not found in this project", status: 404 };
  }
  if (expenditureId && !expenditure) {
    return { ok: false, error: "Expenditure not found in this project", status: 404 };
  }
  if (donorId && project?.donorId !== donorId && !donorLink) {
    return { ok: false, error: "This donor is not linked to the project", status: 400 };
  }

  return { ok: true, refs: { budgetAllocationId, taskId, expenditureId, donorId } };
}

// Overspending is allowed but flagged, so finance can record what was actually paid.
export async function getOverBudgetWarning(projectId: string, budgetAllocationId: string | null): Promise<string | null> {
  const sumOf = (column: typeof expenditures.amount | typeof budgetAllocations.plannedAmount) =>
    sql<string>`coalesce(sum(${column}), 0)::bigint`;
  const [project, [projectSpend], [allocated], line, [lineSpend]] = await Promise.all([
    db.query.projects.findFirst({ where: eq(projects.id, projectId), columns: { totalBudget: true } }),
    db.select({ total: sumOf(expenditures.amount) }).from(expenditures).where(eq(expenditures.projectId, projectId)),
    db
      .select({ total: sumOf(budgetAllocations.plannedAmount) })
      .from(budgetAllocations)
      .where(eq(budgetAllocations.projectId, projectId)),
    budgetAllocationId
      ? db.query.budgetAllocations.findFirst({
          where: eq(budgetAllocations.id, budgetAllocationId),
          columns: { plannedAmount: true },
        })
      : null,
    budgetAllocationId
      ? db
          .select({ total: sumOf(expenditures.amount) })
          .from(expenditures)
          .where(eq(expenditures.budgetAllocationId, budgetAllocationId))
      : [undefined],
  ]);

  const warnings: string[] = [];
  const lineSpent = Number(lineSpend?.total ?? 0);
  if (line && lineSpent > line.plannedAmount) {
    warnings.push(
      `Spending on this budget line (${formatCurrency(lineSpent)}) is over its planned amount (${formatCurrency(line.plannedAmount)}).`
    );
  }

  const plannedBudget = resolvePlannedBudget(project?.totalBudget, Number(allocated?.total ?? 0));
  const spent = Number(projectSpend?.total ?? 0);
  if (spent > plannedBudget) {
    warnings.push(
      plannedBudget > 0
        ? `Project spending (${formatCurrency(spent)}) is over its budget (${formatCurrency(plannedBudget)}).`
        : `This project has no budget yet, but ${formatCurrency(spent)} has been spent.`
    );
  }

  return warnings.length > 0 ? warnings.join(" ") : null;
}
