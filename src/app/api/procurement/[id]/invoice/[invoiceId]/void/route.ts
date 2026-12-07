import { NextRequest, NextResponse } from "next/server";
import { and, eq, ne, sql } from "drizzle-orm";
import {
  db,
  disbursementLogs,
  expenditures,
  goodsReceipts,
  procurementRequests,
  projects,
  purchaseOrders,
  supplierInvoices,
} from "@/db";
import { getSession } from "@/lib/auth";
import { logAuditEvent } from "@/lib/audit";
import { getProcurementRequestWithRelations } from "@/lib/procurement-data";
import { syncProcurementRequestFinancials } from "@/lib/procurement-finance";
import { getFulfilmentRank } from "@/lib/procurement";
import { isUuid, parseText } from "@/lib/validation";

class VoidInvoiceError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

// Supplier invoices have no "voided" status; "rejected" is the status every total already leaves out.
const VOIDED_STATUS = "rejected";
const CLOSED_REQUEST_STATUSES = new Set(["cancelled", "rejected"]);

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; invoiceId: string }> }
) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (session.user.role !== "admin") {
      return NextResponse.json({ error: "Only an admin can void a supplier invoice" }, { status: 403 });
    }

    const { id, invoiceId } = await params;
    if (!isUuid(id) || !isUuid(invoiceId)) {
      return NextResponse.json({ error: "Supplier invoice not found" }, { status: 404 });
    }

    const body = await request.json().catch(() => ({}));
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }
    const reason = parseText(body.reason, 1000);
    if (reason === undefined) {
      return NextResponse.json({ error: "reason must be text of up to 1,000 characters" }, { status: 400 });
    }

    await db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT ${procurementRequests.id} FROM ${procurementRequests} WHERE ${procurementRequests.id} = ${id} FOR UPDATE`
      );
      const [procurementRequest] = await tx
        .select({
          status: procurementRequests.status,
          invoicedAt: procurementRequests.invoicedAt,
        })
        .from(procurementRequests)
        .where(eq(procurementRequests.id, id))
        .limit(1);
      if (!procurementRequest) {
        throw new VoidInvoiceError(404, "Procurement request not found");
      }
      if (CLOSED_REQUEST_STATUSES.has(procurementRequest.status)) {
        throw new VoidInvoiceError(409, "Invoices on a cancelled or rejected procurement request cannot be voided");
      }

      await tx.execute(
        sql`SELECT ${supplierInvoices.id} FROM ${supplierInvoices} WHERE ${supplierInvoices.id} = ${invoiceId} FOR UPDATE`
      );
      const [invoice] = await tx
        .select()
        .from(supplierInvoices)
        .where(and(eq(supplierInvoices.id, invoiceId), eq(supplierInvoices.procurementRequestId, id)))
        .limit(1);
      if (!invoice) {
        throw new VoidInvoiceError(404, "Supplier invoice not found");
      }
      if (invoice.status === VOIDED_STATUS) {
        throw new VoidInvoiceError(409, "This invoice has already been voided");
      }

      let reversedExpenditure: typeof expenditures.$inferSelect | null = null;
      let reversedDisbursement: typeof disbursementLogs.$inferSelect | null = null;

      if (invoice.linkedDisbursementId) {
        [reversedDisbursement] = await tx
          .delete(disbursementLogs)
          .where(eq(disbursementLogs.id, invoice.linkedDisbursementId))
          .returning();
      }

      if (invoice.linkedExpenditureId) {
        [reversedExpenditure] = await tx
          .delete(expenditures)
          .where(eq(expenditures.id, invoice.linkedExpenditureId))
          .returning();
        if (reversedExpenditure) {
          await tx
            .update(projects)
            .set({
              spentBudget: sql`GREATEST(COALESCE(${projects.spentBudget}, 0) - ${reversedExpenditure.amount}, 0)`,
              updatedAt: new Date(),
            })
            .where(eq(projects.id, reversedExpenditure.projectId));
        }
      }

      const voidNote = `Voided ${new Date().toISOString().slice(0, 10)}${reason ? `: ${reason}` : ""}`;
      const [voidedInvoice] = await tx
        .update(supplierInvoices)
        .set({
          status: VOIDED_STATUS,
          paymentStatus: "unpaid",
          linkedExpenditureId: null,
          linkedDisbursementId: null,
          notes: invoice.notes ? `${invoice.notes}\n${voidNote}` : voidNote,
          updatedAt: new Date(),
        })
        .where(eq(supplierInvoices.id, invoiceId))
        .returning();

      // syncProcurementRequestFinancials only moves a request forward, so step it back to where
      // its goods receipts put it first and let the sync re-advance it on the invoices that remain.
      if (getFulfilmentRank(procurementRequest.status) >= getFulfilmentRank("invoiced")) {
        const [purchaseOrder] = await tx
          .select({ amount: purchaseOrders.amount })
          .from(purchaseOrders)
          .where(eq(purchaseOrders.procurementRequestId, id))
          .limit(1);
        const [receivedRow] = await tx
          .select({ total: sql<number>`coalesce(sum(${goodsReceipts.receivedAmount}), 0)` })
          .from(goodsReceipts)
          .where(and(eq(goodsReceipts.procurementRequestId, id), ne(goodsReceipts.status, "rejected")));
        const [activeInvoiceRow] = await tx
          .select({ total: sql<number>`count(*)` })
          .from(supplierInvoices)
          .where(and(eq(supplierInvoices.procurementRequestId, id), ne(supplierInvoices.status, VOIDED_STATUS)));

        const receivedAmount = Math.round(Number(receivedRow?.total ?? 0));
        const purchaseOrderAmount = purchaseOrder?.amount ?? 0;
        const receiptStatus =
          purchaseOrderAmount > 0 && receivedAmount >= purchaseOrderAmount
            ? "received"
            : receivedAmount > 0
              ? "partially_received"
              : "po_issued";

        await tx
          .update(procurementRequests)
          .set({
            status: receiptStatus,
            paidAt: null,
            invoicedAt: Number(activeInvoiceRow?.total ?? 0) > 0 ? procurementRequest.invoicedAt : null,
            updatedAt: new Date(),
          })
          .where(eq(procurementRequests.id, id));
      }

      const syncedRequest = await syncProcurementRequestFinancials(id, { executor: tx });

      await logAuditEvent({
        actorUserId: session.userId,
        action: "update",
        entityType: "supplier_invoice_void",
        entityId: invoiceId,
        changes: {
          procurementRequestId: id,
          reason,
          before: invoice,
          after: voidedInvoice,
          reversedExpenditure,
          reversedDisbursement,
          requestStatus: { before: procurementRequest.status, after: syncedRequest?.status ?? null },
        },
        request,
        executor: tx,
      });
    });

    const detail = await getProcurementRequestWithRelations(id);
    return NextResponse.json(detail);
  } catch (error) {
    if (error instanceof VoidInvoiceError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error("Error voiding supplier invoice:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
