import { NextRequest, NextResponse } from "next/server";
import { db, proposalDocuments, proposals } from "@/db";
import { eq } from "drizzle-orm";
import { getSession } from "@/lib/auth";
import { canAccessProposal, ensureEditAccess } from "@/lib/rbac";
import { logAuditEvent } from "@/lib/audit";
import { r2Client, R2_BUCKET } from "@/lib/storage";
import { DeleteObjectCommand } from "@aws-sdk/client-s3";
import { isUuid } from "@/lib/validation";
import { canManageProposal } from "../../proposals/proposal-input";
import { isProposalReadOnly } from "../../proposals/workflow";

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ documentId: string }> }
) {
  try {
    const session = await getSession();
    const accessError = ensureEditAccess(session?.user);
    if (accessError) return accessError;
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { documentId } = await params;
    if (!isUuid(documentId)) {
      return NextResponse.json({ error: "Document not found" }, { status: 404 });
    }
    const document = await db.query.proposalDocuments.findFirst({
      where: eq(proposalDocuments.id, documentId),
    });

    if (!document) {
      return NextResponse.json({ error: "Document not found" }, { status: 404 });
    }

    const hasAccess = await canAccessProposal(session.user, document.proposalId);
    if (!hasAccess) {
      return NextResponse.json({ error: "Document not found" }, { status: 404 });
    }

    const proposal = await db.query.proposals.findFirst({
      where: eq(proposals.id, document.proposalId),
      columns: { status: true, createdBy: true, projectId: true },
    });
    if (!proposal || !(await canManageProposal(session.user, proposal))) {
      return NextResponse.json({ error: "You can't remove documents from this proposal" }, { status: 403 });
    }
    if (isProposalReadOnly(proposal.status) && session.user.role !== "admin") {
      return NextResponse.json({ error: `This proposal is ${proposal.status} and can no longer be changed` }, { status: 409 });
    }

    const key = document.url.includes("/uploads/")
      ? document.url.replace(/^\/uploads\//, "")
      : document.url.replace(/^https?:\/\/[^/]+\//, "");

    try {
      await r2Client.send(
        new DeleteObjectCommand({
          Bucket: R2_BUCKET,
          Key: key,
        })
      );
    } catch {
      console.error("Failed to delete proposal file from R2");
    }

    await db.delete(proposalDocuments).where(eq(proposalDocuments.id, documentId));

    await logAuditEvent({
      actorUserId: session.userId,
      action: "delete",
      entityType: "proposal_document",
      entityId: documentId,
      changes: { before: document },
      request,
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Error deleting proposal document:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
