import { NextRequest, NextResponse } from "next/server";
import { asc } from "drizzle-orm";
import { db, vendors } from "@/db";
import { getSession } from "@/lib/auth";
import { ensureEditAccess, getAccessibleProcurementRequestIds } from "@/lib/rbac";
import { logAuditEvent } from "@/lib/audit";
import { parseVendorFields } from "@/lib/procurement-vendors";

export async function GET() {
  try {
    const session = await getSession();
    const accessError = ensureEditAccess(session?.user);
    if (accessError) return accessError;
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const [vendorRows, accessibleRequestIds] = await Promise.all([
      db.query.vendors.findMany({
        with: {
          selectedProcurementRequests: {
            columns: { id: true },
          },
          quotations: {
            columns: { procurementRequestId: true },
          },
          purchaseOrders: {
            columns: { procurementRequestId: true },
          },
          invoices: {
            columns: { procurementRequestId: true },
          },
        },
        orderBy: [asc(vendors.name)],
      }),
      getAccessibleProcurementRequestIds(session.user),
    ]);

    const accessible = accessibleRequestIds ? new Set(accessibleRequestIds) : null;
    const countVisible = (requestIds: string[]) =>
      accessible ? requestIds.filter((requestId) => accessible.has(requestId)).length : requestIds.length;

    const vendorList = vendorRows.map(({ selectedProcurementRequests, quotations, purchaseOrders, invoices, ...vendor }) => ({
      ...vendor,
      requestCount: countVisible(selectedProcurementRequests.map((row) => row.id)),
      quotationCount: countVisible(quotations.map((row) => row.procurementRequestId)),
      purchaseOrderCount: countVisible(purchaseOrders.map((row) => row.procurementRequestId)),
      invoiceCount: countVisible(invoices.map((row) => row.procurementRequestId)),
    }));

    return NextResponse.json({ vendors: vendorList });
  } catch (error) {
    console.error("Error fetching vendors:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    const accessError = ensureEditAccess(session?.user);
    if (accessError) return accessError;
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }
    const parsed = parseVendorFields(body && typeof body === "object" ? body : {});
    if ("error" in parsed) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }
    const { name, ...fields } = parsed.values;

    if (!name) {
      return NextResponse.json({ error: "Vendor name is required" }, { status: 400 });
    }

    const [vendor] = await db
      .insert(vendors)
      .values({
        ...fields,
        name,
        isActive: fields.isActive ?? true,
      })
      .returning();

    await logAuditEvent({
      actorUserId: session.userId,
      action: "create",
      entityType: "vendor",
      entityId: vendor.id,
      changes: { after: vendor },
      request,
    });

    return NextResponse.json({ vendor: { ...vendor, requestCount: 0, quotationCount: 0, purchaseOrderCount: 0, invoiceCount: 0 } }, { status: 201 });
  } catch (error) {
    console.error("Error creating vendor:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
