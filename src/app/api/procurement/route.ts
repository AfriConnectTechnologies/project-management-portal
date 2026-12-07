import { NextRequest, NextResponse } from "next/server";
import { and, desc, eq, inArray } from "drizzle-orm";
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
import { canAccessProject, ensureEditAccess, getAccessibleProjectIds } from "@/lib/rbac";
import { logAuditEvent } from "@/lib/audit";
import { getAdminUserIds, notifyUsers } from "@/lib/notifications";
import {
  ETB_ONLY_ERROR,
  PROCUREMENT_PRIORITIES,
  type ProcurementApprovalStatus,
  type ProcurementStatus,
  buildProcurementLookupText,
  generateProcurementRequestNumber,
  isEtbCurrency,
  isProcurementMethod,
  isProcurementRequestType,
} from "@/lib/procurement";
import { getRequiredProcurementApprovalRole } from "@/lib/procurement-approval";
import { getProcurementRequestWithRelations } from "@/lib/procurement-data";
import { normalizeLineItems, sumLineItems } from "@/lib/procurement-request";
import { MAX_AMOUNT, PG_UNIQUE_VIOLATION, isUuid, parseAmount, parseDateInput, parseText, pgErrorCode } from "@/lib/validation";
import { getActiveUserById } from "@/lib/users";
import { ensureNotDonor } from "@/lib/donor-access";

const PROCUREMENT_REQUEST_NUMBER_MAX_ATTEMPTS = 3;

function isValidProcurementStatus(value: string): value is ProcurementStatus {
  return [
    "draft",
    "submitted",
    "approved",
    "rfq_open",
    "quotes_received",
    "po_issued",
    "partially_received",
    "received",
    "invoiced",
    "paid",
    "cancelled",
    "rejected",
  ].includes(value);
}

