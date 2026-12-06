import { NextRequest, NextResponse } from "next/server";
import { db, milestones, taskMilestones, tasks } from "@/db";
import { and, eq, inArray } from "drizzle-orm";
import { getSession } from "@/lib/auth";
import { canAccessTask, canManageProject, ensureEditAccess, ensureProjectManageAccess } from "@/lib/rbac";
import { isUuid, parseDateInput, parseText } from "@/lib/validation";
import { isEligibleAssignee } from "@/lib/project-people";
import { logAuditEvent } from "@/lib/audit";
import { createNotification } from "@/lib/notifications";
import { buildDerivedTaskFields, normalizeMilestoneIds } from "@/lib/task-automation";

const ASSIGNEE_MUTABLE_FIELDS: ReadonlySet<string> = new Set(["progress", "status"]);
const TASK_STATUSES: ReadonlySet<string> = new Set(["pending", "in_progress", "completed"]);
const TASK_PRIORITIES: ReadonlySet<string> = new Set(["low", "medium", "high", "urgent"]);
const TASK_WITH_RELATIONS = {
  assignee: {
    columns: { id: true, firstName: true, lastName: true, email: true },
  },
  creator: {
    columns: { id: true, firstName: true, lastName: true },
  },
  project: {
    columns: { id: true, name: true },
  },
  documents: {
    with: {
      uploader: {
        columns: { id: true, firstName: true, lastName: true },
      },
    },
  },
  taskMilestones: {
    with: {
      milestone: {
        columns: { id: true, title: true, status: true },
      },
    },
  },
} as const;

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

    const task = await db.query.tasks.findFirst({
      where: eq(tasks.id, id),
      with: TASK_WITH_RELATIONS,
    });

    if (!task) {
      return NextResponse.json({ error: "Task not found" }, { status: 404 });
    }

    return NextResponse.json({ task });
  } catch (error) {
    console.error("Error fetching task:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function PUT(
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

    const body = await request.json().catch(() => null);
    const payload =
      body && typeof body === "object" && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {};
    const existingTask = await db.query.tasks.findFirst({
      where: eq(tasks.id, id),
      with: {
        taskMilestones: {
          with: {
            milestone: {
              columns: { id: true, status: true },
            },
          },
        },
      },
    });

    if (!existingTask) {
      return NextResponse.json({ error: "Task not found" }, { status: 404 });
    }

    const canManage = !ensureEditAccess(session.user) && await canManageProject(session.user, existingTask.projectId);
    if (!canManage) {
      const isAssignee = existingTask.assignedTo === session.user.id;
      const keys = Object.keys(payload);
      if (!isAssignee || keys.length === 0 || !keys.every((key) => ASSIGNEE_MUTABLE_FIELDS.has(key))) {
        return NextResponse.json(
          { error: isAssignee ? "You can only update the progress and status of tasks assigned to you" : "Forbidden" },
          { status: 403 }
        );
      }
    }

    if (Object.prototype.hasOwnProperty.call(payload, "completedAt")) {
      return NextResponse.json({ error: "completedAt cannot be set directly" }, { status: 400 });
    }

    const nextProjectId =
      typeof payload.projectId === "string" && payload.projectId
        ? payload.projectId
        : existingTask.projectId;

    if (nextProjectId !== existingTask.projectId) {
      if (!isUuid(nextProjectId)) {
        return NextResponse.json({ error: "Project not found" }, { status: 404 });
      }
      if (existingTask.budgetAllocationId) {
        return NextResponse.json(
          { error: "This task belongs to a budget line and cannot be moved to another project" },
          { status: 400 }
        );
      }
      const targetAccessError = await ensureProjectManageAccess(session.user, nextProjectId);
      if (targetAccessError) return targetAccessError;
    }

    const milestoneIdsProvided = Object.prototype.hasOwnProperty.call(payload, "milestoneIds");
    const milestoneIds = milestoneIdsProvided ? normalizeMilestoneIds(payload.milestoneIds) : null;

    if (milestoneIdsProvided && (milestoneIds === null || milestoneIds.length === 0)) {
      return NextResponse.json({ error: "At least one milestone must be linked" }, { status: 400 });
    }
    if (milestoneIds && !milestoneIds.every((milestoneId) => isUuid(milestoneId))) {
      return NextResponse.json({ error: "Milestones must belong to the selected project" }, { status: 400 });
    }

    if (nextProjectId !== existingTask.projectId && !milestoneIdsProvided) {
      return NextResponse.json(
        { error: "Select milestones from the new project before moving this task" },
        { status: 400 },
      );
    }

    let linkedMilestones = existingTask.taskMilestones.map((link) => link.milestone);

    if (milestoneIdsProvided && milestoneIds) {
      linkedMilestones = await db.query.milestones.findMany({
        where: and(
          eq(milestones.projectId, nextProjectId),
          inArray(milestones.id, milestoneIds),
        ),
        columns: { id: true, status: true },
      });

      if (linkedMilestones.length !== milestoneIds.length) {
        return NextResponse.json({ error: "Milestones must belong to the selected project" }, { status: 400 });
      }
    }

    const shouldDeriveStatus = milestoneIdsProvided || existingTask.taskMilestones.length > 0;

    const updateData: Record<string, unknown> = {
      updatedAt: new Date(),
    };

    if (payload.progress !== undefined) {
      if (typeof payload.progress !== "number" || !Number.isFinite(payload.progress)) {
        return NextResponse.json({ error: "Progress must be a number from 0 to 100" }, { status: 400 });
      }
      updateData.progress = Math.min(100, Math.max(0, Math.round(payload.progress)));
    }

    if (payload.status !== undefined && payload.status !== existingTask.status) {
      if (typeof payload.status !== "string" || !TASK_STATUSES.has(payload.status)) {
        return NextResponse.json({ error: "Invalid task status" }, { status: 400 });
      }
      if (shouldDeriveStatus) {
        return NextResponse.json({ error: "Task status is derived from linked milestones" }, { status: 400 });
      }
      updateData.status = payload.status;
      if (payload.status === "completed") {
        updateData.progress = 100;
        updateData.completedAt = new Date();
      } else {
        updateData.completedAt = null;
        if ((updateData.progress ?? existingTask.progress) === 100) {
          updateData.progress = 95;
        }
      }
    }

    if (canManage) {
      if (payload.title !== undefined) {
        const title = parseText(payload.title, 255);
        if (!title) {
          return NextResponse.json({ error: "Task title is required (max 255 characters)" }, { status: 400 });
        }
        updateData.title = title;
      }
      if (payload.description !== undefined) {
        const description = parseText(payload.description, 20000);
        if (description === undefined) {
          return NextResponse.json({ error: "Invalid description" }, { status: 400 });
        }
        updateData.description = description;
      }
      if (nextProjectId !== existingTask.projectId) {
        updateData.projectId = nextProjectId;
      }
      if (payload.priority !== undefined) {
        if (typeof payload.priority !== "string" || !TASK_PRIORITIES.has(payload.priority)) {
          return NextResponse.json({ error: "Priority must be low, medium, high or urgent" }, { status: 400 });
        }
        updateData.priority = payload.priority;
      }
      if (payload.dueDate !== undefined) {
        const dueDate = parseDateInput(payload.dueDate);
        if (dueDate === undefined) {
          return NextResponse.json({ error: "Invalid due date" }, { status: 400 });
        }
        updateData.dueDate = dueDate;
      }
      if (payload.assignedTo === null || payload.assignedTo === "") {
        updateData.assignedTo = null;
      } else if (payload.assignedTo !== undefined) {
        if (typeof payload.assignedTo !== "string") {
          return NextResponse.json({ error: "Invalid assignee" }, { status: 400 });
        }
        if (payload.assignedTo !== existingTask.assignedTo && !(await isEligibleAssignee(payload.assignedTo))) {
          return NextResponse.json({ error: "Assignee must be an active staff user (not a donor)" }, { status: 400 });
        }
        updateData.assignedTo = payload.assignedTo;
      }
    }

    const progressSnapshot = {
      progress:
        typeof updateData.progress === "number"
          ? updateData.progress
          : existingTask.progress,
      completedAt: existingTask.completedAt,
    };

    if (shouldDeriveStatus) {
      Object.assign(
        updateData,
        buildDerivedTaskFields(
          progressSnapshot,
          linkedMilestones.map((milestone) => milestone.status),
        ),
      );
    }

    const updatedTask = await db.transaction(async (tx) => {
      if (milestoneIdsProvided) {
        await tx.delete(taskMilestones).where(eq(taskMilestones.taskId, id));
      }

      const [task] = await tx
        .update(tasks)
        .set(updateData)
        .where(eq(tasks.id, id))
        .returning();

      if (!task) {
        return null;
      }

      if (milestoneIdsProvided && milestoneIds) {
        await tx.insert(taskMilestones).values(
          milestoneIds.map((milestoneId) => ({
            taskId: id,
            milestoneId,
          })),
        );
      }

      return task;
    });

    if (!updatedTask) {
      return NextResponse.json({ error: "Task not found" }, { status: 404 });
    }

    const taskWithRelations = await db.query.tasks.findFirst({
      where: eq(tasks.id, updatedTask.id),
      with: TASK_WITH_RELATIONS,
    });

    await logAuditEvent({
      actorUserId: session.userId,
      action: "update",
      entityType: "task",
      entityId: id,
      changes: { before: existingTask, after: taskWithRelations ?? updatedTask },
      request,
    });

    // Notify new assignee if assignment changed (best-effort)
    if (
      typeof updateData.assignedTo === "string"
      && updateData.assignedTo
      && updateData.assignedTo !== existingTask.assignedTo
      && updateData.assignedTo !== session.userId
    ) {
      try {
        await createNotification({
          userId: updateData.assignedTo,
          type: "task_assigned",
          title: "Task reassigned to you",
          message: `You have been assigned "${updatedTask.title}".`,
          entityType: "task",
          entityId: id,
          sendEmail: true,
        });
      } catch (notifError) {
        console.error(
          `Failed to notify assignee ${updateData.assignedTo} for task ${updatedTask.id} ("${updatedTask.title}"):`,
          notifError,
        );
      }
    }

    return NextResponse.json({ task: taskWithRelations });
  } catch (error) {
    console.error("Error updating task:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { id } = await params;
    const taskToDelete = isUuid(id)
      ? await db.query.tasks.findFirst({ where: eq(tasks.id, id), columns: { projectId: true } })
      : undefined;
    if (!taskToDelete || !(await canAccessTask(session.user, id))) {
      return NextResponse.json({ error: "Task not found" }, { status: 404 });
    }
    const accessError = await ensureProjectManageAccess(session.user, taskToDelete.projectId);
    if (accessError) return accessError;

    const [deletedTask] = await db.delete(tasks).where(eq(tasks.id, id)).returning();

    if (!deletedTask) {
      return NextResponse.json({ error: "Task not found" }, { status: 404 });
    }

    await logAuditEvent({
      actorUserId: session.userId,
      action: "delete",
      entityType: "task",
      entityId: id,
      changes: { before: deletedTask },
      request,
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Error deleting task:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
