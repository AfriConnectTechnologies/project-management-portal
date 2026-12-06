import { NextRequest, NextResponse } from "next/server";
import { db, taskDocuments, tasks } from "@/db";
import { and, eq } from "drizzle-orm";
import { getSession } from "@/lib/auth";
import { canAccessTask, ensureProjectManageAccess } from "@/lib/rbac";
import { isUuid } from "@/lib/validation";
import { logAuditEvent } from "@/lib/audit";
import { r2Client, R2_BUCKET } from "@/lib/storage";
import { DeleteObjectCommand } from "@aws-sdk/client-s3";

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; documentId: string }> }
) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { id, documentId } = await params;
    if (!isUuid(id) || !isUuid(documentId)) {
      return NextResponse.json({ error: "Document not found" }, { status: 404 });
    }

    const task = await db.query.tasks.findFirst({
      where: eq(tasks.id, id),
      columns: { projectId: true },
    });
    if (!task || !(await canAccessTask(session.user, id))) {
      return NextResponse.json({ error: "Document not found" }, { status: 404 });
    }

    const document = await db.query.taskDocuments.findFirst({
      where: and(eq(taskDocuments.id, documentId), eq(taskDocuments.taskId, id)),
    });
    if (!document) {
      return NextResponse.json({ error: "Document not found" }, { status: 404 });
    }

    const accessError = await ensureProjectManageAccess(session.user, task.projectId);
    if (accessError) return accessError;

    const key = document.url.includes("/uploads/")
      ? document.url.replace(/^\/uploads\//, "")
      : document.url.replace(/^https?:\/\/[^\/]+\//, "");

    try {
      await r2Client.send(new DeleteObjectCommand({ Bucket: R2_BUCKET, Key: key }));
    } catch (storageError) {
      console.error("Failed to delete task file from R2:", storageError);
      return NextResponse.json({ error: "Could not delete the file from storage. Try again." }, { status: 502 });
    }

    await db.delete(taskDocuments).where(eq(taskDocuments.id, documentId));

    await logAuditEvent({
      actorUserId: session.userId,
      action: "delete",
      entityType: "task_document",
      entityId: documentId,
      changes: { before: document },
      request,
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Error deleting task document:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
