import { NextRequest, NextResponse } from "next/server";
import { eq, sql } from "drizzle-orm";
import { db, goodsReceipts, procurementRequests, purchaseOrders } from "@/db";
import { getSession } from "@/lib/auth";
import { logAuditEvent } from "@/lib/audit";
import { getProcurementRequestWithRelations } from "@/lib/procurement-data";
import { getFulfilmentRank, isGoodsReceiptStatus, isProcurementReadOnly } from "@/lib/procurement";
import { ensureProcurementReadAccess, ensureProcurementWriteAccess } from "@/lib/procurement-request";
import { PG_UNIQUE_VIOLATION, parseAmount, parseDateInput, parseText, pgErrorCode } from "@/lib/validation";

class GoodsReceiptError extends Error {
  status: number;
  body: Record<string, unknown>;

  constructor(status: number, body: Record<string, unknown>) {
    super(typeof body.error === "string" ? body.error : "Goods receipt failed");
    this.status = status;
    this.body = body;
  }
}

function generateReceiptNumber(requestNumber: string, sequence: number): string {
  return `${requestNumber}-GR-${String(sequence).padStart(2, "0")}`;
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

    const receipts = await db.query.goodsReceipts.findMany({
      where: eq(goodsReceipts.procurementRequestId, id),
      with: {
        receiver: {
          columns: { id: true, firstName: true, lastName: true },
        },
      },
      orderBy: (receipts, { desc }) => [desc(receipts.receivedAt), desc(receipts.createdAt)],
    });

    return NextResponse.json({ receipts });
  } catch (error) {
    console.error("Error fetching goods receipts:", error);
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
    const parsedReceivedAt = parseDateInput(body.receivedAt);
    if (parsedReceivedAt === undefined) {
      return NextResponse.json({ error: "receivedAt must be a valid date" }, { status: 400 });
    }
    if ("status" in body && typeof body.status === "string" && !isGoodsReceiptStatus(body.status)) {
      return NextResponse.json({ error: "status must be a valid goods receipt status" }, { status: 400 });
    }

    const requestedStatus =
      typeof body.status === "string" && isGoodsReceiptStatus(body.status)
        ? body.status
        : null;
    const hasReceivedAmountInput =
      body.receivedAmount !== undefined && body.receivedAmount !== null && body.receivedAmount !== "";
    const receivedAmountInput = hasReceivedAmountInput
      ? parseAmount(body.receivedAmount, { allowZero: true })
      : null;
    if (hasReceivedAmountInput && receivedAmountInput === null) {
      return NextResponse.json({ error: "receivedAmount must be zero or a positive number" }, { status: 400 });
    }
    if (requestedStatus === "rejected" && receivedAmountInput !== null && receivedAmountInput > 0) {
      return NextResponse.json(
        { error: "Rejected receipts must use a receivedAmount of 0" },
        { status: 400 }
      );
    }

    const receiptNumberInput = parseText(body.receiptNumber, 60);
    const conditionNotes = parseText(body.conditionNotes, 10_000);
    const notes = parseText(body.notes, 10_000);
    if (receiptNumberInput === undefined || conditionNotes === undefined || notes === undefined) {
      return NextResponse.json({ error: "Receipt number or notes are too long" }, { status: 400 });
    }

    const receipt = await db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT ${procurementRequests.id} FROM ${procurementRequests} WHERE ${procurementRequests.id} = ${id} FOR UPDATE`
      );
      await tx.execute(
        sql`SELECT ${purchaseOrders.id} FROM ${purchaseOrders} WHERE ${purchaseOrders.procurementRequestId} = ${id} FOR UPDATE`
      );

      const [lockedProcurementRequest] = await tx
        .select({
          id: procurementRequests.id,
          status: procurementRequests.status,
          requestNumber: procurementRequests.requestNumber,
          purchaseOrderId: purchaseOrders.id,
          purchaseOrderAmount: purchaseOrders.amount,
          purchaseOrderStatus: purchaseOrders.status,
        })
        .from(procurementRequests)
        .leftJoin(purchaseOrders, eq(purchaseOrders.procurementRequestId, procurementRequests.id))
        .where(eq(procurementRequests.id, id))
        .limit(1);

      if (!lockedProcurementRequest) {
        throw new GoodsReceiptError(404, { error: "Procurement request not found" });
      }

      if (isProcurementReadOnly(lockedProcurementRequest.status)) {
        throw new GoodsReceiptError(409, {
          error: "Receipts cannot be recorded for a closed procurement request",
        });
      }

      const currentRank = getFulfilmentRank(lockedProcurementRequest.status);
      const purchaseOrderAmount = lockedProcurementRequest.purchaseOrderAmount;
      if (!lockedProcurementRequest.purchaseOrderId || purchaseOrderAmount === null || currentRank < 0) {
        throw new GoodsReceiptError(400, {
          error: "A purchase order must be issued before receipts can be recorded",
        });
      }

      if (lockedProcurementRequest.purchaseOrderStatus === "cancelled") {
        throw new GoodsReceiptError(409, {
          error: "Receipts cannot be recorded for a cancelled purchase order",
        });
      }

      const existingReceipts = await tx
        .select({
          receivedAmount: goodsReceipts.receivedAmount,
          status: goodsReceipts.status,
        })
        .from(goodsReceipts)
        .where(eq(goodsReceipts.procurementRequestId, id));

      const priorReceivedAmount = existingReceipts.reduce(
        (sum, receiptRow) => sum + (receiptRow.status === "rejected" ? 0 : Math.round(receiptRow.receivedAmount)),
        0
      );
      const remainingAmount = Math.max(0, Math.round(purchaseOrderAmount) - priorReceivedAmount);
      const receivedAmount = receivedAmountInput ?? (requestedStatus === "rejected" ? 0 : remainingAmount);
      const progressReceivedAmount = requestedStatus === "rejected" ? 0 : receivedAmount;

      if (progressReceivedAmount > remainingAmount) {
        throw new GoodsReceiptError(400, {
          error: `Received amount exceeds what is still due on the purchase order (${remainingAmount.toLocaleString()} ETB)`,
        });
      }
      if (requestedStatus !== "rejected" && progressReceivedAmount === 0 && remainingAmount === 0) {
        throw new GoodsReceiptError(409, {
          error: "Everything on this purchase order has already been received",
        });
      }

      const cumulativeReceivedAmount = priorReceivedAmount + progressReceivedAmount;
      const isComplete = cumulativeReceivedAmount >= Math.round(purchaseOrderAmount);
      const status = requestedStatus ?? (isComplete ? "received" : "partial");
      const receiptNumber =
        receiptNumberInput
        ?? generateReceiptNumber(lockedProcurementRequest.requestNumber, existingReceipts.length + 1);
      const nextPurchaseOrderStatus = isComplete
        ? "received"
        : cumulativeReceivedAmount > 0
          ? "partially_received"
          : "issued";
      const receiptDrivenStatus = isComplete
        ? "received"
        : cumulativeReceivedAmount > 0
          ? "partially_received"
          : "po_issued";
      const nextProcurementStatus =
        getFulfilmentRank(receiptDrivenStatus) > currentRank
          ? receiptDrivenStatus
          : lockedProcurementRequest.status;

      const [createdReceipt] = await tx
        .insert(goodsReceipts)
        .values({
          procurementRequestId: id,
          purchaseOrderId: lockedProcurementRequest.purchaseOrderId,
          receiptNumber,
          status,
          receivedAmount,
          conditionNotes,
          notes,
          receivedBy: session.userId,
          receivedAt: parsedReceivedAt ?? new Date(),
        })
        .returning();

      await tx
        .update(purchaseOrders)
        .set({
          status: nextPurchaseOrderStatus,
          updatedAt: new Date(),
        })
        .where(eq(purchaseOrders.id, lockedProcurementRequest.purchaseOrderId));

      await tx
        .update(procurementRequests)
        .set({
          status: nextProcurementStatus,
          ...(progressReceivedAmount > 0 ? { receivedAt: new Date() } : {}),
          updatedAt: new Date(),
        })
        .where(eq(procurementRequests.id, id));

      return createdReceipt;
    });

    await logAuditEvent({
      actorUserId: session.userId,
      action: "create",
      entityType: "goods_receipt",
      entityId: receipt.id,
      changes: { after: receipt, procurementRequestId: id },
      request,
    });

    const detail = await getProcurementRequestWithRelations(id);
    return NextResponse.json(detail, { status: 201 });
  } catch (error) {
    if (error instanceof GoodsReceiptError) {
      return NextResponse.json(error.body, { status: error.status });
    }
    if (pgErrorCode(error) === PG_UNIQUE_VIOLATION) {
      return NextResponse.json({ error: "Receipt number already exists" }, { status: 409 });
    }
    console.error("Error creating goods receipt:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
