import { NextRequest, NextResponse } from "next/server";
import { count, eq } from "drizzle-orm";
import { db, procurementRequests, purchaseOrders, supplierInvoices, vendorQuotations, vendors } from "@/db";
import { getSession, type SessionUser } from "@/lib/auth";
import { ensureEditAccess, getAccessibleProcurementRequestIds } from "@/lib/rbac";
import { logAuditEvent } from "@/lib/audit";
import { parseVendorFields } from "@/lib/procurement-vendors";
import { PG_FOREIGN_KEY_VIOLATION, isUuid, pgErrorCode } from "@/lib/validation";

async function getVendorPayload(id: string, user: SessionUser) {
  const vendor = await db.query.vendors.findFirst({
    where: eq(vendors.id, id),
    with: {
      selectedProcurementRequests: {
        columns: { id: true, requestNumber: true, title: true, status: true },
      },
      quotations: {
        columns: { id: true, procurementRequestId: true, amount: true, submittedAt: true, isSelected: true },
      },
      purchaseOrders: {
        columns: { id: true, procurementRequestId: true, poNumber: true, amount: true, status: true },
      },
      invoices: {
        columns: { id: true, procurementRequestId: true, invoiceNumber: true, amount: true, status: true, paymentStatus: true },
      },
    },
  });

  if (!vendor) {
    return null;
  }

  const accessibleRequestIds = await getAccessibleProcurementRequestIds(user);
  const canSee = (procurementRequestId: string) =>
    accessibleRequestIds === null || accessibleRequestIds.includes(procurementRequestId);

  return {
    ...vendor,
    selectedProcurementRequests: vendor.selectedProcurementRequests.filter((request) => canSee(request.id)),
    quotations: vendor.quotations.filter((quotation) => canSee(quotation.procurementRequestId)),
    purchaseOrders: vendor.purchaseOrders.filter((purchaseOrder) => canSee(purchaseOrder.procurementRequestId)),
    invoices: vendor.invoices.filter((invoice) => canSee(invoice.procurementRequestId)),
    requestCount: vendor.selectedProcurementRequests.length,
    quotationCount: vendor.quotations.length,
    purchaseOrderCount: vendor.purchaseOrders.length,
    invoiceCount: vendor.invoices.length,
  };
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getSession();
    const accessError = ensureEditAccess(session?.user);
    if (accessError) return accessError;
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { id } = await params;
    const vendor = isUuid(id) ? await getVendorPayload(id, session.user) : null;

    if (!vendor) {
      return NextResponse.json({ error: "Vendor not found" }, { status: 404 });
    }

    return NextResponse.json({ vendor });
  } catch (error) {
    console.error("Error fetching vendor:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getSession();
    const accessError = ensureEditAccess(session?.user);
    if (accessError) return accessError;
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { id } = await params;
    const existingVendor = isUuid(id)
      ? await db.query.vendors.findFirst({
          where: eq(vendors.id, id),
        })
      : null;

    if (!existingVendor) {
      return NextResponse.json({ error: "Vendor not found" }, { status: 404 });
    }

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }
    const parsed = parseVendorFields(body && typeof body === "object" ? body : {});
    if ("error" in parsed) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }

    const [updatedVendor] = await db
      .update(vendors)
      .set({
        ...parsed.values,
        updatedAt: new Date(),
      })
      .where(eq(vendors.id, id))
      .returning();

    await logAuditEvent({
      actorUserId: session.userId,
      action: "update",
      entityType: "vendor",
      entityId: id,
      changes: { before: existingVendor, after: updatedVendor },
      request,
    });

    const vendor = await getVendorPayload(id, session.user);
    return NextResponse.json({ vendor });
  } catch (error) {
    console.error("Error updating vendor:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getSession();
    const accessError = ensureEditAccess(session?.user);
    if (accessError) return accessError;
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { id } = await params;
    const existingVendor = isUuid(id)
      ? await db.query.vendors.findFirst({
          where: eq(vendors.id, id),
        })
      : null;

    if (!existingVendor) {
      return NextResponse.json({ error: "Vendor not found" }, { status: 404 });
    }

    const linkedCounts = await Promise.all([
      db.select({ value: count() }).from(procurementRequests).where(eq(procurementRequests.selectedVendorId, id)),
      db.select({ value: count() }).from(vendorQuotations).where(eq(vendorQuotations.vendorId, id)),
      db.select({ value: count() }).from(purchaseOrders).where(eq(purchaseOrders.vendorId, id)),
      db.select({ value: count() }).from(supplierInvoices).where(eq(supplierInvoices.vendorId, id)),
    ]);
    const vendorInUseResponse = () => NextResponse.json(
      { error: "Vendor cannot be deleted while linked procurement records still exist. Deactivate it instead." },
      { status: 409 }
    );
    if (linkedCounts.some(([row]) => (row?.value ?? 0) > 0)) {
      return vendorInUseResponse();
    }

    try {
      await db.delete(vendors).where(eq(vendors.id, id));
    } catch (error) {
      if (pgErrorCode(error) === PG_FOREIGN_KEY_VIOLATION) {
        return vendorInUseResponse();
      }
      throw error;
    }

    await logAuditEvent({
      actorUserId: session.userId,
      action: "delete",
      entityType: "vendor",
      entityId: id,
      changes: { before: existingVendor },
      request,
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Error deleting vendor:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
