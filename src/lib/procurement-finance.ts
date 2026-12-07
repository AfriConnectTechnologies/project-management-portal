import "server-only";

import { and, eq, inArray, isNotNull, ne, sql } from "drizzle-orm";
import { getFulfilmentRank } from "@/lib/procurement";
import {
  budgetAllocations,
  db,
  disbursementLogs,
  expenditures,
  procurementRequests,
  projects,
  purchaseOrders,
  supplierInvoices,
} from "@/db";

const ACTIVE_COMMITMENT_STATUSES = [
  "approved",
  "rfq_open",
  "quotes_received",
  "po_issued",
  "partially_received",
  "received",
  "invoiced",
  "paid",
] as const;

type ProcurementFinanceExecutor = Pick<typeof db, "select" | "update" | "insert" | "execute">;

function toRoundedNumber(value: unknown): number {
  const numericValue = Number(value ?? 0);
  return Number.isFinite(numericValue) ? Math.round(numericValue) : 0;
}

export type ProcurementBudgetSnapshot = {
  scope: "project" | "budget_allocation";
  projectId: string;
  projectName: string | null;
  budgetAllocationId: string | null;
  budgetAllocationName: string | null;
  totalBudget: number;
  actualSpent: number;
  committedAmount: number;
  availableAmount: number;
};

async function lockProcurementBudgetScope(
  executor: ProcurementFinanceExecutor,
  params: { projectId: string; budgetAllocationId?: string | null }
) {
  await executor.execute(
    sql`SELECT ${projects.id} FROM ${projects} WHERE ${projects.id} = ${params.projectId} FOR UPDATE`
  );

  if (params.budgetAllocationId) {
    await executor.execute(
      sql`SELECT ${budgetAllocations.id} FROM ${budgetAllocations} WHERE ${budgetAllocations.id} = ${params.budgetAllocationId} FOR UPDATE`
    );
  }
}

export async function getProcurementBudgetSnapshot(params: {
  projectId: string;
  budgetAllocationId?: string | null;
  excludeRequestId?: string | null;
  executor?: ProcurementFinanceExecutor;
  lockBudgetScope?: boolean;
}): Promise<ProcurementBudgetSnapshot | null> {
  const {
    projectId,
    budgetAllocationId,
    excludeRequestId,
    executor = db,
    lockBudgetScope = false,
  } = params;

  if (lockBudgetScope) {
    await lockProcurementBudgetScope(executor, { projectId, budgetAllocationId });
  }

  const [project] = await executor
    .select({
      id: projects.id,
      name: projects.name,
      totalBudget: projects.totalBudget,
      spentBudget: projects.spentBudget,
    })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);

  if (!project) {
    return null;
  }

  const commitmentFilters = [
    eq(procurementRequests.projectId, projectId),
    inArray(procurementRequests.status, [...ACTIVE_COMMITMENT_STATUSES]),
    budgetAllocationId ? eq(procurementRequests.budgetAllocationId, budgetAllocationId) : undefined,
    excludeRequestId ? ne(procurementRequests.id, excludeRequestId) : undefined,
  ].filter(Boolean);

  const [commitmentRow] = await executor
    .select({
      total: sql<number>`coalesce(sum(${procurementRequests.committedAmount}), 0)`,
    })
    .from(procurementRequests)
    .where(and(...commitmentFilters));

  if (budgetAllocationId) {
    const [budgetAllocation] = await executor
      .select({
        id: budgetAllocations.id,
        activityName: budgetAllocations.activityName,
        plannedAmount: budgetAllocations.plannedAmount,
      })
      .from(budgetAllocations)
      .where(eq(budgetAllocations.id, budgetAllocationId))
      .limit(1);

    if (!budgetAllocation) {
      return null;
    }

    const [spentRow] = await executor
      .select({
        total: sql<number>`coalesce(sum(${expenditures.amount}), 0)`,
      })
      .from(expenditures)
      .where(eq(expenditures.budgetAllocationId, budgetAllocationId));

    const actualSpent = toRoundedNumber(spentRow?.total);
    const committedAmount = toRoundedNumber(commitmentRow?.total);
    const totalBudget = toRoundedNumber(budgetAllocation.plannedAmount);

    return {
      scope: "budget_allocation",
      projectId: project.id,
      projectName: project.name,
      budgetAllocationId: budgetAllocation.id,
      budgetAllocationName: budgetAllocation.activityName,
      totalBudget,
      actualSpent,
      committedAmount,
      availableAmount: totalBudget - actualSpent - committedAmount,
    };
  }

  const totalBudget = toRoundedNumber(project.totalBudget);
  const actualSpent = toRoundedNumber(project.spentBudget);
  const committedAmount = toRoundedNumber(commitmentRow?.total);

  return {
    scope: "project",
    projectId: project.id,
    projectName: project.name,
    budgetAllocationId: null,
    budgetAllocationName: null,
    totalBudget,
    actualSpent,
    committedAmount,
    availableAmount: totalBudget - actualSpent - committedAmount,
  };
}

