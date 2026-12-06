import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import {
  budgetAllocations,
  db,
  procurementRequestItems,
  procurementRequests,
  projects,
  tasks,
  vendors,
} from "@/db";
import { getSession } from "@/lib/auth";
import { canAccessProject } from "@/lib/rbac";
import { logAuditEvent } from "@/lib/audit";
import { getAdminUserIds, notifyUsers } from "@/lib/notifications";
import { getProcurementRequestWithRelations } from "@/lib/procurement-data";
import { syncProcurementRequestFinancials } from "@/lib/procurement-finance";
import { getRequiredProcurementApprovalRole } from "@/lib/procurement-approval";
import {
  ETB_ONLY_ERROR,
  PROCUREMENT_CANCELLABLE_STATUSES,
  PROCUREMENT_PRIORITIES,
  PROCUREMENT_SOURCING_STATUSES,
  buildProcurementLookupText,
  isEtbCurrency,
  isProcurementMethod,
  isProcurementReadOnly,
  isProcurementRequestType,
  isProcurementStatus,
} from "@/lib/procurement";
import {
  ensureProcurementReadAccess,
  ensureProcurementWriteAccess,
  normalizeLineItems,
  sumLineItems,
} from "@/lib/procurement-request";
import { isUuid, parseAmount, parseDateInput, parseText } from "@/lib/validation";
import { getActiveUserById } from "@/lib/users";

const hasOwn = (body: object, key: string) => Object.prototype.hasOwnProperty.call(body, key);

