import { NextRequest, NextResponse } from "next/server";
import { db, taskDocuments, tasks } from "@/db";
import { eq } from "drizzle-orm";
import { getSession } from "@/lib/auth";
import { canAccessTask, ensureProjectManageAccess } from "@/lib/rbac";
import { checkUpload, isUuid, parseText } from "@/lib/validation";
import { logAuditEvent } from "@/lib/audit";
import { r2Client, R2_BUCKET, R2_PUBLIC_URL } from "@/lib/storage";
import { parseDocumentLocationMetadata } from "@/lib/document-location";
import { PutObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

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
    if (!isUuid(id) || !(await canAccessTask(session.user, id))) {
      return NextResponse.json({ error: "Task not found" }, { status: 404 });
    }

    const documents = await db.query.taskDocuments.findMany({
      where: eq(taskDocuments.taskId, id),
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
    console.error("Error fetching documents:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { id } = await params;
    const task = isUuid(id)
      ? await db.query.tasks.findFirst({ where: eq(tasks.id, id), columns: { projectId: true } })
      : undefined;
    if (!task || !(await canAccessTask(session.user, id))) {
      return NextResponse.json({ error: "Task not found" }, { status: 404 });
    }
    const accessError = await ensureProjectManageAccess(session.user, task.projectId);
    if (accessError) return accessError;

    const formData = await request.formData();
    const rawFile = formData.get("file");
    const file = rawFile instanceof File ? rawFile : null;
    const name = parseText(formData.get("name"), 255);
    const rawLocationMetadata = formData.get("locationMetadata");
    const locationMetadata = parseDocumentLocationMetadata(
      typeof rawLocationMetadata === "string" ? rawLocationMetadata : null
    );

    if (!file) {
      return NextResponse.json({ error: "No file provided" }, { status: 400 });
    }

    if (
      rawLocationMetadata !== null
      && typeof rawLocationMetadata === "string"
      && rawLocationMetadata !== ""
      && !locationMetadata
    ) {
      return NextResponse.json({ error: "Invalid location metadata" }, { status: 400 });
    }

    const upload = checkUpload(file);
    if (!upload.ok) {
      return NextResponse.json({ error: upload.error }, { status: 400 });
    }
    if (name === undefined) {
      return NextResponse.json({ error: "Document name must be 255 characters or fewer" }, { status: 400 });
    }

    const fileName = `${Date.now()}-${Math.random().toString(36).substring(7)}.${upload.extension}`;
    const key = `tasks/${id}/${fileName}`;

    const bytes = await file.arrayBuffer();
    const buffer = Buffer.from(bytes);

    await r2Client.send(
      new PutObjectCommand({
        Bucket: R2_BUCKET,
        Key: key,
        Body: buffer,
        ContentType: upload.contentType,
      })
    );

    const fileUrl = R2_PUBLIC_URL ? `${R2_PUBLIC_URL}/${key}` : `/uploads/${key}`;

    const [document] = await db
      .insert(taskDocuments)
      .values({
        taskId: id,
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
      entityType: "task_document",
      entityId: document.id,
      changes: { after: document },
      request,
    });

    return NextResponse.json({ document }, { status: 201 });
  } catch (error) {
    console.error("Error uploading document:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
