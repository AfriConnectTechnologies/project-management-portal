import { NextRequest, NextResponse } from "next/server";
import { db, milestones, taskMilestones, tasks } from "@/db";
import { eq, inArray } from "drizzle-orm";
import { getSession } from "@/lib/auth";
import { canAccessProject, ensureEditAccess, ensureProjectManageAccess } from "@/lib/rbac";
import { isUuid, parseDateInput, parseText } from "@/lib/validation";
import { logAuditEvent } from "@/lib/audit";
import { buildDerivedTaskFields } from "@/lib/task-automation";

type MilestoneStatus = typeof milestones.$inferSelect.status;
const MILESTONE_STATUSES: ReadonlySet<string> = new Set<MilestoneStatus>(["pending", "in_progress", "completed", "cancelled"]);

export async function PUT(request: NextRequest, { params }: { params: Promise<{ milestoneId: string }> }) {
  try {
    const session = await getSession();
    const accessError = ensureEditAccess(session?.user);
    if (accessError) return accessError;
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { milestoneId } = await params;
    if (!isUuid(milestoneId)) {
      return NextResponse.json({ error: "Milestone not found" }, { status: 404 });
    }
    const body = await request.json().catch(() => null);
    const payload = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
    const existingMilestone = await db.query.milestones.findFirst({
      where: eq(milestones.id, milestoneId),
    });

    if (!existingMilestone || !(await canAccessProject(session.user, existingMilestone.projectId))) {
      return NextResponse.json({ error: "Milestone not found" }, { status: 404 });
    }
    const manageError = await ensureProjectManageAccess(session.user, existingMilestone.projectId);
    if (manageError) return manageError;

    const updateData: Partial<typeof milestones.$inferInsert> = {
      updatedAt: new Date(),
    };

    if (payload.title !== undefined) {
      const title = parseText(payload.title, 255);
      if (!title) {
        return NextResponse.json({ error: "Milestone title is required (max 255 characters)" }, { status: 400 });
      }
      updateData.title = title;
    }
    if (payload.description !== undefined) {
      const description = parseText(payload.description, 10000);
      if (description === undefined) {
        return NextResponse.json({ error: "Invalid description" }, { status: 400 });
      }
      updateData.description = description;
    }
    if (payload.dueDate !== undefined) {
      const dueDate = parseDateInput(payload.dueDate);
      if (dueDate === undefined) {
        return NextResponse.json({ error: "Invalid due date" }, { status: 400 });
      }
      updateData.dueDate = dueDate;
    }
    if (payload.order !== undefined) {
      if (!Number.isInteger(payload.order) || (payload.order as number) < 0 || (payload.order as number) > 100000) {
        return NextResponse.json({ error: "order must be a non-negative integer" }, { status: 400 });
      }
      updateData.order = payload.order as number;
    }
    if (payload.status !== undefined) {
      if (typeof payload.status !== "string" || !MILESTONE_STATUSES.has(payload.status)) {
        return NextResponse.json({ error: "Invalid milestone status" }, { status: 400 });
      }
      updateData.status = payload.status as MilestoneStatus;
      if (payload.status === "completed") {
        updateData.completedAt = existingMilestone.status === "completed" && existingMilestone.completedAt
          ? existingMilestone.completedAt
          : new Date();
      } else {
        updateData.completedAt = null;
      }
    }

    const updatedMilestone = await db.transaction(async (tx) => {
      const [milestone] = await tx
        .update(milestones)
        .set(updateData)
        .where(eq(milestones.id, milestoneId))
        .returning();

      if (!milestone) {
        return null;
      }

      const linkedTaskRows = await tx.query.taskMilestones.findMany({
        where: eq(taskMilestones.milestoneId, milestoneId),
        columns: { taskId: true },
      });
      const linkedTaskIds = [...new Set(linkedTaskRows.map((row) => row.taskId))];

      if (linkedTaskIds.length > 0) {
        const linkedTasks = await tx.query.tasks.findMany({
          where: inArray(tasks.id, linkedTaskIds),
          columns: { id: true, progress: true, completedAt: true },
          with: {
            taskMilestones: {
              with: {
                milestone: {
                  columns: { status: true },
                },
              },
            },
          },
        });

        for (const task of linkedTasks) {
          await tx
            .update(tasks)
            .set({
              ...buildDerivedTaskFields(
                task,
                task.taskMilestones.map((link) => link.milestone.status),
              ),
              updatedAt: new Date(),
            })
            .where(eq(tasks.id, task.id));
        }
      }

      return milestone;
    });

    if (!updatedMilestone) {
      return NextResponse.json({ error: "Milestone not found" }, { status: 404 });
    }

    await logAuditEvent({
      actorUserId: session.userId,
      action: "update",
      entityType: "milestone",
      entityId: milestoneId,
      changes: { before: existingMilestone, after: updatedMilestone },
      request,
    });

    return NextResponse.json({ milestone: updatedMilestone });
  } catch (error) {
    console.error("Error updating milestone:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest, { params }: { params: Promise<{ milestoneId: string }> }) {
  try {
    const session = await getSession();
    const accessError = ensureEditAccess(session?.user);
    if (accessError) return accessError;
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { milestoneId } = await params;
    if (!isUuid(milestoneId)) {
      return NextResponse.json({ error: "Milestone not found" }, { status: 404 });
    }
    const milestoneToDelete = await db.query.milestones.findFirst({
      where: eq(milestones.id, milestoneId),
      columns: { projectId: true },
    });
    if (!milestoneToDelete || !(await canAccessProject(session.user, milestoneToDelete.projectId))) {
      return NextResponse.json({ error: "Milestone not found" }, { status: 404 });
    }
    const manageError = await ensureProjectManageAccess(session.user, milestoneToDelete.projectId);
    if (manageError) return manageError;

    const deletedMilestone = await db.transaction(async (tx) => {
      const linkedTaskRows = await tx.query.taskMilestones.findMany({
        where: eq(taskMilestones.milestoneId, milestoneId),
        columns: { taskId: true },
      });
      const linkedTaskIds = [...new Set(linkedTaskRows.map((row) => row.taskId))];

      const [milestone] = await tx.delete(milestones).where(eq(milestones.id, milestoneId)).returning();

      if (!milestone) {
        return null;
      }

      if (linkedTaskIds.length > 0) {
        const linkedTasks = await tx.query.tasks.findMany({
          where: inArray(tasks.id, linkedTaskIds),
          columns: { id: true, progress: true, completedAt: true },
          with: {
            taskMilestones: {
              with: {
                milestone: {
                  columns: { status: true },
                },
              },
            },
          },
        });

        for (const task of linkedTasks) {
          await tx
            .update(tasks)
            .set({
              ...buildDerivedTaskFields(
                task,
                task.taskMilestones.map((link) => link.milestone.status),
              ),
              updatedAt: new Date(),
            })
            .where(eq(tasks.id, task.id));
        }
      }

      return milestone;
    });

    if (!deletedMilestone) {
      return NextResponse.json({ error: "Milestone not found" }, { status: 404 });
    }

    await logAuditEvent({
      actorUserId: session.userId,
      action: "delete",
      entityType: "milestone",
      entityId: milestoneId,
      changes: { before: deletedMilestone },
      request,
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Error deleting milestone:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
