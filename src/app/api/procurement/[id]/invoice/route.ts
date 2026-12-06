import { NextRequest, NextResponse } from "next/server";
import { and, eq, ne, sql } from "drizzle-orm";
import { db, goodsReceipts, procurementRequests, purchaseOrders, supplierInvoices, vendors } from "@/db";
import { getSession } from "@/lib/auth";
import { logAuditEvent } from "@/lib/audit";
import { getProcurementRequestWithRelations } from "@/lib/procurement-data";
import {
  ProcurementBudgetError,
  postSupplierInvoiceToFinancials,
  syncProcurementRequestFinancials,
} from "@/lib/procurement-finance";
import { ETB_ONLY_ERROR, isEtbCurrency, isProcurementReadOnly } from "@/lib/procurement";
import { ensureProcurementReadAccess, ensureProcurementWriteAccess } from "@/lib/procurement-request";
import { PG_UNIQUE_VIOLATION, isUuid, parseAmount, parseDateInput, parseText, pgErrorCode } from "@/lib/validation";

class SupplierInvoiceError extends Error {
  status: number;
  body: Record<string, unknown>;

  constructor(status: number, body: Record<string, unknown>) {
    super(typeof body.error === "string" ? body.error : "Supplier invoice failed");
    this.status = status;
    this.body = body;
  }
}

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
    const readError = await ensureProcurementReadAccess(session.user, id);
    if (readError) return readError;

    const invoices = await db.query.supplierInvoices.findMany({
      where: eq(supplierInvoices.procurementRequestId, id),
      with: {
        vendor: {
          columns: { id: true, name: true, contactPerson: true, email: true, phone: true },
        },
        creator: {
          columns: { id: true, firstName: true, lastName: true },
        },
        linkedExpenditure: {
          columns: { id: true, amount: true, expenditureDate: true },
        },
        linkedDisbursement: {
          columns: { id: true, amount: true, disbursedAt: true, reference: true },
        },
      },
      orderBy: (invoices, { desc }) => [desc(invoices.createdAt)],
    });

    return NextResponse.json({ invoices });
  } catch (error) {
    console.error("Error fetching supplier invoices:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getSession();
    const { id } = await params;
    const access = await ensureProcurementWriteAccess(session?.user, id);
    if (access.error) return access.error;
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const procurementRequest = await db.query.procurementRequests.findFirst({
      where: eq(procurementRequests.id, id),
      with: {
        purchaseOrder: true,
      },
    });

    if (!procurementRequest) {
      return NextResponse.json({ error: "Procurement request not found" }, { status: 404 });
    }

    if (isProcurementReadOnly(procurementRequest.status)) {
      return NextResponse.json(
        { error: "Invoices cannot be recorded for a closed procurement request" },
        { status: 409 }
      );
    }

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }
    const paymentDate = parseDateInput(body.paymentDate);
    const paymentReference = parseText(body.paymentReference, 255);
    if (paymentDate === undefined) {
      return NextResponse.json({ error: "paymentDate must be a valid date" }, { status: 400 });
    }
    if (paymentReference === undefined) {
      return NextResponse.json({ error: "paymentReference must be at most 255 characters" }, { status: 400 });
    }

    const invoiceId = typeof body.invoiceId === "string" && body.invoiceId.trim() ? body.invoiceId.trim() : null;

    if (invoiceId) {
      const existingInvoice = isUuid(invoiceId)
        ? await db.query.supplierInvoices.findFirst({
            where: eq(supplierInvoices.id, invoiceId),
          })
        : null;

      if (!existingInvoice || existingInvoice.procurementRequestId !== id) {
        return NextResponse.json({ error: "Supplier invoice not found" }, { status: 404 });
      }
      if (existingInvoice.status === "rejected") {
        return NextResponse.json({ error: "A rejected invoice cannot be posted or paid" }, { status: 409 });
      }

      await db.transaction(async (tx) => {
        if (body.markAsPaid === true || body.postToFinancials === true) {
          await postSupplierInvoiceToFinancials({
            invoiceId,
            actorUserId: session.userId,
            markAsPaid: body.markAsPaid === true,
            paymentReference,
            paymentDate,
            executor: tx,
          });

          await logAuditEvent({
            actorUserId: session.userId,
            action: "update",
            entityType: "supplier_invoice_financial_posting",
            entityId: invoiceId,
            changes: { procurementRequestId: id, markAsPaid: body.markAsPaid === true },
            request,
            executor: tx,
          });
        } else {
          await syncProcurementRequestFinancials(id, { executor: tx });
        }
      });

      const detail = await getProcurementRequestWithRelations(id);
      return NextResponse.json(detail);
    }

    const purchaseOrder = procurementRequest.purchaseOrder;
    if (!purchaseOrder) {
      return NextResponse.json(
        { error: "A purchase order must exist before an invoice can be recorded" },
        { status: 400 }
      );
    }
    if (purchaseOrder.status === "cancelled") {
      return NextResponse.json({ error: "A cancelled purchase order cannot take invoices" }, { status: 409 });
    }
    if (!isEtbCurrency(body.currency)) {
      return NextResponse.json({ error: ETB_ONLY_ERROR }, { status: 400 });
    }

    const vendorIdInput = typeof body.vendorId === "string" && body.vendorId.trim() ? body.vendorId.trim() : null;
    const vendorId = vendorIdInput ?? purchaseOrder.vendorId;
    const hasAmountInput = body.amount !== undefined && body.amount !== null && body.amount !== "";
    const amountInput = hasAmountInput ? parseAmount(body.amount) : null;
    const invoiceNumber = parseText(body.invoiceNumber, 100);
    const invoiceDate = parseDateInput(body.invoiceDate);
    const dueDate = parseDateInput(body.dueDate);
    const notes = parseText(body.notes, 10_000);
    const candidateGoodsReceiptId =
      typeof body.goodsReceiptId === "string" && body.goodsReceiptId.trim() ? body.goodsReceiptId.trim() : null;

    if ((hasAmountInput && amountInput === null) || !invoiceNumber || !invoiceDate) {
      return NextResponse.json(
        { error: "invoiceNumber (at most 100 characters), a valid invoiceDate, and a positive amount are required" },
        { status: 400 }
      );
    }
    if (dueDate === undefined) {
      return NextResponse.json({ error: "dueDate must be a valid date" }, { status: 400 });
    }
    if (notes === undefined) {
      return NextResponse.json({ error: "notes must be at most 10,000 characters" }, { status: 400 });
    }
    if (vendorId !== purchaseOrder.vendorId) {
      return NextResponse.json({ error: "The invoice vendor must match the purchase order vendor" }, { status: 400 });
    }

    const vendor = await db.query.vendors.findFirst({
      where: eq(vendors.id, vendorId),
      columns: { id: true },
    });

    if (!vendor) {
      return NextResponse.json({ error: "Vendor not found" }, { status: 404 });
    }

    let goodsReceiptId: string | null = null;
    if (candidateGoodsReceiptId) {
      const goodsReceipt = isUuid(candidateGoodsReceiptId)
        ? await db.query.goodsReceipts.findFirst({
            where: and(
              eq(goodsReceipts.id, candidateGoodsReceiptId),
              eq(goodsReceipts.procurementRequestId, procurementRequest.id)
            ),
            columns: { id: true },
          })
        : null;

      if (!goodsReceipt) {
        return NextResponse.json(
          { error: "goodsReceiptId is invalid for this procurement request" },
          { status: 400 }
        );
      }

      goodsReceiptId = goodsReceipt.id;
    }

    await db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT ${procurementRequests.id} FROM ${procurementRequests} WHERE ${procurementRequests.id} = ${id} FOR UPDATE`
      );

      const [lockedRequest] = await tx
        .select({
          status: procurementRequests.status,
          purchaseOrderId: purchaseOrders.id,
          purchaseOrderAmount: purchaseOrders.amount,
          purchaseOrderStatus: purchaseOrders.status,
        })
        .from(procurementRequests)
        .leftJoin(purchaseOrders, eq(purchaseOrders.procurementRequestId, procurementRequests.id))
        .where(eq(procurementRequests.id, id))
        .limit(1);

      if (!lockedRequest || isProcurementReadOnly(lockedRequest.status)) {
        throw new SupplierInvoiceError(409, { error: "Invoices cannot be recorded for a closed procurement request" });
      }
      if (
        !lockedRequest.purchaseOrderId
        || lockedRequest.purchaseOrderAmount === null
        || lockedRequest.purchaseOrderStatus === "cancelled"
      ) {
        throw new SupplierInvoiceError(409, { error: "A cancelled purchase order cannot take invoices" });
      }

      const [invoicedRow] = await tx
        .select({ total: sql<number>`coalesce(sum(${supplierInvoices.amount}), 0)` })
        .from(supplierInvoices)
        .where(and(eq(supplierInvoices.procurementRequestId, id), ne(supplierInvoices.status, "rejected")));
      const remainingAmount = Math.max(0, lockedRequest.purchaseOrderAmount - Math.round(Number(invoicedRow?.total ?? 0)));
      const amount = amountInput ?? remainingAmount;

      if (amount <= 0 || amount > remainingAmount) {
        throw new SupplierInvoiceError(409, {
          error: `Invoices on this purchase order cannot exceed its total; ${remainingAmount.toLocaleString()} ETB is left to invoice`,
        });
      }

      const [createdInvoice] = await tx
        .insert(supplierInvoices)
        .values({
          procurementRequestId: id,
          purchaseOrderId: lockedRequest.purchaseOrderId,
          vendorId,
          goodsReceiptId,
          invoiceNumber,
          amount,
          currency: "ETB",
          status: "received",
          paymentStatus: "unpaid",
          invoiceDate,
          dueDate,
          notes,
          createdBy: session.userId,
        })
        .returning();

      if (body.postToFinancials === true || body.markAsPaid === true) {
        await postSupplierInvoiceToFinancials({
          invoiceId: createdInvoice.id,
          actorUserId: session.userId,
          markAsPaid: body.markAsPaid === true,
          paymentReference,
          paymentDate,
          executor: tx,
        });
      } else {
        await syncProcurementRequestFinancials(id, { executor: tx });
      }

      await logAuditEvent({
        actorUserId: session.userId,
        action: "create",
        entityType: "supplier_invoice",
        entityId: createdInvoice.id,
        changes: { after: createdInvoice, procurementRequestId: id },
        request,
        executor: tx,
      });
    });

    const detail = await getProcurementRequestWithRelations(id);
    return NextResponse.json(detail, { status: 201 });
  } catch (error) {
    if (error instanceof SupplierInvoiceError || error instanceof ProcurementBudgetError) {
      return NextResponse.json(error.body, { status: error.status });
    }
    if (pgErrorCode(error) === PG_UNIQUE_VIOLATION) {
      return NextResponse.json({ error: "Invoice number already recorded for this vendor" }, { status: 409 });
    }
    console.error("Error saving supplier invoice:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