export class ProcurementBudgetError extends Error {
  status = 400;
  body: Record<string, unknown>;

  constructor(message: string, snapshot: ProcurementBudgetSnapshot | null, remainingAfterAmount: number | null) {
    super(message);
    this.body = { error: message, budgetSnapshot: snapshot, remainingAfterAmount };
  }
}

// Checks the budget line (when set) and the whole project: either one running out blocks the amount.
export async function ensureProcurementBudgetAvailable(params: {
  projectId: string;
  budgetAllocationId?: string | null;
  amount: number;
  excludeRequestId?: string | null;
  executor?: ProcurementFinanceExecutor;
  lockBudgetScope?: boolean;
}) {
  const { executor = db, lockBudgetScope = false, ...rest } = params;
  if (lockBudgetScope) {
    await lockProcurementBudgetScope(executor, rest);
  }

  const snapshots = [await getProcurementBudgetSnapshot({ ...rest, budgetAllocationId: null, executor })];
  if (rest.budgetAllocationId) {
    snapshots.push(await getProcurementBudgetSnapshot({ ...rest, executor }));
  }

  if (snapshots.some((snapshot) => snapshot === null)) {
    return {
      snapshot: null,
      isWithinBudget: false,
      remainingAfterAmount: null,
    };
  }

  const amount = Math.round(params.amount);
  const checks = (snapshots as ProcurementBudgetSnapshot[]).map((snapshot) => ({
    snapshot,
    remainingAfterAmount: snapshot.availableAmount - amount,
  }));
  const failing = checks.find((check) => check.remainingAfterAmount < 0);
  const reported = failing ?? checks[checks.length - 1];

  return {
    snapshot: reported.snapshot,
    isWithinBudget: !failing,
    remainingAfterAmount: reported.remainingAfterAmount,
  };
}

