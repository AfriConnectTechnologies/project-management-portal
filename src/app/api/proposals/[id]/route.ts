import { NextRequest, NextResponse } from "next/server";
import { db, proposals } from "@/db";
import { eq } from "drizzle-orm";
import { getSession } from "@/lib/auth";
import { canAccessDonor, canAccessProject, canAccessProposal, ensureEditAccess } from "@/lib/rbac";
import { logAuditEvent } from "@/lib/audit";
import { isUuid } from "@/lib/validation";
import {
  canManageProposal,
  checkTorTemplate,
  datesOutOfOrder,
  getTemplateSectionsSnapshot,
  parseProposalFields,
} from "../proposal-input";
import { PROPOSAL_TRANSITIONS, isProposalReadOnly, isProposalStatus, proposalTransitionError } from "../workflow";
import { createNotification, getAdminUserIds } from "@/lib/notifications";
import { ensureNotDonor } from "@/lib/donor-access";

function buildLookupText(payload: {
  title?: string | null;
  description?: string | null;
  notes?: string | null;
  torCode?: string | null;
  torSubmissionRef?: string | null;
}) {
  return [payload.title, payload.description, payload.notes, payload.torCode, payload.torSubmissionRef]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .join(" ")
    .trim();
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

    const donorError = ensureNotDonor(session.user);
    if (donorError) return donorError;

    const { id } = await params;
    if (!isUuid(id) || !(await canAccessProposal(session.user, id))) {
      return NextResponse.json({ error: "Proposal not found" }, { status: 404 });
    }

    const proposal = await db.query.proposals.findFirst({
      where: eq(proposals.id, id),
      with: {
        donor: true,
        project: true,
        template: true,
        documents: {
          with: {
            uploader: {
              columns: { id: true, firstName: true, lastName: true },
            },
          },
          orderBy: (docs, { desc }) => [desc(docs.createdAt)],
        },
        creator: {
          columns: { id: true, firstName: true, lastName: true, email: true },
        },
      },
    });

    if (!proposal) {
      return NextResponse.json({ error: "Proposal not found" }, { status: 404 });
    }

    return NextResponse.json({ proposal });
  } catch (error) {
    console.error("Error fetching proposal:", error);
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
    if (!isUuid(id) || !(await canAccessProposal(session.user, id))) {
      return NextResponse.json({ error: "Proposal not found" }, { status: 404 });
    }

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }

    const existingProposal = await db.query.proposals.findFirst({
      where: eq(proposals.id, id),
    });

    if (!existingProposal) {
      return NextResponse.json({ error: "Proposal not found" }, { status: 404 });
    }

    if (!(await canManageProposal(session.user, existingProposal))) {
      return NextResponse.json(
        { error: "Only an admin, the proposal's author or the project's manager can change it" },
        { status: 403 }
      );
    }

    if (isProposalReadOnly(existingProposal.status)) {
      return NextResponse.json(
        { error: `This proposal is ${existingProposal.status} and can no longer be changed` },
        { status: 409 }
      );
    }

    const parsed = parseProposalFields(body, true);
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }
    const input = parsed.data;

    let nextStatus = existingProposal.status;
    if (body.status !== undefined && body.status !== existingProposal.status) {
      if (!isProposalStatus(body.status)) {
        return NextResponse.json({ error: "Invalid status" }, { status: 400 });
      }
      const transitionError = proposalTransitionError(session.user, existingProposal, body.status);
      if (transitionError) {
        const isValidMove = PROPOSAL_TRANSITIONS[existingProposal.status].includes(body.status);
        return NextResponse.json({ error: transitionError }, { status: isValidMove ? 403 : 400 });
      }
      nextStatus = body.status;
    }

    if (
      input.amountApproved !== undefined
      && input.amountApproved !== existingProposal.amountApproved
      && !(nextStatus === "approved" && nextStatus !== existingProposal.status)
    ) {
      return NextResponse.json(
        { error: "The approved amount can only be set by an admin when approving the proposal" },
        { status: 400 }
      );
    }

    const merged = {
      startDate: input.startDate !== undefined ? input.startDate : existingProposal.startDate,
      endDate: input.endDate !== undefined ? input.endDate : existingProposal.endDate,
      proposalType: input.proposalType ?? existingProposal.proposalType,
      templateId: input.templateId !== undefined ? input.templateId : existingProposal.templateId,
      templateData: input.templateData !== undefined ? input.templateData : existingProposal.templateData,
    };

    if (datesOutOfOrder(merged.startDate, merged.endDate)) {
      return NextResponse.json({ error: "End date can't be before the start date" }, { status: 400 });
    }

    if (
      merged.proposalType === "tor"
      && (input.templateId !== undefined || input.templateData !== undefined || input.proposalType !== undefined)
    ) {
      const templateError = await checkTorTemplate(merged.templateId, merged.templateData, {
        requireActive: merged.templateId !== existingProposal.templateId,
        snapshotSections:
          merged.templateId === existingProposal.templateId ? existingProposal.templateSections : null,
      });
      if (templateError) {
        return NextResponse.json({ error: templateError.error }, { status: templateError.status });
      }
    }

    if (input.projectId) {
      const canUseProject = await canAccessProject(session.user, input.projectId);
      if (!canUseProject) {
        return NextResponse.json({ error: "Project not found" }, { status: 404 });
      }
    }

    if (input.donorId) {
      const canUseDonor = await canAccessDonor(session.user, input.donorId);
      if (!canUseDonor) {
        return NextResponse.json({ error: "Donor not found" }, { status: 404 });
      }
    }

    // Rows created before snapshots existed take the template as it is now, so later edits stop relabelling them.
    const templateSections =
      merged.templateId !== existingProposal.templateId || existingProposal.templateSections === null
        ? await getTemplateSectionsSnapshot(merged.templateId)
        : existingProposal.templateSections;

    const statusChanged = nextStatus !== existingProposal.status;
    const now = new Date();
    const [updatedProposal] = await db
      .update(proposals)
      .set({
        ...input,
        templateSections,
        status: nextStatus,
        ...(statusChanged && nextStatus === "submitted" && !existingProposal.submissionDate && { submissionDate: now }),
        ...(statusChanged && (nextStatus === "approved" || nextStatus === "rejected") && { decisionDate: now }),
        lookupText: buildLookupText({
          title: input.title ?? existingProposal.title,
          description: input.description !== undefined ? input.description : existingProposal.description,
          notes: input.notes !== undefined ? input.notes : existingProposal.notes,
          torCode: input.torCode !== undefined ? input.torCode : existingProposal.torCode,
          torSubmissionRef:
            input.torSubmissionRef !== undefined ? input.torSubmissionRef : existingProposal.torSubmissionRef,
        }),
        updatedAt: now,
      })
      .where(eq(proposals.id, id))
      .returning();

    if (!updatedProposal) {
      return NextResponse.json({ error: "Proposal not found" }, { status: 404 });
    }

    await logAuditEvent({
      actorUserId: session.userId,
      action: "update",
      entityType: "proposal",
      entityId: id,
      changes: { before: existingProposal, after: updatedProposal },
      request,
    });

    // Notify on status changes
    if (statusChanged) {
      const newStatus = nextStatus;

      // Notify creator on approval/rejection
      if (newStatus === "approved" || newStatus === "rejected") {
        await createNotification({
          userId: existingProposal.createdBy,
          type: "approval_decision",
          title: `Proposal ${newStatus}`,
          message: `Your proposal "${updatedProposal.title}" has been ${newStatus}.`,
          entityType: "proposal",
          entityId: id,
          sendEmail: true,
        });
      }

      // Notify admins when submitted
      if (newStatus === "submitted") {
        const adminIds = await getAdminUserIds();
        for (const adminId of adminIds) {
          await createNotification({
            userId: adminId,
            type: "approval_pending",
            title: "Proposal submitted for review",
            message: `"${updatedProposal.title}" has been submitted and requires review.`,
            entityType: "proposal",
            entityId: id,
            sendEmail: true,
          });
        }
      }
    }

    return NextResponse.json({ proposal: updatedProposal });
  } catch (error) {
    console.error("Error updating proposal:", error);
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
    if (!isUuid(id) || !(await canAccessProposal(session.user, id))) {
      return NextResponse.json({ error: "Proposal not found" }, { status: 404 });
    }

    const existingProposal = await db.query.proposals.findFirst({
      where: eq(proposals.id, id),
      columns: { status: true, createdBy: true, projectId: true },
    });
    if (!existingProposal) {
      return NextResponse.json({ error: "Proposal not found" }, { status: 404 });
    }
    if (!(await canManageProposal(session.user, existingProposal))) {
      return NextResponse.json(
        { error: "Only an admin, the proposal's author or the project's manager can delete it" },
        { status: 403 }
      );
    }
    if (isProposalReadOnly(existingProposal.status) && session.user.role !== "admin") {
      return NextResponse.json(
        { error: `This proposal is ${existingProposal.status}; only an admin can delete it` },
        { status: 409 }
      );
    }

    const [deletedProposal] = await db.delete(proposals).where(eq(proposals.id, id)).returning();

    if (!deletedProposal) {
      return NextResponse.json({ error: "Proposal not found" }, { status: 404 });
    }

    await logAuditEvent({
      actorUserId: session.userId,
      action: "delete",
      entityType: "proposal",
      entityId: id,
      changes: { before: deletedProposal },
      request,
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Error deleting proposal:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