function isValidProcurementApprovalStatus(value: string): value is ProcurementApprovalStatus {
  return ["not_started", "pending", "approved", "rejected"].includes(value);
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

export async function GET(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const donorError = ensureNotDonor(session.user);
    if (donorError) return donorError;

    const { searchParams } = new URL(request.url);
    const projectId = searchParams.get("projectId");
    const status = searchParams.get("status");
    const approvalStatus = searchParams.get("approvalStatus");
    const accessibleProjectIds = await getAccessibleProjectIds(session.user);

    if (projectId) {
      const hasAccess = isUuid(projectId) && await canAccessProject(session.user, projectId);
      if (!hasAccess) {
        return NextResponse.json({ error: "Project not found" }, { status: 404 });
      }
    }

    if (accessibleProjectIds?.length === 0) {
      return NextResponse.json({ procurementRequests: [] });
    }

    if (status && !isValidProcurementStatus(status)) {
      return NextResponse.json({ error: "Invalid status" }, { status: 400 });
    }

    if (approvalStatus && !isValidProcurementApprovalStatus(approvalStatus)) {
      return NextResponse.json({ error: "Invalid approvalStatus" }, { status: 400 });
    }

    const validatedStatus: ProcurementStatus | null =
      status && isValidProcurementStatus(status) ? status : null;
    const validatedApprovalStatus: ProcurementApprovalStatus | null =
      approvalStatus && isValidProcurementApprovalStatus(approvalStatus) ? approvalStatus : null;

    const filters = [
      projectId ? eq(procurementRequests.projectId, projectId) : undefined,
      !projectId && accessibleProjectIds ? inArray(procurementRequests.projectId, accessibleProjectIds) : undefined,
      validatedStatus ? eq(procurementRequests.status, validatedStatus) : undefined,
      validatedApprovalStatus ? eq(procurementRequests.approvalStatus, validatedApprovalStatus) : undefined,
    ].filter(Boolean);

    const requestRows = await db.query.procurementRequests.findMany({
      where: filters.length > 0 ? and(...filters) : undefined,
      with: {
        project: {
          columns: { id: true, name: true, totalBudget: true, spentBudget: true },
        },
        budgetAllocation: {
          columns: { id: true, activityName: true, plannedAmount: true },
        },
        task: {
          columns: { id: true, title: true, status: true },
        },
        requester: {
          columns: { id: true, firstName: true, lastName: true, email: true },
        },
        selectedVendor: {
          columns: { id: true, name: true, contactPerson: true, email: true, phone: true },
        },
      },
      orderBy: [desc(procurementRequests.createdAt)],
    });

    return NextResponse.json({ procurementRequests: requestRows });
  } catch (error) {
    console.error("Error fetching procurement requests:", error);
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
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }
    const projectId = typeof body.projectId === "string" ? body.projectId : "";
    const title = parseText(body.title, 255);
    const hasEstimateInput = body.estimatedAmount !== undefined && body.estimatedAmount !== null && body.estimatedAmount !== "";
    let estimatedAmount = hasEstimateInput ? parseAmount(body.estimatedAmount) : null;

    const normalizedLineItems = normalizeLineItems(body.lineItems);
    if ("error" in normalizedLineItems) {
      return NextResponse.json({ error: normalizedLineItems.error }, { status: 400 });
    }
    const lineItems = normalizedLineItems.items;
    if (lineItems.length > 0) {
      const lineItemsTotal = sumLineItems(lineItems);
      if (!hasEstimateInput) {
        estimatedAmount = lineItemsTotal > 0 && lineItemsTotal <= MAX_AMOUNT ? lineItemsTotal : null;
      } else if (estimatedAmount !== null && estimatedAmount !== lineItemsTotal) {
        return NextResponse.json(
          { error: `estimatedAmount must equal the line items total (${lineItemsTotal.toLocaleString()} ETB)` },
          { status: 400 }
        );
      }
    }

    if (!projectId || !title || estimatedAmount === null) {
      return NextResponse.json(
        { error: "projectId, a title of at most 255 characters, and a positive estimatedAmount of at most 2,000,000,000 are required" },
        { status: 400 }
      );
    }

    const hasProjectAccess = isUuid(projectId) && await canAccessProject(session.user, projectId);
    if (!hasProjectAccess) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }

    const optionalId = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);

    const budgetAllocationId = optionalId(body.budgetAllocationId);
    if (budgetAllocationId) {
      const budgetAllocation = isUuid(budgetAllocationId)
        ? await db.query.budgetAllocations.findFirst({
            where: eq(budgetAllocations.id, budgetAllocationId),
            columns: { id: true, projectId: true },
          })
        : null;

      if (!budgetAllocation || budgetAllocation.projectId !== projectId) {
        return NextResponse.json({ error: "Budget allocation not found for the selected project" }, { status: 404 });
      }
    }

    const taskId = optionalId(body.taskId);
    if (taskId) {
      const task = isUuid(taskId)
        ? await db.query.tasks.findFirst({
            where: eq(tasks.id, taskId),
            columns: { id: true, projectId: true },
          })
        : null;

      if (!task || task.projectId !== projectId) {
        return NextResponse.json({ error: "Task not found for the selected project" }, { status: 404 });
      }
    }

    const selectedVendorId = optionalId(body.selectedVendorId);
    if (selectedVendorId) {
      const vendor = isUuid(selectedVendorId)
        ? await db.query.vendors.findFirst({
            where: eq(vendors.id, selectedVendorId),
            columns: { id: true, isActive: true },
          })
        : null;

      if (!vendor) {
        return NextResponse.json({ error: "Vendor not found" }, { status: 404 });
      }
      if (!vendor.isActive) {
        return NextResponse.json({ error: "This vendor is deactivated" }, { status: 400 });
      }
    }

    const requestType = typeof body.requestType === "string" && isProcurementRequestType(body.requestType)
      ? body.requestType
      : "goods";
    const procurementMethod = typeof body.procurementMethod === "string" && isProcurementMethod(body.procurementMethod)
      ? body.procurementMethod
      : "request_for_quotation";
    const submitForApproval = body.submitForApproval === true;
    const description = parseText(body.description, 10_000);
    const justification = parseText(body.justification, 10_000);
    const notes = parseText(body.notes, 10_000);
    if (description === undefined || justification === undefined || notes === undefined) {
      return NextResponse.json({ error: "Description, justification and notes must be at most 10,000 characters" }, { status: 400 });
    }
    if (!isEtbCurrency(body.currency)) {
      return NextResponse.json({ error: ETB_ONLY_ERROR }, { status: 400 });
    }
    const currency = "ETB";
    const priority = body.priority === undefined || body.priority === null || body.priority === ""
      ? "medium"
      : body.priority;
    if (!PROCUREMENT_PRIORITIES.includes(priority)) {
      return NextResponse.json({ error: `priority must be one of: ${PROCUREMENT_PRIORITIES.join(", ")}` }, { status: 400 });
    }

    const procurementOfficerId = optionalId(body.procurementOfficerId);
    if (procurementOfficerId) {
      const procurementOfficer = isUuid(procurementOfficerId) ? await getActiveUserById(procurementOfficerId) : null;
      if (!procurementOfficer) {
        return NextResponse.json({ error: "Procurement officer not found" }, { status: 404 });
      }
    }

    const parsedNeededByDate = parseDateInput(body.neededByDate);
    if (parsedNeededByDate === undefined) {
      return NextResponse.json({ error: "neededByDate must be a valid date" }, { status: 400 });
    }

    let createdRequest: typeof procurementRequests.$inferSelect | null = null;

    for (let attempt = 0; attempt < PROCUREMENT_REQUEST_NUMBER_MAX_ATTEMPTS; attempt += 1) {
      const requestNumber = generateProcurementRequestNumber();

      try {
        [createdRequest] = await db.transaction(async (tx) => {
          const [newRequest] = await tx
            .insert(procurementRequests)
            .values({
              requestNumber,
              title,
              description,
              justification,
              requestType,
              procurementMethod,
              status: submitForApproval ? "submitted" : "draft",
              approvalStatus: submitForApproval ? "pending" : "not_started",
              priority,
              currency,
              estimatedAmount,
              projectId,
              budgetAllocationId,
              taskId,
              requesterId: session.userId,
              procurementOfficerId,
              selectedVendorId,
              neededByDate: parsedNeededByDate,
              submittedAt: submitForApproval ? new Date() : null,
              notes,
              lookupText: buildProcurementLookupText({
                requestNumber,
                title,
                description,
                justification,
                notes,
              }),
            })
            .returning();

          if (lineItems.length > 0) {
            await tx.insert(procurementRequestItems).values(
              lineItems.map((item) => ({
                procurementRequestId: newRequest.id,
                ...item,
              }))
            );
          }

          await logAuditEvent({
            actorUserId: session.userId,
            action: "create",
            entityType: "procurement_request",
            entityId: newRequest.id,
            changes: { after: newRequest },
            request,
            executor: tx,
          });

          return [newRequest];
        });
        break;
      } catch (error) {
        if (pgErrorCode(error) === PG_UNIQUE_VIOLATION && attempt < PROCUREMENT_REQUEST_NUMBER_MAX_ATTEMPTS - 1) {
          continue;
        }

        if (pgErrorCode(error) === PG_UNIQUE_VIOLATION) {
          console.error("Failed to generate a unique procurement request number:", error);
          return NextResponse.json(
            { error: "Unable to generate a unique procurement request number. Please try again." },
            { status: 500 }
          );
        }

        throw error;
      }
    }

    if (!createdRequest) {
      return NextResponse.json(
        { error: "Unable to generate a unique procurement request number. Please try again." },
        { status: 500 }
      );
    }

    if (submitForApproval) {
      try {
        const { project, recipientIds } = await getApprovalRecipients(projectId, estimatedAmount, session.userId);
        if (project && recipientIds.length > 0) {
          await notifyUsers(recipientIds, {
            type: "approval_pending",
            title: "Procurement approval pending",
            message: `${createdRequest.requestNumber} for ${project.name} is awaiting approval.`,
            entityType: "procurement_request",
            entityId: createdRequest.id,
            sendEmail: true,
          });
        }
      } catch (notificationError) {
        console.error("Error sending procurement approval notifications:", notificationError);
      }
    }

    const detail = await getProcurementRequestWithRelations(createdRequest.id);
    return NextResponse.json(detail, { status: 201 });
  } catch (error) {
    console.error("Error creating procurement request:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
