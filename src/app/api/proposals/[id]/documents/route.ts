import { NextRequest, NextResponse } from "next/server";
import { db, proposalDocuments, proposals } from "@/db";
import { eq } from "drizzle-orm";
import { getSession } from "@/lib/auth";
import { canAccessProposal, ensureEditAccess } from "@/lib/rbac";
import { logAuditEvent } from "@/lib/audit";
import { r2Client, R2_BUCKET, R2_PUBLIC_URL } from "@/lib/storage";
import { parseDocumentLocationMetadata } from "@/lib/document-location";
import { GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { checkUpload, isUuid } from "@/lib/validation";
import { contentDisposition } from "@/lib/reports/http";
import { ensureNotDonor } from "@/lib/donor-access";
import { canManageProposal } from "../../proposal-input";
import { isProposalReadOnly } from "../../workflow";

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

    const documents = await db.query.proposalDocuments.findMany({
      where: eq(proposalDocuments.proposalId, id),
      with: {
        uploader: {
          columns: { id: true, firstName: true, lastName: true },
        },
      },
      orderBy: (docs, { desc }) => [desc(docs.createdAt)],
    });

    const documentsWithUrls = await Promise.all(
      documents.map(async (doc) => {
        let key = doc.url;
        if (R2_PUBLIC_URL && doc.url.startsWith(R2_PUBLIC_URL)) {
          key = doc.url.replace(`${R2_PUBLIC_URL}/`, "");
        } else if (doc.url.startsWith("/uploads/")) {
          key = doc.url.replace("/uploads/", "");
        }
        const command = new GetObjectCommand({ Bucket: R2_BUCKET, Key: key });
        const signedUrl = await getSignedUrl(r2Client, command, { expiresIn: 3600 });
        return { ...doc, url: signedUrl };
      })
    );

    return NextResponse.json({ documents: documentsWithUrls });
  } catch (error) {
    console.error("Error fetching proposal documents:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function POST(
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

    const proposal = await db.query.proposals.findFirst({
      where: eq(proposals.id, id),
      columns: { status: true, createdBy: true, projectId: true },
    });
    if (!proposal) {
      return NextResponse.json({ error: "Proposal not found" }, { status: 404 });
    }
    if (!(await canManageProposal(session.user, proposal))) {
      return NextResponse.json({ error: "You can't add documents to this proposal" }, { status: 403 });
    }
    if (isProposalReadOnly(proposal.status) && session.user.role !== "admin") {
      return NextResponse.json({ error: `This proposal is ${proposal.status} and can no longer be changed` }, { status: 409 });
    }

    const formData = await request.formData();
    const rawFile = formData.get("file");
    const file = rawFile instanceof File ? rawFile : null;
    const rawName = formData.get("name");
    const name = typeof rawName === "string" ? rawName.trim().slice(0, 255) : null;
    const rawLocationMetadata = formData.get("locationMetadata");
    const locationMetadata = parseDocumentLocationMetadata(
      typeof rawLocationMetadata === "string" ? rawLocationMetadata : null
    );

    if (!file) {
      return NextResponse.json({ error: "No file provided" }, { status: 400 });
    }

    if (rawLocationMetadata !== null && !locationMetadata) {
      return NextResponse.json({ error: "Invalid location metadata" }, { status: 400 });
    }

    const upload = checkUpload(file);
    if (!upload.ok) {
      return NextResponse.json({ error: upload.error }, { status: 400 });
    }

    const fileName = `${Date.now()}-${Math.random().toString(36).substring(7)}.${upload.extension}`;
    const key = `proposals/${id}/${fileName}`;

    const bytes = await file.arrayBuffer();
    const buffer = Buffer.from(bytes);

    await r2Client.send(
      new PutObjectCommand({
        Bucket: R2_BUCKET,
        Key: key,
        Body: buffer,
        ContentType: upload.contentType,
        ContentDisposition: contentDisposition(file.name.slice(0, 255)),
      })
    );

    const fileUrl = R2_PUBLIC_URL ? `${R2_PUBLIC_URL}/${key}` : `/uploads/${key}`;
    const [document] = await db
      .insert(proposalDocuments)
      .values({
        proposalId: id,
        name: name || file.name.slice(0, 255),
        type: upload.contentType,
        url: fileUrl,
        size: file.size,
        metadata: locationMetadata ? { location: locationMetadata } : null,
        uploadedBy: session.userId,
      })
      .returning();

    await logAuditEvent({
      actorUserId: session.userId,
      action: "create",
      entityType: "proposal_document",
      entityId: document.id,
      changes: { after: document },
      request,
    });

    return NextResponse.json({ document }, { status: 201 });
  } catch (error) {
    console.error("Error uploading proposal document:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
