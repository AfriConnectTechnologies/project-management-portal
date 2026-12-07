import "server-only";

import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db, procurementRequests } from "@/db";
import type { SessionUser } from "@/lib/auth";
import { canAccessProcurementRequest, canManageProject, ensureEditAccess } from "@/lib/rbac";
import { isUuid, MAX_AMOUNT, parseAmount, parseText } from "@/lib/validation";
import { ensureNotDonor } from "@/lib/donor-access";

type AccessResult =
  | { error: NextResponse; procurementRequest?: undefined }
  | {
      error: null;
      procurementRequest: {
        id: string;
        projectId: string;
        requesterId: string;
        status: string;
      };
    };

const NOT_FOUND = () => NextResponse.json({ error: "Procurement request not found" }, { status: 404 });

export async function ensureProcurementReadAccess(user: SessionUser, id: string): Promise<NextResponse | null> {
  const donorError = ensureNotDonor(user);
  if (donorError) return donorError;
  if (!isUuid(id) || !(await canAccessProcurementRequest(user, id))) {
    return NOT_FOUND();
  }
  return null;
}

// Changes need manage access to the project. The requester may still edit, submit or cancel
// their own request while it is a draft or awaiting approval.
export async function ensureProcurementWriteAccess(
  user: SessionUser | null | undefined,
  id: string,
  options: { allowRequesterBeforeApproval?: boolean } = {}
): Promise<AccessResult> {
  const accessError = ensureEditAccess(user);
  if (accessError || !user) {
    return { error: accessError ?? NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  }

  if (!isUuid(id) || !(await canAccessProcurementRequest(user, id))) {
    return { error: NOT_FOUND() };
  }

  const procurementRequest = await db.query.procurementRequests.findFirst({
    where: eq(procurementRequests.id, id),
    columns: { id: true, projectId: true, requesterId: true, status: true },
  });
  if (!procurementRequest) {
    return { error: NOT_FOUND() };
  }

  if (await canManageProject(user, procurementRequest.projectId)) {
    return { error: null, procurementRequest };
  }

  if (
    options.allowRequesterBeforeApproval
    && procurementRequest.requesterId === user.id
    && (procurementRequest.status === "draft" || procurementRequest.status === "submitted")
  ) {
    return { error: null, procurementRequest };
  }

  return {
    error: NextResponse.json(
      { error: "Only the project's manager or an admin can change this procurement request" },
      { status: 403 }
    ),
  };
}

export type NormalizedLineItem = {
  description: string;
  specification: string | null;
  category: string | null;
  quantity: number;
  unit: string | null;
  unitPrice: number;
  totalPrice: number;
};

export function normalizeLineItems(value: unknown): { items: NormalizedLineItem[] } | { error: string } {
  if (value === undefined || value === null) {
    return { items: [] };
  }
  if (!Array.isArray(value)) {
    return { error: "lineItems must be a list" };
  }

  const items: NormalizedLineItem[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") {
      return { error: "Each line item must be an object" };
    }

    const description = parseText(item.description, 255);
    if (description === null) {
      continue;
    }
    const specification = parseText(item.specification, 10_000);
    const category = parseText(item.category, 120);
    const unit = parseText(item.unit, 50);
    const quantity = parseAmount(item.quantity ?? 1);
    const unitPrice = parseAmount(item.unitPrice ?? 0, { allowZero: true });

    if (description === undefined || specification === undefined || category === undefined || unit === undefined) {
      return { error: "A line item has text that is too long" };
    }
    if (quantity === null || unitPrice === null) {
      return { error: `Line item "${description}" needs a positive quantity and a unit price of zero or more` };
    }

    const totalPrice = quantity * unitPrice;
    if (totalPrice > MAX_AMOUNT) {
      return { error: `Line item "${description}" total is too large` };
    }

    items.push({ description, specification, category, quantity, unit, unitPrice, totalPrice });
  }

  return { items };
}

export function sumLineItems(items: ReadonlyArray<{ totalPrice: number }>): number {
  return items.reduce((sum, item) => sum + item.totalPrice, 0);
}

// The amount that decides the approval tier: the largest figure the request has carried.
export function getApprovalTierAmount(amounts: ReadonlyArray<number | null | undefined>): number {
  return amounts.reduce<number>((max, amount) => (typeof amount === "number" && amount > max ? amount : max), 0);
}

export function getApprovalCeilingError(approvedAmount: number | null, amount: number): string | null {
  if (approvedAmount === null || amount > approvedAmount) {
    return `This amount is above the approved amount${approvedAmount === null ? "" : ` (${approvedAmount.toLocaleString()} ETB)`}. Change the request amount and resubmit it for approval.`;
  }
  return null;
}
