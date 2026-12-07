import { NextRequest, NextResponse } from "next/server";
import { db, proposalTemplates } from "@/db";
import { eq } from "drizzle-orm";
import { getSession } from "@/lib/auth";
import { ensureEditAccess } from "@/lib/rbac";
import { logAuditEvent } from "@/lib/audit";
import { isUuid } from "@/lib/validation";
import { ensureNotDonor } from "@/lib/donor-access";
import { parseTemplateInput } from "../sections";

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
    if (!isUuid(id)) {
      return NextResponse.json({ error: "Template not found" }, { status: 404 });
    }
    const template = await db.query.proposalTemplates.findFirst({
      where: eq(proposalTemplates.id, id),
      with: {
        creator: {
          columns: { id: true, firstName: true, lastName: true, email: true },
        },
      },
    });

    if (!template) {
      return NextResponse.json({ error: "Template not found" }, { status: 404 });
    }

    return NextResponse.json({ template });
  } catch (error) {
    console.error("Error fetching proposal template:", error);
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
    if (!isUuid(id)) {
      return NextResponse.json({ error: "Template not found" }, { status: 404 });
    }
    const existingTemplate = await db.query.proposalTemplates.findFirst({
      where: eq(proposalTemplates.id, id),
    });

    if (!existingTemplate) {
      return NextResponse.json({ error: "Template not found" }, { status: 404 });
    }
    if (session.user.role !== "admin" && existingTemplate.createdBy !== session.userId) {
      return NextResponse.json({ error: "Only an admin or the template's creator can edit it" }, { status: 403 });
    }

    const parsed = parseTemplateInput(await request.json().catch(() => null), true);
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }

    const [template] = await db
      .update(proposalTemplates)
      .set({
        ...parsed.data,
        updatedAt: new Date(),
      })
      .where(eq(proposalTemplates.id, id))
      .returning();

    await logAuditEvent({
      actorUserId: session.userId,
      action: "update",
      entityType: "proposal_template",
      entityId: id,
      changes: { before: existingTemplate, after: template },
      request,
    });

    return NextResponse.json({ template });
  } catch (error) {
    console.error("Error updating proposal template:", error);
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
    if (!isUuid(id)) {
      return NextResponse.json({ error: "Template not found" }, { status: 404 });
    }
    const existingTemplate = await db.query.proposalTemplates.findFirst({
      where: eq(proposalTemplates.id, id),
      columns: { createdBy: true },
    });
    if (!existingTemplate) {
      return NextResponse.json({ error: "Template not found" }, { status: 404 });
    }
    if (session.user.role !== "admin" && existingTemplate.createdBy !== session.userId) {
      return NextResponse.json({ error: "Only an admin or the template's creator can delete it" }, { status: 403 });
    }

    const [deletedTemplate] = await db
      .delete(proposalTemplates)
      .where(eq(proposalTemplates.id, id))
      .returning();

    if (!deletedTemplate) {
      return NextResponse.json({ error: "Template not found" }, { status: 404 });
    }

    await logAuditEvent({
      actorUserId: session.userId,
      action: "delete",
      entityType: "proposal_template",
      entityId: id,
      changes: { before: deletedTemplate },
      request,
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Error deleting proposal template:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