function optionalId(body: Record<string, unknown>, key: string, fallback: string | null): string | null {
  if (!hasOwn(body, key)) return fallback;
  const value = body[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

async function getApprovalRecipients(projectId: string, amount: number, requesterId: string) {
  const project = await db.query.projects.findFirst({
    where: eq(projects.id, projectId),
    columns: { id: true, name: true, managerId: true },
  });

  if (!project) {
    return { project: null, recipientIds: [] as string[] };
  }

  const requiredRole = getRequiredProcurementApprovalRole(amount);
  if (requiredRole === "project_manager" && project.managerId && project.managerId !== requesterId) {
    return {
      project,
      recipientIds: [project.managerId],
    };
  }

  const adminIds = await getAdminUserIds();
  return {
    project,
    recipientIds: adminIds.filter((userId) => userId !== requesterId),
  };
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

    const detail = await getProcurementRequestWithRelations(id);
    if (!detail) {
      return NextResponse.json({ error: "Procurement request not found" }, { status: 404 });
    }

    return NextResponse.json(detail);
  } catch (error) {
    console.error("Error fetching procurement request:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getSession();
    const { id } = await params;
    const access = await ensureProcurementWriteAccess(session?.user, id, { allowRequesterBeforeApproval: true });
    if (access.error) return access.error;
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const existingRequest = await db.query.procurementRequests.findFirst({
      where: eq(procurementRequests.id, id),
      with: {
        lineItems: {
          columns: {
            description: true,
            specification: true,
            category: true,
            quantity: true,
            unit: true,
            unitPrice: true,
            totalPrice: true,
          },
          orderBy: (items, { asc }) => [asc(items.createdAt)],
        },
      },
    });

    if (!existingRequest) {
      return NextResponse.json({ error: "Procurement request not found" }, { status: 404 });
    }

    if (isProcurementReadOnly(existingRequest.status)) {
      return NextResponse.json(
        { error: "Paid, rejected and cancelled procurement requests can't be changed" },
        { status: 409 }
      );
    }

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }

    const statusInput = typeof body.status === "string" ? body.status : null;
    const isStatusChange = statusInput !== null && statusInput !== existingRequest.status;
    if (isStatusChange) {
      if (!isProcurementStatus(statusInput)) {
        return NextResponse.json({ error: "Invalid procurement status" }, { status: 400 });
      }
      const isSubmit = existingRequest.status === "draft" && statusInput === "submitted";
      const isCancel = statusInput === "cancelled" && PROCUREMENT_CANCELLABLE_STATUSES.includes(existingRequest.status);
      if (!isSubmit && !isCancel) {
        return NextResponse.json(
          {
            error: statusInput === "cancelled"
              ? "A request can only be cancelled before its purchase order is issued; cancel the purchase order first"
              : `Cannot move the request from ${existingRequest.status} to ${statusInput} here. Use the approval, quotation, purchase order, receipt or invoice actions.`,
          },
          { status: 400 }
        );
      }
    }

    const nextProjectId = optionalId(body, "projectId", existingRequest.projectId) ?? existingRequest.projectId;
    if (nextProjectId !== existingRequest.projectId) {
      if (existingRequest.status !== "draft") {
        return NextResponse.json({ error: "Project can only be changed while the request is in draft" }, { status: 400 });
      }
      if (!isUuid(nextProjectId) || !(await canAccessProject(session.user, nextProjectId))) {
        return NextResponse.json({ error: "Project not found" }, { status: 404 });
      }
    }

    const budgetAllocationId = optionalId(body, "budgetAllocationId", existingRequest.budgetAllocationId);
    if (budgetAllocationId) {
      const budgetAllocation = isUuid(budgetAllocationId)
        ? await db.query.budgetAllocations.findFirst({
            where: eq(budgetAllocations.id, budgetAllocationId),
            columns: { id: true, projectId: true },
          })
        : null;

      if (!budgetAllocation || budgetAllocation.projectId !== nextProjectId) {
        return NextResponse.json({ error: "Budget allocation not found for the selected project" }, { status: 404 });
      }
    }

    const taskId = optionalId(body, "taskId", existingRequest.taskId);
    if (taskId) {
      const task = isUuid(taskId)
        ? await db.query.tasks.findFirst({
            where: eq(tasks.id, taskId),
            columns: { id: true, projectId: true },
          })
        : null;

      if (!task || task.projectId !== nextProjectId) {
        return NextResponse.json({ error: "Task not found for the selected project" }, { status: 404 });
      }
    }

    const selectedVendorId = optionalId(body, "selectedVendorId", existingRequest.selectedVendorId);
    if (selectedVendorId !== existingRequest.selectedVendorId) {
      if (existingRequest.status !== "draft" && existingRequest.status !== "submitted") {
        return NextResponse.json(
          { error: "After approval the vendor is chosen by selecting a quotation or issuing the purchase order" },
          { status: 409 }
        );
      }
      if (selectedVendorId) {
        const vendor = isUuid(selectedVendorId)
          ? await db.query.vendors.findFirst({
              where: eq(vendors.id, selectedVendorId),
              columns: { id: true },
            })
          : null;

        if (!vendor) {
          return NextResponse.json({ error: "Vendor not found" }, { status: 404 });
        }
      }
    }

    let lineItems = null;
    if (hasOwn(body, "lineItems")) {
      const normalized = normalizeLineItems(body.lineItems);
      if ("error" in normalized) {
        return NextResponse.json({ error: normalized.error }, { status: 400 });
      }
      lineItems = normalized.items;
    }

    const hasEstimateInput = hasOwn(body, "estimatedAmount");
    let estimatedAmount = existingRequest.estimatedAmount;
    if (hasEstimateInput) {
      const parsedEstimate = parseAmount(body.estimatedAmount);
      if (parsedEstimate === null) {
        return NextResponse.json(
          { error: "estimatedAmount must be a positive number of at most 2,000,000,000" },
          { status: 400 }
        );
      }
      estimatedAmount = parsedEstimate;
    }

    const effectiveLineItemsTotal = lineItems !== null ? sumLineItems(lineItems) : sumLineItems(existingRequest.lineItems);
    const hasEffectiveLineItems = lineItems !== null ? lineItems.length > 0 : existingRequest.lineItems.length > 0;
    if (hasEffectiveLineItems) {
      if (lineItems !== null && !hasEstimateInput) {
        estimatedAmount = effectiveLineItemsTotal;
      } else if (estimatedAmount !== effectiveLineItemsTotal) {
        return NextResponse.json(
          {
            error: `estimatedAmount must equal the line items total (${effectiveLineItemsTotal.toLocaleString()} ETB)`,
          },
          { status: 400 }
        );
      }
      if (estimatedAmount <= 0 || estimatedAmount > 2_000_000_000) {
        return NextResponse.json({ error: "The line items total must be positive and at most 2,000,000,000" }, { status: 400 });
      }
    }

    const lineItemsChanged =
      lineItems !== null
      && JSON.stringify(lineItems) !== JSON.stringify(existingRequest.lineItems.map((item) => ({
        description: item.description,
        specification: item.specification,
        category: item.category,
        quantity: item.quantity,
        unit: item.unit,
        unitPrice: item.unitPrice,
        totalPrice: item.totalPrice,
      })));
    const isMaterialChange =
      estimatedAmount !== existingRequest.estimatedAmount
      || budgetAllocationId !== existingRequest.budgetAllocationId
      || lineItemsChanged;

    const isApprovedStage = PROCUREMENT_SOURCING_STATUSES.includes(existingRequest.status);
    if (isMaterialChange && !isApprovedStage && existingRequest.status !== "draft" && existingRequest.status !== "submitted") {
      return NextResponse.json(
        { error: "The amount, budget line and line items can't change after the purchase order is issued" },
        { status: 409 }
      );
    }

    const updateData: Partial<typeof procurementRequests.$inferInsert> = {
      updatedAt: new Date(),
    };
    let nextStatus = existingRequest.status;

    if (isStatusChange && statusInput === "cancelled") {
      nextStatus = "cancelled";
      updateData.status = "cancelled";
      updateData.cancelledAt = new Date();
    } else if (isStatusChange && statusInput === "submitted") {
      nextStatus = "submitted";
      updateData.status = "submitted";
      updateData.approvalStatus = "pending";
      updateData.submittedAt = new Date();
      updateData.rejectionReason = null;
    } else if (isMaterialChange && isApprovedStage) {
      nextStatus = "submitted";
      updateData.status = "submitted";
      updateData.approvalStatus = "pending";
      updateData.approvedAmount = null;
      updateData.approvedAt = null;
      updateData.submittedAt = new Date();
    }

    if (hasOwn(body, "title")) {
      const title = parseText(body.title, 255);
      if (!title) {
        return NextResponse.json({ error: "Title is required and must be at most 255 characters" }, { status: 400 });
      }
      updateData.title = title;
    }

    for (const field of ["description", "justification", "notes"] as const) {
      if (hasOwn(body, field)) {
        const value = parseText(body[field], 10_000);
        if (value === undefined) {
          return NextResponse.json({ error: `${field} must be at most 10,000 characters` }, { status: 400 });
        }
        updateData[field] = value;
      }
    }

    if (hasOwn(body, "priority")) {
      if (typeof body.priority !== "string" || !PROCUREMENT_PRIORITIES.includes(body.priority as (typeof PROCUREMENT_PRIORITIES)[number])) {
        return NextResponse.json({ error: `priority must be one of: ${PROCUREMENT_PRIORITIES.join(", ")}` }, { status: 400 });
      }
      updateData.priority = body.priority;
    }

    if (typeof body.requestType === "string") {
      if (!isProcurementRequestType(body.requestType)) {
        return NextResponse.json({ error: "Invalid procurement request type" }, { status: 400 });
      }
      updateData.requestType = body.requestType;
    }

    if (typeof body.procurementMethod === "string") {
      if (!isProcurementMethod(body.procurementMethod)) {
        return NextResponse.json({ error: "Invalid procurement method" }, { status: 400 });
      }
      updateData.procurementMethod = body.procurementMethod;
    }

    if (hasOwn(body, "currency")) {
      if (!isEtbCurrency(body.currency)) {
        return NextResponse.json({ error: ETB_ONLY_ERROR }, { status: 400 });
      }
      updateData.currency = "ETB";
    }

    if (hasOwn(body, "neededByDate")) {
      const neededByDate = parseDateInput(body.neededByDate);
      if (neededByDate === undefined) {
        return NextResponse.json({ error: "neededByDate must be a valid date" }, { status: 400 });
      }
      updateData.neededByDate = neededByDate;
    }

    if (hasOwn(body, "procurementOfficerId")) {
      const procurementOfficerId = optionalId(body, "procurementOfficerId", null);
      if (procurementOfficerId && (!isUuid(procurementOfficerId) || !(await getActiveUserById(procurementOfficerId)))) {
        return NextResponse.json({ error: "Procurement officer not found" }, { status: 404 });
      }
      updateData.procurementOfficerId = procurementOfficerId;
    }

    updateData.projectId = nextProjectId;
    updateData.budgetAllocationId = budgetAllocationId;
    updateData.taskId = taskId;
    updateData.selectedVendorId = selectedVendorId;
    updateData.estimatedAmount = estimatedAmount;

    updateData.lookupText = buildProcurementLookupText({
      requestNumber: existingRequest.requestNumber,
      title: updateData.title ?? existingRequest.title,
      description: hasOwn(updateData, "description") ? updateData.description : existingRequest.description,
      justification: hasOwn(updateData, "justification") ? updateData.justification : existingRequest.justification,
      notes: hasOwn(updateData, "notes") ? updateData.notes : existingRequest.notes,
    });

    const updatedRequest = await db.transaction(async (tx) => {
      if (lineItems !== null) {
        await tx
          .delete(procurementRequestItems)
          .where(eq(procurementRequestItems.procurementRequestId, id));

        if (lineItems.length > 0) {
          await tx.insert(procurementRequestItems).values(
            lineItems.map((item) => ({
              procurementRequestId: id,
              ...item,
            }))
          );
        }
      }

      const [updatedRow] = await tx
        .update(procurementRequests)
        .set(updateData)
        .where(eq(procurementRequests.id, id))
        .returning();

      await syncProcurementRequestFinancials(id, { executor: tx });
      return updatedRow;
    });

    if (!updatedRequest) {
      return NextResponse.json({ error: "Procurement request not found" }, { status: 404 });
    }

    await logAuditEvent({
      actorUserId: session.userId,
      action: "update",
      entityType: "procurement_request",
      entityId: id,
      changes: { before: existingRequest, after: updatedRequest },
      request,
    });

    if (nextStatus === "submitted" && existingRequest.status !== "submitted") {
      try {
        const { project, recipientIds } = await getApprovalRecipients(nextProjectId, estimatedAmount, existingRequest.requesterId);
        if (project && recipientIds.length > 0) {
          await notifyUsers(recipientIds, {
            type: "approval_pending",
            title: "Procurement approval pending",
            message: `${existingRequest.requestNumber} for ${project.name} is awaiting approval.`,
            entityType: "procurement_request",
            entityId: id,
            sendEmail: true,
          });
        }
      } catch (notificationError) {
        console.error("Error sending procurement approval notifications:", notificationError);
      }
    }

    const detail = await getProcurementRequestWithRelations(id);
    return NextResponse.json(detail);
  } catch (error) {
    console.error("Error updating procurement request:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getSession();
    const { id } = await params;
    const access = await ensureProcurementWriteAccess(session?.user, id, { allowRequesterBeforeApproval: true });
    if (access.error) return access.error;
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const existingRequest = await db.query.procurementRequests.findFirst({
      where: eq(procurementRequests.id, id),
    });

    if (!existingRequest) {
      return NextResponse.json({ error: "Procurement request not found" }, { status: 404 });
    }

    if (!["draft", "cancelled", "rejected"].includes(existingRequest.status)) {
      return NextResponse.json(
        { error: "Only draft, cancelled, or rejected requests can be deleted" },
        { status: 400 }
      );
    }

    await db.delete(procurementRequests).where(eq(procurementRequests.id, id));

    await logAuditEvent({
      actorUserId: session.userId,
      action: "delete",
      entityType: "procurement_request",
      entityId: id,
      changes: { before: existingRequest },
      request,
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Error deleting procurement request:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
