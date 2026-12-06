import { NextResponse } from "next/server";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { ProfileRole, SessionUser } from "@/lib/auth";
import { db, procurementRequests, projectDonors, projectMembers, projects, proposals, tasks } from "@/db";

const EDIT_ROLES: ReadonlySet<ProfileRole> = new Set(["admin", "project_manager"]);

export function canEditData(role: ProfileRole): boolean {
  return EDIT_ROLES.has(role);
}

export function ensureEditAccess(user: SessionUser | null | undefined): NextResponse | null {
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  if (!canEditData(user.role)) {
    return NextResponse.json({ error: "Forbidden: insufficient role permissions" }, { status: 403 });
  }

  return null;
}

export async function getAccessibleProjectIds(user: SessionUser): Promise<string[] | null> {
  if (user.role === "admin") {
    return null;
  }

  const [managedProjects, memberProjects, assignedTaskProjects] = await Promise.all([
    db.query.projects.findMany({
      where: eq(projects.managerId, user.id),
      columns: { id: true },
    }),
    db.query.projectMembers.findMany({
      where: eq(projectMembers.userId, user.id),
      columns: { projectId: true },
    }),
    db.query.tasks.findMany({
      where: eq(tasks.assignedTo, user.id),
      columns: { projectId: true },
    }),
  ]);

  return Array.from(new Set([
    ...managedProjects.map((project) => project.id),
    ...memberProjects.map((membership) => membership.projectId),
    ...assignedTaskProjects.map((task) => task.projectId),
  ]));
}

export async function canAccessProject(user: SessionUser, projectId: string): Promise<boolean> {
  const accessibleProjectIds = await getAccessibleProjectIds(user);
  return accessibleProjectIds === null || accessibleProjectIds.includes(projectId);
}

// Members and task assignees can read a project; only its manager (or an admin) may change it.
export async function getManageableProjectIds(user: SessionUser): Promise<string[] | null> {
  if (user.role === "admin") {
    return null;
  }
  if (user.role !== "project_manager") {
    return [];
  }

  const managedProjects = await db.query.projects.findMany({
    where: eq(projects.managerId, user.id),
    columns: { id: true },
  });
  return managedProjects.map((project) => project.id);
}

export async function canManageProject(user: SessionUser, projectId: string): Promise<boolean> {
  const manageableProjectIds = await getManageableProjectIds(user);
  return manageableProjectIds === null || manageableProjectIds.includes(projectId);
}

export async function ensureProjectManageAccess(
  user: SessionUser | null | undefined,
  projectId: string
): Promise<NextResponse | null> {
  const accessError = ensureEditAccess(user);
  if (accessError || !user) return accessError;

  if (!(await canAccessProject(user, projectId))) {
    return NextResponse.json({ error: "Project not found" }, { status: 404 });
  }
  if (!(await canManageProject(user, projectId))) {
    return NextResponse.json({ error: "Only the project's manager can change it" }, { status: 403 });
  }
  return null;
}

export async function canAccessTask(user: SessionUser, taskId: string): Promise<boolean> {
  if (user.role === "admin") {
    return true;
  }

  const task = await db.query.tasks.findFirst({
    where: eq(tasks.id, taskId),
    columns: { projectId: true },
  });

  if (!task) {
    return false;
  }

  return canAccessProject(user, task.projectId);
}

export async function getAccessibleProcurementRequestIds(user: SessionUser): Promise<string[] | null> {
  if (user.role === "admin") {
    return null;
  }

  // A requester keeps access only to requests that are not tied to a project; project-bound
  // requests follow project access so removing someone from a project also revokes control.
  const accessibleProjectIds = await getAccessibleProjectIds(user);
  const [projectRequests, ownUnassignedRequests] = await Promise.all([
    accessibleProjectIds && accessibleProjectIds.length > 0
      ? db.query.procurementRequests.findMany({
          where: inArray(procurementRequests.projectId, accessibleProjectIds),
          columns: { id: true },
        })
      : Promise.resolve([]),
    db.query.procurementRequests.findMany({
      where: and(eq(procurementRequests.requesterId, user.id), isNull(procurementRequests.projectId)),
      columns: { id: true },
    }),
  ]);

  return Array.from(new Set([
    ...projectRequests.map((request) => request.id),
    ...ownUnassignedRequests.map((request) => request.id),
  ]));
}

export async function canAccessProcurementRequest(
  user: SessionUser,
  procurementRequestId: string
): Promise<boolean> {
  const accessibleProcurementRequestIds = await getAccessibleProcurementRequestIds(user);
  return accessibleProcurementRequestIds === null
    || accessibleProcurementRequestIds.includes(procurementRequestId);
}

