import { NextRequest, NextResponse } from "next/server";
import { and, count, eq, sql } from "drizzle-orm";
import { db, goodsReceipts, procurementRequests, purchaseOrders, supplierInvoices, vendorQuotations, vendors } from "@/db";
import { getSession } from "@/lib/auth";
import { logAuditEvent } from "@/lib/audit";
import { getProcurementRequestWithRelations } from "@/lib/procurement-data";
import { ensureProcurementBudgetAvailable, syncProcurementRequestFinancials } from "@/lib/procurement-finance";
import {
  ETB_ONLY_ERROR,
  PROCUREMENT_SOURCING_STATUSES,
  generatePurchaseOrderNumber,
  isEtbCurrency,
} from "@/lib/procurement";
import {
  ensureProcurementReadAccess,
  ensureProcurementWriteAccess,
  getApprovalCeilingError,
} from "@/lib/procurement-request";
import { PG_UNIQUE_VIOLATION, isUuid, parseAmount, parseDateInput, parseText, pgErrorCode } from "@/lib/validation";

class PurchaseOrderError extends Error {
  status: number;
  body: Record<string, unknown>;

  constructor(status: number, body: Record<string, unknown>) {
    super(typeof body.error === "string" ? body.error : "Purchase order failed");
    this.status = status;
    this.body = body;
  }
}

