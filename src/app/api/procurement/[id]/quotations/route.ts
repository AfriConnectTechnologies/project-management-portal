import { NextRequest, NextResponse } from "next/server";
import { and, eq, ne, sql } from "drizzle-orm";
import { db, procurementRequests, vendorQuotations, vendors } from "@/db";
import { getSession } from "@/lib/auth";
import { logAuditEvent } from "@/lib/audit";
import { getProcurementRequestWithRelations } from "@/lib/procurement-data";
import { ensureProcurementBudgetAvailable, syncProcurementRequestFinancials } from "@/lib/procurement-finance";
import { ETB_ONLY_ERROR, PROCUREMENT_SOURCING_STATUSES, isEtbCurrency } from "@/lib/procurement";
import {
  ensureProcurementReadAccess,
  ensureProcurementWriteAccess,
  getApprovalCeilingError,
} from "@/lib/procurement-request";
import { isUuid, parseAmount, parseDateInput, parseText } from "@/lib/validation";

class ProcurementQuotationError extends Error {
  status: number;
  body: Record<string, unknown>;

  constructor(status: number, body: Record<string, unknown>) {
    super(typeof body.error === "string" ? body.error : "Quotation request failed");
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

    const quotations = await db.query.vendorQuotations.findMany({
      where: eq(vendorQuotations.procurementRequestId, id),
      with: {
        vendor: {
          columns: { id: true, name: true, contactPerson: true, email: true, phone: true },
        },
        creator: {
          columns: { id: true, firstName: true, lastName: true },
        },
      },
      orderBy: (quotations, { desc }) => [desc(quotations.createdAt)],
    });

    return NextResponse.json({ quotations });
  } catch (error) {
    console.error("Error fetching vendor quotations:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

async function lockSourcingRequest(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], id: string) {
  await tx.execute(
    sql`SELECT ${procurementRequests.id} FROM ${procurementRequests} WHERE ${procurementRequests.id} = ${id} FOR UPDATE`
  );
  const [procurementRequest] = await tx
    .select({
      id: procurementRequests.id,
      status: procurementRequests.status,
      approvalStatus: procurementRequests.approvalStatus,
      approvedAmount: procurementRequests.approvedAmount,
      projectId: procurementRequests.projectId,
      budgetAllocationId: procurementRequests.budgetAllocationId,
    })
    .from(procurementRequests)
    .where(eq(procurementRequests.id, id))
    .limit(1);

  if (!procurementRequest) {
    throw new ProcurementQuotationError(404, { error: "Procurement request not found" });
  }
  if (
    procurementRequest.approvalStatus !== "approved"
    || !PROCUREMENT_SOURCING_STATUSES.includes(procurementRequest.status)
  ) {
    throw new ProcurementQuotationError(409, {
      error: "Quotations can only be added or selected after the request is approved and before a purchase order is issued",
    });
  }
  return procurementRequest;
}

async function selectQuotationInTransaction(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  procurementRequest: Awaited<ReturnType<typeof lockSourcingRequest>>,
  quotation: { id: string; vendorId: string; amount: number }
) {
  const ceilingError = getApprovalCeilingError(procurementRequest.approvedAmount, quotation.amount);
  if (ceilingError) {
    throw new ProcurementQuotationError(409, { error: ceilingError });
  }

  const budgetCheck = await ensureProcurementBudgetAvailable({
    projectId: procurementRequest.projectId,
    budgetAllocationId: procurementRequest.budgetAllocationId,
    amount: quotation.amount,
    excludeRequestId: procurementRequest.id,
    executor: tx,
    lockBudgetScope: true,
  });
  if (!budgetCheck.isWithinBudget) {
    throw new ProcurementQuotationError(400, {
      error: "The selected quotation exceeds the available budget for this request",
      budgetSnapshot: budgetCheck.snapshot,
      remainingAfterAmount: budgetCheck.remainingAfterAmount,
    });
  }

  await tx
    .update(vendorQuotations)
    .set({ isSelected: false, updatedAt: new Date() })
    .where(and(
      eq(vendorQuotations.procurementRequestId, procurementRequest.id),
      ne(vendorQuotations.id, quotation.id),
      eq(vendorQuotations.isSelected, true)
    ));
  await tx
    .update(vendorQuotations)
    .set({ isSelected: true, updatedAt: new Date() })
    .where(eq(vendorQuotations.id, quotation.id));
  await tx
    .update(procurementRequests)
    .set({
      selectedVendorId: quotation.vendorId,
      status: "quotes_received",
      updatedAt: new Date(),
    })
    .where(eq(procurementRequests.id, procurementRequest.id));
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

    if (body.openRfq === true) {
      await db.transaction(async (tx) => {
        const procurementRequest = await lockSourcingRequest(tx, id);
        if (procurementRequest.status !== "approved") {
          throw new ProcurementQuotationError(409, { error: "The quotation stage is already open" });
        }
        await tx
          .update(procurementRequests)
          .set({ status: "rfq_open", updatedAt: new Date() })
          .where(eq(procurementRequests.id, id));
      });

      await logAuditEvent({
        actorUserId: session.userId,
        action: "update",
        entityType: "procurement_request",
        entityId: id,
        changes: { status: "rfq_open" },
        request,
      });

      const detail = await getProcurementRequestWithRelations(id);
      return NextResponse.json(detail);
    }

    const quotationId = typeof body.quotationId === "string" ? body.quotationId : null;

    if (quotationId) {
      if (!isUuid(quotationId)) {
        return NextResponse.json({ error: "Quotation not found" }, { status: 404 });
      }

      await db.transaction(async (tx) => {
        const procurementRequest = await lockSourcingRequest(tx, id);
        const [existingQuotation] = await tx
          .select({
            id: vendorQuotations.id,
            vendorId: vendorQuotations.vendorId,
            amount: vendorQuotations.amount,
            procurementRequestId: vendorQuotations.procurementRequestId,
          })
          .from(vendorQuotations)
          .where(eq(vendorQuotations.id, quotationId))
          .limit(1);

        if (!existingQuotation || existingQuotation.procurementRequestId !== id) {
          throw new ProcurementQuotationError(404, { error: "Quotation not found" });
        }

        await selectQuotationInTransaction(tx, procurementRequest, existingQuotation);
        await syncProcurementRequestFinancials(id, { executor: tx });
      });

      await logAuditEvent({
        actorUserId: session.userId,
        action: "update",
        entityType: "vendor_quotation_selection",
        entityId: quotationId,
        changes: { procurementRequestId: id, selectedQuotationId: quotationId },
        request,
      });

      const detail = await getProcurementRequestWithRelations(id);
      return NextResponse.json(detail);
    }

    const vendorId = typeof body.vendorId === "string" ? body.vendorId : "";
    const amount = parseAmount(body.amount);
    if (!vendorId || amount === null) {
      return NextResponse.json(
        { error: "vendorId and a positive amount (at most 2,000,000,000) are required to add a quotation" },
        { status: 400 }
      );
    }
    if (!isEtbCurrency(body.currency)) {
      return NextResponse.json({ error: ETB_ONLY_ERROR }, { status: 400 });
    }

    const submittedAt = parseDateInput(body.submittedAt);
    const validUntil = parseDateInput(body.validUntil);
    if (submittedAt === undefined || validUntil === undefined) {
      return NextResponse.json({ error: "submittedAt and validUntil must be valid dates" }, { status: 400 });
    }
    if (submittedAt && validUntil && validUntil < submittedAt) {
      return NextResponse.json({ error: "validUntil cannot be before submittedAt" }, { status: 400 });
    }

    const referenceNumber = parseText(body.referenceNumber, 100);
    const notes = parseText(body.notes, 10_000);
    const comparisonNotes = parseText(body.comparisonNotes, 10_000);
    if (referenceNumber === undefined || notes === undefined || comparisonNotes === undefined) {
      return NextResponse.json({ error: "Reference number or notes are too long" }, { status: 400 });
    }

    const vendor = isUuid(vendorId)
      ? await db.query.vendors.findFirst({
          where: eq(vendors.id, vendorId),
          columns: { id: true, isActive: true },
        })
      : null;

    if (!vendor) {
      return NextResponse.json({ error: "Vendor not found" }, { status: 404 });
    }
    if (!vendor.isActive) {
      return NextResponse.json({ error: "This vendor is deactivated" }, { status: 400 });
    }

    const quotation = await db.transaction(async (tx) => {
      const procurementRequest = await lockSourcingRequest(tx, id);
      const [createdQuotation] = await tx
        .insert(vendorQuotations)
        .values({
          procurementRequestId: id,
          vendorId,
          referenceNumber,
          amount,
          currency: "ETB",
          submittedAt,
          validUntil,
          isSelected: false,
          notes,
          comparisonNotes,
          createdBy: session.userId,
        })
        .returning();

      if (body.isSelected === true) {
        await selectQuotationInTransaction(tx, procurementRequest, createdQuotation);
      } else if (procurementRequest.status !== "quotes_received") {
        await tx
          .update(procurementRequests)
          .set({ status: "quotes_received", updatedAt: new Date() })
          .where(eq(procurementRequests.id, id));
      }

      await syncProcurementRequestFinancials(id, { executor: tx });
      return createdQuotation;
    });

    await logAuditEvent({
      actorUserId: session.userId,
      action: "create",
      entityType: "vendor_quotation",
      entityId: quotation.id,
      changes: { after: quotation },
      request,
    });

    const detail = await getProcurementRequestWithRelations(id);
    return NextResponse.json(detail, { status: 201 });
  } catch (error) {
    if (error instanceof ProcurementQuotationError) {
      return NextResponse.json(error.body, { status: error.status });
    }
    console.error("Error saving vendor quotation:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
