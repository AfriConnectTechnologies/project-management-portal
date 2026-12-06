import { NextRequest, NextResponse } from "next/server";
import { db, milestones } from "@/db";
import { eq } from "drizzle-orm";
import { getSession } from "@/lib/auth";
import { canAccessProject, ensureProjectManageAccess } from "@/lib/rbac";
import { isUuid, parseDateInput, parseText } from "@/lib/validation";
import { logAuditEvent } from "@/lib/audit";

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { id } = await params;
    if (!isUuid(id) || !(await canAccessProject(session.user, id))) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }

    const projectMilestones = await db.query.milestones.findMany({
      where: eq(milestones.projectId, id),
      orderBy: (m, { asc }) => [asc(m.order)],
    });

    return NextResponse.json({ milestones: projectMilestones });
  } catch (error) {
    console.error("Error fetching milestones:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { id } = await params;
    if (!isUuid(id)) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }
    const accessError = await ensureProjectManageAccess(session.user, id);
    if (accessError) return accessError;

    const body = await request.json().catch(() => null);
    const payload = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
    const title = parseText(payload.title, 255);
    const description = parseText(payload.description, 10000);
    const dueDate = parseDateInput(payload.dueDate);
    const order = payload.order;

    if (title === undefined || title === null) {
      return NextResponse.json({ error: "Milestone title is required (max 255 characters)" }, { status: 400 });
    }
    if (description === undefined) {
      return NextResponse.json({ error: "Invalid description" }, { status: 400 });
    }
    if (dueDate === undefined) {
      return NextResponse.json({ error: "Invalid due date" }, { status: 400 });
    }
    if (order !== undefined && order !== null && (!Number.isInteger(order) || (order as number) < 0 || (order as number) > 100000)) {
      return NextResponse.json({ error: "order must be a non-negative integer" }, { status: 400 });
    }

    const existingMilestones = await db.query.milestones.findMany({
      where: eq(milestones.projectId, id),
    });

    const [milestone] = await db
      .insert(milestones)
      .values({
        projectId: id,
        title,
        description,
        dueDate,
        order: typeof order === "number" ? order : existingMilestones.length,
      })
      .returning();

    await logAuditEvent({
      actorUserId: session.userId,
      action: "create",
      entityType: "milestone",
      entityId: milestone.id,
      changes: { after: milestone },
      request,
    });

    return NextResponse.json({ milestone }, { status: 201 });
  } catch (error) {
    console.error("Error creating milestone:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