export async function getAccessibleProposalIds(user: SessionUser): Promise<string[] | null> {
  if (user.role === "admin") {
    return null;
  }

  const accessibleProjectIds = await getAccessibleProjectIds(user);
  const [projectProposalRows, ownProposalRows] = await Promise.all([
    accessibleProjectIds && accessibleProjectIds.length > 0
      ? db.query.proposals.findMany({
          where: inArray(proposals.projectId, accessibleProjectIds),
          columns: { id: true },
        })
      : Promise.resolve([]),
    db.query.proposals.findMany({
      where: eq(proposals.createdBy, user.id),
      columns: { id: true },
    }),
  ]);

  return Array.from(new Set([
    ...projectProposalRows.map((proposal) => proposal.id),
    ...ownProposalRows.map((proposal) => proposal.id),
  ]));
}

export async function canAccessProposal(user: SessionUser, proposalId: string): Promise<boolean> {
  const accessibleProposalIds = await getAccessibleProposalIds(user);
  return accessibleProposalIds === null || accessibleProposalIds.includes(proposalId);
}

export async function getAccessibleDonorIds(user: SessionUser): Promise<string[] | null> {
  // The donor list is the ministry's shared directory: project managers need all of it to link donors.
  if (user.role === "admin" || user.role === "project_manager") {
    return null;
  }

  const accessibleProjectIds = await getAccessibleProjectIds(user);
  const [projectRows, linkedDonors, projectProposalRows, ownProposalRows] = await Promise.all([
    accessibleProjectIds && accessibleProjectIds.length > 0
      ? db.query.projects.findMany({
          where: inArray(projects.id, accessibleProjectIds),
          columns: { donorId: true },
        })
      : Promise.resolve([]),
    accessibleProjectIds && accessibleProjectIds.length > 0
      ? db.query.projectDonors.findMany({
          where: inArray(projectDonors.projectId, accessibleProjectIds),
          columns: { donorId: true },
        })
      : Promise.resolve([]),
    accessibleProjectIds && accessibleProjectIds.length > 0
      ? db.query.proposals.findMany({
          where: inArray(proposals.projectId, accessibleProjectIds),
          columns: { donorId: true },
        })
      : Promise.resolve([]),
    db.query.proposals.findMany({
      where: eq(proposals.createdBy, user.id),
      columns: { donorId: true },
    }),
  ]);

  return Array.from(new Set([
    ...projectRows.map((project) => project.donorId).filter((donorId): donorId is string => Boolean(donorId)),
    ...linkedDonors.map((link) => link.donorId),
    ...projectProposalRows.map((proposal) => proposal.donorId).filter((donorId): donorId is string => Boolean(donorId)),
    ...ownProposalRows.map((proposal) => proposal.donorId).filter((donorId): donorId is string => Boolean(donorId)),
  ]));
}

export async function canAccessDonor(user: SessionUser, donorId: string): Promise<boolean> {
  const accessibleDonorIds = await getAccessibleDonorIds(user);
  return accessibleDonorIds === null || accessibleDonorIds.includes(donorId);
}

// A shared donor can only be changed by an admin; a project manager may change a donor only while
// every project it funds is one they manage, so one PM cannot rename or delete another PM's donor.
export async function canManageDonor(user: SessionUser, donorId: string): Promise<boolean> {
  if (user.role === "admin") {
    return true;
  }
  if (user.role !== "project_manager") {
    return false;
  }

  const [manageableProjectIds, directProjects, linkedProjects, donorProposals] = await Promise.all([
    getManageableProjectIds(user),
    db.query.projects.findMany({ where: eq(projects.donorId, donorId), columns: { id: true } }),
    db.query.projectDonors.findMany({ where: eq(projectDonors.donorId, donorId), columns: { projectId: true } }),
    db.query.proposals.findMany({ where: eq(proposals.donorId, donorId), columns: { projectId: true, createdBy: true } }),
  ]);
  if (manageableProjectIds === null) {
    return true;
  }

  const fundedProjectIds = [
    ...directProjects.map((project) => project.id),
    ...linkedProjects.map((link) => link.projectId),
  ];
  const proposalsAreOwn = donorProposals.every((proposal) =>
    proposal.projectId ? manageableProjectIds.includes(proposal.projectId) : proposal.createdBy === user.id
  );
  return proposalsAreOwn && fundedProjectIds.every((projectId) => manageableProjectIds.includes(projectId));
}
