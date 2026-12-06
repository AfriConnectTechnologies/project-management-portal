import { NextRequest, NextResponse } from "next/server";
import { db, donors, projects, milestones, projectMembers, projectDonors } from "@/db";
import { desc, inArray } from "drizzle-orm";
import { getSession } from "@/lib/auth";
import { ensureEditAccess, getAccessibleProjectIds } from "@/lib/rbac";
import { logAuditEvent } from "@/lib/audit";
import { isUuid, parseAmount, parseDateInput, parseText } from "@/lib/validation";
import { isEligibleProjectManager } from "@/lib/project-people";

export async function GET() {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const accessibleProjectIds = await getAccessibleProjectIds(session.user);
    if (accessibleProjectIds?.length === 0) {
      return NextResponse.json({ projects: [] });
    }

    const allProjects = await db.query.projects.findMany({
      where: accessibleProjectIds ? inArray(projects.id, accessibleProjectIds) : undefined,
      with: {
        manager: {
          columns: { id: true, firstName: true, lastName: true, email: true },
        },
        donor: {
          columns: { id: true, name: true, type: true },
        },
        projectDonors: {
          with: {
            donor: {
              columns: { id: true, name: true, type: true },
            },
          },
        },
        milestones: {
          columns: { id: true, title: true, status: true, dueDate: true },
        },
      },
      orderBy: [desc(projects.createdAt)],
    });

    return NextResponse.json({ projects: allProjects });
  } catch (error) {
    console.error("Error fetching projects:", error);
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
    const payload = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};

    const name = parseText(payload.name, 255);
    if (!name) {
      return NextResponse.json({ error: "Project name is required (max 255 characters)" }, { status: 400 });
    }
    const description = parseText(payload.description, 20000);
    if (description === undefined) {
      return NextResponse.json({ error: "Invalid description" }, { status: 400 });
    }

    let totalBudget = 0;
    if (payload.totalBudget !== undefined && payload.totalBudget !== null && payload.totalBudget !== "") {
      const parsedBudget = parseAmount(payload.totalBudget, { allowZero: true });
      if (parsedBudget === null) {
        return NextResponse.json({ error: "Total budget must be a whole amount between 0 and 2,000,000,000" }, { status: 400 });
      }
      totalBudget = parsedBudget;
    }

    const startDate = parseDateInput(payload.startDate);
    const endDate = parseDateInput(payload.endDate);
    if (startDate === undefined || endDate === undefined) {
      return NextResponse.json({ error: "Invalid start or end date" }, { status: 400 });
    }
    if (startDate && endDate && endDate.getTime() < startDate.getTime()) {
      return NextResponse.json({ error: "End date cannot be before the start date" }, { status: 400 });
    }

    const assignedManagerId = payload.managerId ? payload.managerId : session.userId;
    if (!(await isEligibleProjectManager(assignedManagerId))) {
      return NextResponse.json({ error: "Manager must be an active admin or project manager" }, { status: 400 });
    }

    const donorId = payload.donorId ? payload.donorId : null;
    const rawDonorIds = Array.isArray(payload.donorIds) && payload.donorIds.length > 0
      ? payload.donorIds
      : donorId ? [donorId] : [];
    if (donorId !== null && !isUuid(donorId as string)) {
      return NextResponse.json({ error: "Invalid donor" }, { status: 400 });
    }
    if (!rawDonorIds.every((value) => isUuid(value as string))) {
      return NextResponse.json({ error: "Invalid donor" }, { status: 400 });
    }
    const resolvedDonorIds = [...new Set(rawDonorIds as string[])];
    const donorIdsToCheck = [...new Set([...resolvedDonorIds, ...(donorId ? [donorId as string] : [])])];
    if (donorIdsToCheck.length > 0) {
      const existingDonors = await db.query.donors.findMany({
        where: inArray(donors.id, donorIdsToCheck),
        columns: { id: true },
      });
      if (existingDonors.length !== donorIdsToCheck.length) {
        return NextResponse.json({ error: "One or more donors do not exist" }, { status: 400 });
      }
    }

    const rawMilestones = Array.isArray(payload.milestones) ? payload.milestones : [];
    const parsedMilestones: { title: string; description: string | null; dueDate: Date | null }[] = [];
    for (const rawMilestone of rawMilestones) {
      const milestone = rawMilestone && typeof rawMilestone === "object" ? (rawMilestone as Record<string, unknown>) : {};
      const title = parseText(milestone.title, 255);
      const milestoneDescription = parseText(milestone.description, 10000);
      const dueDate = parseDateInput(milestone.dueDate);
      if (!title) {
        return NextResponse.json({ error: "Every milestone needs a title (max 255 characters)" }, { status: 400 });
      }
      if (milestoneDescription === undefined || dueDate === undefined) {
        return NextResponse.json({ error: `Milestone "${title}" has an invalid description or due date` }, { status: 400 });
      }
      parsedMilestones.push({ title, description: milestoneDescription, dueDate });
    }

    const { newProject, createdMilestones } = await db.transaction(async (tx) => {
      const [insertedProject] = await tx
        .insert(projects)
        .values({
          name,
          description,
          donorId: donorId as string | null,
          totalBudget,
          startDate,
          endDate,
          managerId: assignedManagerId as string,
        })
        .returning();

      if (resolvedDonorIds.length > 0) {
        await tx.insert(projectDonors).values(
          resolvedDonorIds.map((id) => ({
            projectId: insertedProject.id,
            donorId: id,
            status: "active" as const,
          }))
        );
      }

      const insertedMilestones = parsedMilestones.length > 0
        ? await tx.insert(milestones).values(
          parsedMilestones.map((milestone, index) => ({
            projectId: insertedProject.id,
            title: milestone.title,
            description: milestone.description,
            dueDate: milestone.dueDate,
            order: index,
          }))
        ).returning()
        : [];

      await tx.insert(projectMembers).values({
        projectId: insertedProject.id,
        userId: assignedManagerId as string,
        role: "manager",
      });

      return { newProject: insertedProject, createdMilestones: insertedMilestones };
    });

    await logAuditEvent({
      actorUserId: session.userId,
      action: "create",
      entityType: "project",
      entityId: newProject.id,
      changes: { after: newProject },
      request,
    });

    return NextResponse.json({ project: newProject, milestones: createdMilestones }, { status: 201 });
  } catch (error) {
    console.error("Error creating project:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