export async function syncProcurementRequestFinancials(
  procurementRequestId: string,
  options: { executor?: ProcurementFinanceExecutor } = {}
) {
  const executor = options.executor ?? db;
  const [procurementRequest] = await executor
    .select({
      id: procurementRequests.id,
      status: procurementRequests.status,
      approvedAmount: procurementRequests.approvedAmount,
      estimatedAmount: procurementRequests.estimatedAmount,
      invoicedAt: procurementRequests.invoicedAt,
      paidAt: procurementRequests.paidAt,
    })
    .from(procurementRequests)
    .where(eq(procurementRequests.id, procurementRequestId))
    .limit(1);

  if (!procurementRequest) {
    return null;
  }

  const [purchaseOrder] = await executor
    .select({
      amount: purchaseOrders.amount,
      status: purchaseOrders.status,
    })
    .from(purchaseOrders)
    .where(eq(purchaseOrders.procurementRequestId, procurementRequestId))
    .limit(1);

  const invoiceRows = await executor
    .select({
      amount: supplierInvoices.amount,
      status: supplierInvoices.status,
      paymentStatus: supplierInvoices.paymentStatus,
      linkedExpenditureId: supplierInvoices.linkedExpenditureId,
    })
    .from(supplierInvoices)
    .where(eq(supplierInvoices.procurementRequestId, procurementRequestId));

  const activeInvoices = invoiceRows.filter((invoice) => invoice.status !== "rejected");
  const invoicedAmount = activeInvoices.reduce((sum, invoice) => sum + toRoundedNumber(invoice.amount), 0);
  const paidAmount = activeInvoices
    .filter((invoice) => invoice.paymentStatus === "paid")
    .reduce((sum, invoice) => sum + toRoundedNumber(invoice.amount), 0);
  // Posted invoices already sit in expenditures, so only the unposted rest of the PO stays committed.
  const postedAmount = activeInvoices
    .filter((invoice) => invoice.linkedExpenditureId !== null)
    .reduce((sum, invoice) => sum + toRoundedNumber(invoice.amount), 0);

  const isCommitmentStage = ACTIVE_COMMITMENT_STATUSES.includes(procurementRequest.status as (typeof ACTIVE_COMMITMENT_STATUSES)[number]);
  const currentRank = getFulfilmentRank(procurementRequest.status);
  const activePurchaseOrder = purchaseOrder && purchaseOrder.status !== "cancelled" ? purchaseOrder : null;
  let committedAmount = 0;
  if (isCommitmentStage && currentRank >= 0 && purchaseOrder) {
    committedAmount = activePurchaseOrder
      ? Math.max(0, toRoundedNumber(activePurchaseOrder.amount) - postedAmount)
      : 0;
  } else if (isCommitmentStage) {
    committedAmount = Math.max(
      0,
      toRoundedNumber(procurementRequest.approvedAmount ?? procurementRequest.estimatedAmount) - postedAmount
    );
  }

  const isFullyPaid =
    paidAmount > 0
    && paidAmount >= invoicedAmount
    && (!activePurchaseOrder || paidAmount >= toRoundedNumber(activePurchaseOrder.amount));
  let nextStatus = procurementRequest.status;
  if (currentRank >= 0) {
    if (isFullyPaid) {
      nextStatus = "paid";
    } else if (invoicedAmount > 0 && currentRank < getFulfilmentRank("invoiced")) {
      nextStatus = "invoiced";
    }
  }

  const [updatedRequest] = await executor
    .update(procurementRequests)
    .set({
      committedAmount,
      invoicedAmount,
      paidAmount,
      status: nextStatus,
      invoicedAt: invoicedAmount > 0 ? procurementRequest.invoicedAt ?? new Date() : procurementRequest.invoicedAt,
      paidAt: nextStatus === "paid" ? procurementRequest.paidAt ?? new Date() : procurementRequest.paidAt,
      updatedAt: new Date(),
    })
    .where(eq(procurementRequests.id, procurementRequestId))
    .returning();

  return updatedRequest ?? null;
}