const MANAGED_PURCHASE_ORDER_STATUSES = ["issued", "cancelled"] as const;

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

    const purchaseOrder = await db.query.purchaseOrders.findFirst({
      where: eq(purchaseOrders.procurementRequestId, id),
      with: {
        vendor: {
          columns: { id: true, name: true, contactPerson: true, email: true, phone: true },
        },
        creator: {
          columns: { id: true, firstName: true, lastName: true },
        },
      },
    });

    return NextResponse.json({ purchaseOrder });
  } catch (error) {
    console.error("Error fetching purchase order:", error);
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

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }
    const customPoNumber = parseText(body.poNumber, 60);
    const parsedIssuedAt = parseDateInput(body.issuedAt);
    const parsedExpectedDeliveryDate = parseDateInput(body.expectedDeliveryDate);
    const notesInput = parseText(body.notes, 10_000);
    const hasNotes = Object.prototype.hasOwnProperty.call(body, "notes");
    const hasExpectedDeliveryDate = Object.prototype.hasOwnProperty.call(body, "expectedDeliveryDate");

    if (customPoNumber === undefined) {
      return NextResponse.json({ error: "poNumber must be at most 60 characters" }, { status: 400 });
    }
    if (notesInput === undefined) {
      return NextResponse.json({ error: "notes must be at most 10,000 characters" }, { status: 400 });
    }
    if (parsedIssuedAt === undefined) {
      return NextResponse.json({ error: "issuedAt must be a valid date" }, { status: 400 });
    }
    if (parsedExpectedDeliveryDate === undefined) {
      return NextResponse.json({ error: "expectedDeliveryDate must be a valid date" }, { status: 400 });
    }
    if (!isEtbCurrency(body.currency)) {
      return NextResponse.json({ error: ETB_ONLY_ERROR }, { status: 400 });
    }

    const hasAmountInput = body.amount !== undefined && body.amount !== null && body.amount !== "";
    const amountInput = hasAmountInput ? parseAmount(body.amount) : null;
    if (hasAmountInput && amountInput === null) {
      return NextResponse.json({ error: "amount must be a positive number of at most 2,000,000,000" }, { status: 400 });
    }

    const vendorIdInput = typeof body.vendorId === "string" && body.vendorId.trim() ? body.vendorId.trim() : null;
    if (vendorIdInput && !isUuid(vendorIdInput)) {
      return NextResponse.json({ error: "Vendor not found" }, { status: 404 });
    }

    const requestedStatus = typeof body.status === "string" ? body.status.trim() : "";
    if (
      requestedStatus
      && !MANAGED_PURCHASE_ORDER_STATUSES.includes(
        requestedStatus as (typeof MANAGED_PURCHASE_ORDER_STATUSES)[number]
      )
    ) {
      return NextResponse.json(
        {
          error: `status must be one of: ${MANAGED_PURCHASE_ORDER_STATUSES.join(", ")}`,
        },
        { status: 400 }
      );
    }
    const isCancellation = requestedStatus === "cancelled";

    let responseMeta: { statusCode: number } | null = null;
    try {
      responseMeta = await db.transaction(async (tx) => {
        await tx.execute(
          sql`SELECT ${procurementRequests.id} FROM ${procurementRequests} WHERE ${procurementRequests.id} = ${id} FOR UPDATE`
        );

        const [procurementRequest] = await tx
          .select({
            id: procurementRequests.id,
            status: procurementRequests.status,
            approvalStatus: procurementRequests.approvalStatus,
            projectId: procurementRequests.projectId,
            budgetAllocationId: procurementRequests.budgetAllocationId,
            selectedVendorId: procurementRequests.selectedVendorId,
            approvedAmount: procurementRequests.approvedAmount,
            purchaseOrderIssuedAt: procurementRequests.purchaseOrderIssuedAt,
          })
          .from(procurementRequests)
          .where(eq(procurementRequests.id, id))
          .limit(1);

        if (!procurementRequest) {
          throw new PurchaseOrderError(404, { error: "Procurement request not found" });
        }

        const isSourcing = PROCUREMENT_SOURCING_STATUSES.includes(procurementRequest.status);
        const isOpenPurchaseOrderStage = ["po_issued", "partially_received", "received", "invoiced"].includes(
          procurementRequest.status
        );
        if (procurementRequest.approvalStatus !== "approved" || (!isSourcing && !isOpenPurchaseOrderStage)) {
          throw new PurchaseOrderError(409, {
            error: "Purchase orders can only be issued or changed for approved requests that are not closed",
          });
        }

        const [existingPurchaseOrder] = await tx
          .select()
          .from(purchaseOrders)
          .where(eq(purchaseOrders.procurementRequestId, id))
          .limit(1);

        let hasFulfilment = false;
        if (existingPurchaseOrder) {
          const [receiptCount] = await tx
            .select({ value: count() })
            .from(goodsReceipts)
            .where(eq(goodsReceipts.procurementRequestId, id));
          const [invoiceCount] = await tx
            .select({ value: count() })
            .from(supplierInvoices)
            .where(eq(supplierInvoices.procurementRequestId, id));
          hasFulfilment = receiptCount.value > 0 || invoiceCount.value > 0;
        }
        const expectedDeliveryDate = hasExpectedDeliveryDate
          ? parsedExpectedDeliveryDate
          : existingPurchaseOrder?.expectedDeliveryDate ?? null;
        const notes = hasNotes ? notesInput : existingPurchaseOrder?.notes ?? null;

        if (isCancellation) {
          if (!existingPurchaseOrder) {
            throw new PurchaseOrderError(400, { error: "There is no purchase order to cancel" });
          }
          // Received goods and posted invoices can't be undone, so cancelling would strand them.
          if (hasFulfilment) {
            throw new PurchaseOrderError(409, {
              error: "Goods have already been received or invoiced on this purchase order, so it can't be cancelled",
            });
          }

          const [cancelledPurchaseOrder] = await tx
            .update(purchaseOrders)
            .set({ status: "cancelled", expectedDeliveryDate, notes, updatedAt: new Date() })
            .where(eq(purchaseOrders.id, existingPurchaseOrder.id))
            .returning();

          if (!hasFulfilment && isOpenPurchaseOrderStage) {
            const [selectedQuotation] = await tx
              .select({ id: vendorQuotations.id })
              .from(vendorQuotations)
              .where(and(eq(vendorQuotations.procurementRequestId, id), eq(vendorQuotations.isSelected, true)))
              .limit(1);
            await tx
              .update(procurementRequests)
              .set({ status: selectedQuotation ? "quotes_received" : "approved", updatedAt: new Date() })
              .where(eq(procurementRequests.id, id));
          }

          await syncProcurementRequestFinancials(id, { executor: tx });
          await logAuditEvent({
            actorUserId: session.userId,
            action: "update",
            entityType: "purchase_order",
            entityId: existingPurchaseOrder.id,
            changes: { before: existingPurchaseOrder, after: cancelledPurchaseOrder, procurementRequestId: id },
            request,
            executor: tx,
          });
          return { statusCode: 200 };
        }

        if (existingPurchaseOrder && hasFulfilment) {
          const amountChanged = amountInput !== null && amountInput !== existingPurchaseOrder.amount;
          const vendorChanged = vendorIdInput !== null && vendorIdInput !== existingPurchaseOrder.vendorId;
          if (amountChanged || vendorChanged || existingPurchaseOrder.status === "cancelled") {
            throw new PurchaseOrderError(409, {
              error: "This purchase order already has receipts or invoices; only its notes and expected delivery date can change",
            });
          }

          const [updatedPurchaseOrder] = await tx
            .update(purchaseOrders)
            .set({ expectedDeliveryDate, notes, updatedAt: new Date() })
            .where(eq(purchaseOrders.id, existingPurchaseOrder.id))
            .returning();

          await logAuditEvent({
            actorUserId: session.userId,
            action: "update",
            entityType: "purchase_order",
            entityId: existingPurchaseOrder.id,
            changes: { before: existingPurchaseOrder, after: updatedPurchaseOrder, procurementRequestId: id },
            request,
            executor: tx,
          });
          return { statusCode: 200 };
        }

        const [selectedQuotation] = await tx
          .select({
            vendorId: vendorQuotations.vendorId,
            amount: vendorQuotations.amount,
          })
          .from(vendorQuotations)
          .where(and(eq(vendorQuotations.procurementRequestId, id), eq(vendorQuotations.isSelected, true)))
          .limit(1);

        const vendorId =
          vendorIdInput
          ?? selectedQuotation?.vendorId
          ?? procurementRequest.selectedVendorId
          ?? null;
        const amount = amountInput ?? selectedQuotation?.amount ?? procurementRequest.approvedAmount;

        if (!vendorId || amount === null) {
          throw new PurchaseOrderError(400, {
            error: "A vendor and positive amount are required to issue a purchase order",
          });
        }

        if (selectedQuotation && vendorId !== selectedQuotation.vendorId) {
          throw new PurchaseOrderError(400, {
            error: "The purchase order vendor must match the selected quotation",
          });
        }

        if (selectedQuotation && amount > selectedQuotation.amount) {
          throw new PurchaseOrderError(400, {
            error: "The purchase order amount can't exceed the selected quotation",
          });
        }

        const ceilingError = getApprovalCeilingError(procurementRequest.approvedAmount, amount);
        if (ceilingError) {
          throw new PurchaseOrderError(409, { error: ceilingError });
        }

        const [vendor] = await tx
          .select({ id: vendors.id, isActive: vendors.isActive })
          .from(vendors)
          .where(eq(vendors.id, vendorId))
          .limit(1);

        if (!vendor) {
          throw new PurchaseOrderError(404, { error: "Vendor not found" });
        }
        if (!vendor.isActive && vendorId !== existingPurchaseOrder?.vendorId) {
          throw new PurchaseOrderError(400, { error: "This vendor is deactivated" });
        }

        const budgetCheck = await ensureProcurementBudgetAvailable({
          projectId: procurementRequest.projectId,
          budgetAllocationId: procurementRequest.budgetAllocationId,
          amount,
          excludeRequestId: id,
          executor: tx,
          lockBudgetScope: true,
        });

        if (!budgetCheck.isWithinBudget) {
          throw new PurchaseOrderError(400, {
            error: "The purchase order amount exceeds the available budget for this request",
            budgetSnapshot: budgetCheck.snapshot,
            remainingAfterAmount: budgetCheck.remainingAfterAmount,
          });
        }

        let purchaseOrder;
        if (existingPurchaseOrder) {
          [purchaseOrder] = await tx
            .update(purchaseOrders)
            .set({
              vendorId,
              status: "issued",
              amount,
              currency: "ETB",
              issuedAt: parsedIssuedAt ?? existingPurchaseOrder.issuedAt,
              expectedDeliveryDate,
              notes,
              updatedAt: new Date(),
            })
            .where(eq(purchaseOrders.id, existingPurchaseOrder.id))
            .returning();
        } else {
          [purchaseOrder] = await tx
            .insert(purchaseOrders)
            .values({
              procurementRequestId: id,
              vendorId,
              poNumber: customPoNumber ?? generatePurchaseOrderNumber(),
              status: "issued",
              amount,
              currency: "ETB",
              issuedAt: parsedIssuedAt ?? new Date(),
              expectedDeliveryDate,
              notes,
              createdBy: session.userId,
            })
            .returning();
        }

        await tx
          .update(procurementRequests)
          .set({
            selectedVendorId: vendorId,
            status: "po_issued",
            purchaseOrderIssuedAt: procurementRequest.purchaseOrderIssuedAt ?? new Date(),
            updatedAt: new Date(),
          })
          .where(eq(procurementRequests.id, id));

        await syncProcurementRequestFinancials(id, { executor: tx });

        await logAuditEvent({
          actorUserId: session.userId,
          action: existingPurchaseOrder ? "update" : "create",
          entityType: "purchase_order",
          entityId: purchaseOrder.id,
          changes: {
            before: existingPurchaseOrder,
            after: purchaseOrder,
            procurementRequestId: id,
          },
          request,
          executor: tx,
        });

        return { statusCode: existingPurchaseOrder ? 200 : 201 };
      });
    } catch (error) {
      if (pgErrorCode(error) === PG_UNIQUE_VIOLATION) {
        return NextResponse.json({ error: "Purchase order number already exists" }, { status: 409 });
      }
      throw error;
    }

    const detail = await getProcurementRequestWithRelations(id);
    return NextResponse.json(detail, { status: responseMeta?.statusCode ?? 200 });
  } catch (error) {
    if (error instanceof PurchaseOrderError) {
      return NextResponse.json(error.body, { status: error.status });
    }
    console.error("Error creating purchase order:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
