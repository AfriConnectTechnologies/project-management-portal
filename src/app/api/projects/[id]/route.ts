import { NextRequest, NextResponse } from "next/server";
import { budgetAllocations, db, disbursementLogs, donors, expenditures, procurementRequests, projects, projectMembers } from "@/db";
import { eq, and, sql } from "drizzle-orm";
import { getSession } from "@/lib/auth";
import { canAccessProject, ensureProjectManageAccess } from "@/lib/rbac";
import { isUuid, parseAmount, parseDateInput, parseText } from "@/lib/validation";
import { isEligibleProjectManager } from "@/lib/project-people";
import { logAuditEvent } from "@/lib/audit";
import { hasReportingTables, isMissingReportingTableError } from "@/lib/reports/schema-availability";

const PROJECT_STATUSES = new Set(["planning", "active", "on_hold", "completed", "cancelled"]);
const PROJECT_TASK_WITH = {
  assignee: {
    columns: { id: true, firstName: true, lastName: true, email: true },
  },
  creator: {
    columns: { id: true, firstName: true, lastName: true },
  },
  taskMilestones: {
    with: {
      milestone: {
        columns: { id: true, title: true, status: true },
      },
    },
  },
};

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

    const reportingTablesAvailable = await hasReportingTables();

    let project;
    try {
      project = reportingTablesAvailable
        ? await db.query.projects.findFirst({
            where: eq(projects.id, id),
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
                    columns: { id: true, name: true, type: true, email: true, contactPerson: true, isActive: true },
                  },
                },
              },
              milestones: {
                orderBy: (milestones, { asc }) => [asc(milestones.order)],
              },
              tasks: {
                with: PROJECT_TASK_WITH,
                orderBy: (tasks, { desc }) => [desc(tasks.createdAt)],
              },
              documents: {
                with: {
                  uploader: {
                    columns: { id: true, firstName: true, lastName: true },
                  },
                },
              },
              budgetAllocations: {
                with: {
                  assignee: {
                    columns: { id: true, firstName: true, lastName: true, email: true },
                  },
                  task: {
                    columns: { id: true, title: true, status: true },
                  },
                },
                orderBy: (budgetAllocations, { desc }) => [desc(budgetAllocations.plannedAmount)],
              },
              members: {
                with: {
                  user: {
                    columns: { id: true, firstName: true, lastName: true, email: true },
                  },
                },
              },
              reportingProfile: true,
            },
          })
        : await db.query.projects.findFirst({
            where: eq(projects.id, id),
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
                    columns: { id: true, name: true, type: true, email: true, contactPerson: true, isActive: true },
                  },
                },
              },
              milestones: {
                orderBy: (milestones, { asc }) => [asc(milestones.order)],
              },
              tasks: {
                with: PROJECT_TASK_WITH,
                orderBy: (tasks, { desc }) => [desc(tasks.createdAt)],
              },
              documents: {
                with: {
                  uploader: {
                    columns: { id: true, firstName: true, lastName: true },
                  },
                },
              },
              budgetAllocations: {
                with: {
                  assignee: {
                    columns: { id: true, firstName: true, lastName: true, email: true },
                  },
                  task: {
                    columns: { id: true, title: true, status: true },
                  },
                },
                orderBy: (budgetAllocations, { desc }) => [desc(budgetAllocations.plannedAmount)],
              },
              members: {
                with: {
                  user: {
                    columns: { id: true, firstName: true, lastName: true, email: true },
                  },
                },
              },
            },
          });
    } catch (error) {
      if (!isMissingReportingTableError(error)) throw error;
      project = await db.query.projects.findFirst({
        where: eq(projects.id, id),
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
                columns: { id: true, name: true, type: true, email: true, contactPerson: true, isActive: true },
              },
            },
          },
          milestones: {
            orderBy: (milestones, { asc }) => [asc(milestones.order)],
          },
          tasks: {
            with: PROJECT_TASK_WITH,
            orderBy: (tasks, { desc }) => [desc(tasks.createdAt)],
          },
          documents: {
            with: {
              uploader: {
                columns: { id: true, firstName: true, lastName: true },
              },
            },
          },
          budgetAllocations: {
            with: {
              assignee: {
                columns: { id: true, firstName: true, lastName: true, email: true },
              },
              task: {
                columns: { id: true, title: true, status: true },
              },
            },
            orderBy: (budgetAllocations, { desc }) => [desc(budgetAllocations.plannedAmount)],
          },
          members: {
            with: {
              user: {
                columns: { id: true, firstName: true, lastName: true, email: true },
              },
            },
          },
        },
      });
    }

    if (!project) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }

    return NextResponse.json({
      project: "reportingProfile" in project ? project : { ...project, reportingProfile: null },
    });
  } catch (error) {
    console.error("Error fetching project:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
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
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }
    const payload =
      body && typeof body === "object" && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {};
    const existingProject = await db.query.projects.findFirst({
      where: eq(projects.id, id),
    });

    if (!existingProject) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }

    const updateData: Record<string, unknown> = {
      updatedAt: new Date(),
    };

    if (payload.name !== undefined) {
      const name = parseText(payload.name, 255);
      if (!name) {
        return NextResponse.json({ error: "Project name is required (max 255 characters)" }, { status: 400 });
      }
      updateData.name = name;
    }
    if (payload.description !== undefined) {
      const description = parseText(payload.description, 20000);
      if (description === undefined) {
        return NextResponse.json({ error: "Invalid description" }, { status: 400 });
      }
      updateData.description = description;
    }
    if (payload.status !== undefined) {
      if (typeof payload.status !== "string" || !PROJECT_STATUSES.has(payload.status)) {
        return NextResponse.json({ error: "Invalid project status" }, { status: 400 });
      }
      updateData.status = payload.status;
    }
    if (payload.donorId !== undefined) {
      if (payload.donorId !== null && payload.donorId !== "") {
        const donor = isUuid(payload.donorId as string)
          ? await db.query.donors.findFirst({ where: eq(donors.id, payload.donorId as string), columns: { id: true } })
          : undefined;
        if (!donor) {
          return NextResponse.json({ error: "Donor not found" }, { status: 400 });
        }
        updateData.donorId = donor.id;
      } else {
        updateData.donorId = null;
      }
    }
    if (payload.managerId !== undefined && payload.managerId !== null && payload.managerId !== existingProject.managerId) {
      if (session.user.role !== "admin") {
        return NextResponse.json({ error: "Only an admin can change the project manager" }, { status: 403 });
      }
      if (!(await isEligibleProjectManager(payload.managerId))) {
        return NextResponse.json({ error: "Manager must be an active admin or project manager" }, { status: 400 });
      }
      updateData.managerId = payload.managerId;
    }
    if (payload.totalBudget !== undefined) {
      const totalBudget = payload.totalBudget === null || payload.totalBudget === ""
        ? 0
        : parseAmount(payload.totalBudget, { allowZero: true });
      if (totalBudget === null) {
        return NextResponse.json({ error: "Total budget must be a whole amount between 0 and 2,000,000,000" }, { status: 400 });
      }
      if (totalBudget > 0) {
        const [allocated] = await db
          .select({ total: sql<number>`coalesce(sum(${budgetAllocations.plannedAmount}), 0)::bigint` })
          .from(budgetAllocations)
          .where(eq(budgetAllocations.projectId, id));
        const allocatedTotal = Number(allocated?.total ?? 0);
        if (totalBudget < allocatedTotal) {
          return NextResponse.json(
            { error: `Total budget can't be lower than the ${allocatedTotal.toLocaleString("en-US")} already allocated to budget lines` },
            { status: 400 }
          );
        }
      }
      updateData.totalBudget = totalBudget;
    }
    if (payload.startDate !== undefined) {
      const startDate = parseDateInput(payload.startDate);
      if (startDate === undefined) {
        return NextResponse.json({ error: "Invalid start date" }, { status: 400 });
      }
      updateData.startDate = startDate;
    }
    if (payload.endDate !== undefined) {
      const endDate = parseDateInput(payload.endDate);
      if (endDate === undefined) {
        return NextResponse.json({ error: "Invalid end date" }, { status: 400 });
      }
      updateData.endDate = endDate;
    }
    const effectiveStart = (updateData.startDate !== undefined ? updateData.startDate : existingProject.startDate) as Date | null;
    const effectiveEnd = (updateData.endDate !== undefined ? updateData.endDate : existingProject.endDate) as Date | null;
    if (effectiveStart && effectiveEnd && effectiveEnd.getTime() < effectiveStart.getTime()) {
      return NextResponse.json({ error: "End date cannot be before the start date" }, { status: 400 });
    }

    const managerId = typeof updateData.managerId === "string" ? updateData.managerId : null;
    const updatedProject = await db.transaction(async (tx) => {
      const [project] = await tx
        .update(projects)
        .set(updateData)
        .where(eq(projects.id, id))
        .returning();

      if (!project) {
        return null;
      }

      if (managerId && managerId !== existingProject.managerId) {
        await tx
          .delete(projectMembers)
          .where(
            and(
              eq(projectMembers.projectId, id),
              eq(projectMembers.role, "manager")
            )
          );
        await tx.insert(projectMembers).values({
          projectId: id,
          userId: managerId,
          role: "manager",
        });
      }

      return project;
    });

    if (!updatedProject) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }

    await logAuditEvent({
      actorUserId: session.userId,
      action: "update",
      entityType: "project",
      entityId: id,
      changes: { before: existingProject, after: updatedProject },
      request,
    });

    return NextResponse.json({ project: updatedProject });
  } catch (error) {
    console.error("Error updating project:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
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

    const [expenditure, disbursement, procurementRequest] = await Promise.all([
      db.query.expenditures.findFirst({ where: eq(expenditures.projectId, id), columns: { id: true } }),
      db.query.disbursementLogs.findFirst({ where: eq(disbursementLogs.projectId, id), columns: { id: true } }),
      db.query.procurementRequests.findFirst({ where: eq(procurementRequests.projectId, id), columns: { id: true } }),
    ]);
    if (expenditure || disbursement || procurementRequest) {
      return NextResponse.json(
        { error: "This project has financial records; set its status to cancelled instead." },
        { status: 409 }
      );
    }

    const [deletedProject] = await db.delete(projects).where(eq(projects.id, id)).returning();

    if (!deletedProject) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }

    await logAuditEvent({
      actorUserId: session.userId,
      action: "delete",
      entityType: "project",
      entityId: id,
      changes: { before: deletedProject },
      request,
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Error deleting project:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