export async function postSupplierInvoiceToFinancials(params: {
  invoiceId: string;
  actorUserId: string;
  markAsPaid?: boolean;
  paymentReference?: string | null;
  paymentDate?: Date | null;
  executor?: ProcurementFinanceExecutor;
}) {
  const { invoiceId, actorUserId, markAsPaid = false, paymentReference, paymentDate, executor } = params;

  const run = async (tx: ProcurementFinanceExecutor) => {
    await tx.execute(
      sql`SELECT ${supplierInvoices.id} FROM ${supplierInvoices} WHERE ${supplierInvoices.id} = ${invoiceId} FOR UPDATE`
    );

    const [invoice] = await tx
      .select({
        id: supplierInvoices.id,
        procurementRequestId: supplierInvoices.procurementRequestId,
        linkedExpenditureId: supplierInvoices.linkedExpenditureId,
        linkedDisbursementId: supplierInvoices.linkedDisbursementId,
        invoiceNumber: supplierInvoices.invoiceNumber,
        amount: supplierInvoices.amount,
        invoiceDate: supplierInvoices.invoiceDate,
        status: supplierInvoices.status,
        paymentStatus: supplierInvoices.paymentStatus,
        projectId: procurementRequests.projectId,
        budgetAllocationId: procurementRequests.budgetAllocationId,
        taskId: procurementRequests.taskId,
        requestTitle: procurementRequests.title,
        requestNumber: procurementRequests.requestNumber,
        donorId: projects.donorId,
      })
      .from(supplierInvoices)
      .innerJoin(procurementRequests, eq(procurementRequests.id, supplierInvoices.procurementRequestId))
      .leftJoin(projects, eq(projects.id, procurementRequests.projectId))
      .where(eq(supplierInvoices.id, invoiceId))
      .limit(1);

    // Re-checked under the row lock: the invoice may have been voided after the caller looked at it.
    if (!invoice || invoice.status === "rejected") {
      return null;
    }

    let expenditureId = invoice.linkedExpenditureId;
    let disbursementId = invoice.linkedDisbursementId;

    if (!expenditureId) {
      const invoiceAmount = Math.round(invoice.amount);
      const [purchaseOrder] = await tx
        .select({ amount: purchaseOrders.amount, status: purchaseOrders.status })
        .from(purchaseOrders)
        .where(eq(purchaseOrders.procurementRequestId, invoice.procurementRequestId))
        .limit(1);
      const [postedRow] = await tx
        .select({ total: sql<number>`coalesce(sum(${supplierInvoices.amount}), 0)` })
        .from(supplierInvoices)
        .where(and(
          eq(supplierInvoices.procurementRequestId, invoice.procurementRequestId),
          isNotNull(supplierInvoices.linkedExpenditureId),
          ne(supplierInvoices.status, "rejected")
        ));
      const remainingCommitment = purchaseOrder && purchaseOrder.status !== "cancelled"
        ? Math.max(0, toRoundedNumber(purchaseOrder.amount) - toRoundedNumber(postedRow?.total) - invoiceAmount)
        : 0;

      const budgetCheck = await ensureProcurementBudgetAvailable({
        projectId: invoice.projectId,
        budgetAllocationId: invoice.budgetAllocationId,
        amount: invoiceAmount + remainingCommitment,
        excludeRequestId: invoice.procurementRequestId,
        executor: tx,
        lockBudgetScope: true,
      });
      if (!budgetCheck.isWithinBudget) {
        throw new ProcurementBudgetError(
          "Posting this invoice would exceed the available budget",
          budgetCheck.snapshot,
          budgetCheck.remainingAfterAmount
        );
      }

      const [newExpenditure] = await tx
        .insert(expenditures)
        .values({
          projectId: invoice.projectId,
          budgetAllocationId: invoice.budgetAllocationId,
          taskId: invoice.taskId,
          donorId: invoice.donorId ?? null,
          activityName: invoice.requestTitle,
          amount: Math.round(invoice.amount),
          expenditureDate: invoice.invoiceDate,
          description: `Supplier invoice ${invoice.invoiceNumber} for ${invoice.requestNumber}`,
          createdBy: actorUserId,
        })
        .returning();

      expenditureId = newExpenditure.id;

      await tx
        .update(projects)
        .set({
          spentBudget: sql`COALESCE(${projects.spentBudget}, 0) + ${Math.round(invoice.amount)}`,
          updatedAt: new Date(),
        })
        .where(eq(projects.id, invoice.projectId));
    }

    if (markAsPaid && !disbursementId) {
      const [newDisbursement] = await tx
        .insert(disbursementLogs)
        .values({
          projectId: invoice.projectId,
          donorId: invoice.donorId ?? null,
          budgetAllocationId: invoice.budgetAllocationId,
          expenditureId,
          activityName: invoice.requestTitle,
          amount: Math.round(invoice.amount),
          disbursedAt: paymentDate ?? new Date(),
          reference: paymentReference ?? null,
          notes: `Payment recorded for supplier invoice ${invoice.invoiceNumber}`,
          createdBy: actorUserId,
        })
        .returning();

      disbursementId = newDisbursement.id;
    }

    const [updatedInvoice] = await tx
      .update(supplierInvoices)
      .set({
        linkedExpenditureId: expenditureId,
        linkedDisbursementId: disbursementId ?? null,
        status: markAsPaid ? "paid" : "approved",
        paymentStatus: markAsPaid ? "paid" : invoice.paymentStatus,
        updatedAt: new Date(),
      })
      .where(eq(supplierInvoices.id, invoiceId))
      .returning();

    await syncProcurementRequestFinancials(invoice.procurementRequestId, { executor: tx });

    return updatedInvoice ?? null;
  };

  if (executor) {
    return run(executor);
  }

  return db.transaction(run);
}
