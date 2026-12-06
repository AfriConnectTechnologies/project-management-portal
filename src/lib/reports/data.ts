import "server-only";
import { db } from "@/db";
import {
  projects,
  milestones,
  tasks,
  budgetAllocations,
  expenditures,
  disbursementLogs,
  donors,
  projectDonors,
} from "@/db/schema";
import { eq, desc, asc, and, inArray, type AnyColumn, type SQL } from "drizzle-orm";
import { resolvePlannedBudget, toPercent } from "./metrics";

// ---------- Project Summary ----------

export type ProjectSummaryData = {
  project: {
    id: string;
    name: string;
    description: string | null;
    status: string;
    totalBudget: number | null;
    startDate: Date | null;
    endDate: Date | null;
  };
  manager: { firstName: string; lastName: string; email: string } | null;
  milestones: {
    title: string;
    status: string;
    dueDate: Date | null;
    completedAt: Date | null;
  }[];
  tasks: {
    title: string;
    status: string;
    priority: string;
    progress: number;
    dueDate: Date | null;
    assignee: { firstName: string; lastName: string } | null;
  }[];
  members: {
    role: string;
    user: { firstName: string; lastName: string; email: string };
  }[];
  generatedAt: Date;
};

export async function getProjectSummaryData(projectId: string): Promise<ProjectSummaryData | null> {
  const project = await db.query.projects.findFirst({
    where: eq(projects.id, projectId),
    with: {
      manager: {
        columns: { firstName: true, lastName: true, email: true },
      },
      milestones: {
        columns: { title: true, status: true, dueDate: true, completedAt: true },
        orderBy: [asc(milestones.order), asc(milestones.createdAt)],
      },
      tasks: {
        columns: { title: true, status: true, priority: true, progress: true, dueDate: true },
        with: {
          assignee: {
            columns: { firstName: true, lastName: true },
          },
        },
        orderBy: [desc(tasks.createdAt)],
      },
      members: {
        columns: { role: true },
        with: {
          user: {
            columns: { firstName: true, lastName: true, email: true },
          },
        },
      },
    },
  });

  if (!project) return null;

  return {
    project: {
      id: project.id,
      name: project.name,
      description: project.description,
      status: project.status,
      totalBudget: project.totalBudget,
      startDate: project.startDate,
      endDate: project.endDate,
    },
    manager: project.manager,
    milestones: project.milestones,
    tasks: project.tasks,
    members: project.members,
    generatedAt: new Date(),
  };
}

function sumByProject<T extends { projectId: string; amount: number }>(rows: T[]): Map<string, number> {
  const totals = new Map<string, number>();
  for (const row of rows) {
    totals.set(row.projectId, (totals.get(row.projectId) ?? 0) + row.amount);
  }
  return totals;
}

function physicalPerformanceOf(projectTasks: { progress: number | null }[]): number {
  if (projectTasks.length === 0) return 0;
  const totalProgress = projectTasks.reduce((sum, task) => sum + (task.progress ?? 0), 0);
  return Math.round(totalProgress / projectTasks.length);
}

function withinProjects(
  column: AnyColumn,
  projectIds: string[] | null,
): SQL | undefined {
  return projectIds === null ? undefined : inArray(column, projectIds);
}

// ---------- Financial Report ----------

export type FinancialProjectRow = {
  projectId: string;
  projectName: string;
  totalBudget: number;
  allocatedAmount: number;
  plannedBudget: number;
  spentAmount: number;
  disbursedAmount: number;
  receivedAmount: number;
  totalTasks: number;
  completedTasks: number;
  physicalPerformance: number;
  financialPerformance: number;
  variance: number;
  status: "aligned" | "overspending_risk" | "under_spending";
};

export type FinancialReportData = {
  rows: FinancialProjectRow[];
  totals: {
    plannedBudget: number;
    allocatedAmount: number;
    spentAmount: number;
    disbursedAmount: number;
    receivedAmount: number;
    totalTasks: number;
    completedTasks: number;
    physicalPerformance: number;
    financialPerformance: number;
  };
  budgetLines: {
    activityName: string;
    plannedAmount: number;
    projectName: string;
  }[];
  expenditures: {
    activityName: string | null;
    amount: number;
    expenditureDate: Date;
    projectName: string;
  }[];
  generatedAt: Date;
};

export async function getFinancialReportData(
  visibleProjectIds: string[] | null,
  projectId?: string,
): Promise<FinancialReportData> {
  const projectIds = projectId
    ? (visibleProjectIds === null || visibleProjectIds.includes(projectId) ? [projectId] : [])
    : visibleProjectIds;

  const [projectRows, budgetRows, expenditureRows, disbursementRows] = await Promise.all([
    db.query.projects.findMany({
      where: withinProjects(projects.id, projectIds),
      with: {
        tasks: {
          columns: { id: true, status: true, progress: true },
        },
      },
      orderBy: [desc(projects.createdAt)],
    }),
    db.query.budgetAllocations.findMany({
      where: withinProjects(budgetAllocations.projectId, projectIds),
      columns: { projectId: true, plannedAmount: true, activityName: true },
      with: {
        project: { columns: { name: true } },
      },
      orderBy: [asc(budgetAllocations.createdAt)],
    }),
    db.query.expenditures.findMany({
      where: withinProjects(expenditures.projectId, projectIds),
      columns: { projectId: true, amount: true, activityName: true, expenditureDate: true },
      with: {
        project: { columns: { name: true } },
      },
      orderBy: [desc(expenditures.expenditureDate)],
    }),
    db.query.disbursementLogs.findMany({
      where: withinProjects(disbursementLogs.projectId, projectIds),
      columns: { projectId: true, amount: true, direction: true },
    }),
  ]);

  const allocatedByProject = new Map<string, number>();
  for (const row of budgetRows) {
    allocatedByProject.set(row.projectId, (allocatedByProject.get(row.projectId) ?? 0) + row.plannedAmount);
  }
  const spentByProject = sumByProject(expenditureRows);
  const disbursedByProject = sumByProject(disbursementRows.filter((row) => row.direction === "outward"));
  const receivedByProject = sumByProject(disbursementRows.filter((row) => row.direction === "inward"));

  const rows: FinancialProjectRow[] = projectRows.map((project) => {
    const totalTasks = project.tasks.length;
    const completedTasks = project.tasks.filter((t) => t.status === "completed").length;
    const physicalPerformance = physicalPerformanceOf(project.tasks);

    const allocatedAmount = allocatedByProject.get(project.id) ?? 0;
    const plannedBudget = resolvePlannedBudget(project.totalBudget, allocatedAmount);
    const spentAmount = spentByProject.get(project.id) ?? 0;
    const financialPerformance = toPercent(spentAmount, plannedBudget);
    const variance = financialPerformance - physicalPerformance;

    let status: FinancialProjectRow["status"] = "aligned";
    if (variance >= 15) status = "overspending_risk";
    else if (variance <= -15) status = "under_spending";

    return {
      projectId: project.id,
      projectName: project.name,
      totalBudget: project.totalBudget ?? 0,
      allocatedAmount,
      plannedBudget,
      spentAmount,
      disbursedAmount: disbursedByProject.get(project.id) ?? 0,
      receivedAmount: receivedByProject.get(project.id) ?? 0,
      totalTasks,
      completedTasks,
      physicalPerformance,
      financialPerformance,
      variance,
      status,
    };
  });

  const totals = rows.reduce(
    (acc, row) => {
      acc.plannedBudget += row.plannedBudget;
      acc.allocatedAmount += row.allocatedAmount;
      acc.spentAmount += row.spentAmount;
      acc.disbursedAmount += row.disbursedAmount;
      acc.receivedAmount += row.receivedAmount;
      acc.totalTasks += row.totalTasks;
      acc.completedTasks += row.completedTasks;
      acc.weightedProgress += row.physicalPerformance * row.totalTasks;
      return acc;
    },
    {
      plannedBudget: 0,
      allocatedAmount: 0,
      spentAmount: 0,
      disbursedAmount: 0,
      receivedAmount: 0,
      totalTasks: 0,
      completedTasks: 0,
      weightedProgress: 0,
    },
  );

  const { weightedProgress, ...summedTotals } = totals;

  return {
    rows,
    totals: {
      ...summedTotals,
      physicalPerformance: totals.totalTasks > 0 ? Math.round(weightedProgress / totals.totalTasks) : 0,
      financialPerformance: toPercent(totals.spentAmount, totals.plannedBudget),
    },
    budgetLines: budgetRows.map((b) => ({
      activityName: b.activityName,
      plannedAmount: b.plannedAmount,
      projectName: b.project?.name ?? "Unknown",
    })),
    expenditures: expenditureRows.map((e) => ({
      activityName: e.activityName,
      amount: e.amount,
      expenditureDate: e.expenditureDate,
      projectName: e.project?.name ?? "Unknown",
    })),
    generatedAt: new Date(),
  };
}

// ---------- Donor Report ----------

export type DonorReportProject = {
  projectId: string;
  projectName: string;
  status: string;
  plannedBudget: number;
  projectSpentAmount: number;
  donorSpentAmount: number;
  receivedAmount: number;
  physicalPerformance: number;
  financialPerformance: number;
  sharedWithOtherDonors: boolean;
};

export type DonorReportData = {
  donor: {
    id: string;
    name: string;
    type: string;
    contactPerson: string | null;
    email: string | null;
    phone: string | null;
  };
  projects: DonorReportProject[];
  totals: {
    plannedBudget: number;
    projectSpentAmount: number;
    donorSpentAmount: number;
    receivedAmount: number;
  };
  generatedAt: Date;
};

export async function getDonorReportData(
  donorId: string,
  visibleProjectIds: string[] | null,
): Promise<DonorReportData | null> {
  const donor = await db.query.donors.findFirst({
    where: eq(donors.id, donorId),
    columns: { id: true, name: true, type: true, contactPerson: true, email: true, phone: true },
  });

  if (!donor) return null;

  const [linkRows, directProjectRows] = await Promise.all([
    db.query.projectDonors.findMany({
      where: eq(projectDonors.donorId, donorId),
      columns: { projectId: true },
    }),
    db.query.projects.findMany({
      where: eq(projects.donorId, donorId),
      columns: { id: true },
    }),
  ]);

  const projectIds = Array.from(new Set([
    ...linkRows.map((row) => row.projectId),
    ...directProjectRows.map((row) => row.id),
  ])).filter((id) => visibleProjectIds === null || visibleProjectIds.includes(id));

  const emptyTotals = { plannedBudget: 0, projectSpentAmount: 0, donorSpentAmount: 0, receivedAmount: 0 };
  if (projectIds.length === 0) {
    return { donor, projects: [], totals: emptyTotals, generatedAt: new Date() };
  }

  const [projectRows, allLinks, allBudgets, allExpenses, allReceipts] = await Promise.all([
    db.query.projects.findMany({
      where: inArray(projects.id, projectIds),
      columns: { id: true, name: true, status: true, totalBudget: true, donorId: true },
      with: {
        tasks: { columns: { progress: true } },
      },
      orderBy: [asc(projects.name)],
    }),
    db.query.projectDonors.findMany({
      where: inArray(projectDonors.projectId, projectIds),
      columns: { projectId: true, donorId: true },
    }),
    db.query.budgetAllocations.findMany({
      where: inArray(budgetAllocations.projectId, projectIds),
      columns: { projectId: true, plannedAmount: true },
    }),
    db.query.expenditures.findMany({
      where: inArray(expenditures.projectId, projectIds),
      columns: { projectId: true, amount: true, donorId: true },
    }),
    db.query.disbursementLogs.findMany({
      where: and(
        eq(disbursementLogs.donorId, donorId),
        inArray(disbursementLogs.projectId, projectIds),
        eq(disbursementLogs.direction, "inward"),
      ),
      columns: { projectId: true, amount: true },
    }),
  ]);

  const donorsByProject = new Map<string, Set<string>>();
  for (const link of allLinks) {
    const set = donorsByProject.get(link.projectId) ?? new Set<string>();
    set.add(link.donorId);
    donorsByProject.set(link.projectId, set);
  }
  for (const project of projectRows) {
    if (!project.donorId) continue;
    const set = donorsByProject.get(project.id) ?? new Set<string>();
    set.add(project.donorId);
    donorsByProject.set(project.id, set);
  }

  const allocatedMap = new Map<string, number>();
  for (const b of allBudgets) {
    allocatedMap.set(b.projectId, (allocatedMap.get(b.projectId) ?? 0) + b.plannedAmount);
  }
  const projectSpentMap = sumByProject(allExpenses);
  const receivedMap = sumByProject(allReceipts);

  const donorProjects: DonorReportProject[] = projectRows.map((project) => {
    const sharedWithOtherDonors = (donorsByProject.get(project.id)?.size ?? 1) > 1;
    const plannedBudget = resolvePlannedBudget(project.totalBudget, allocatedMap.get(project.id) ?? 0);
    const projectSpentAmount = projectSpentMap.get(project.id) ?? 0;
    // Untagged spending is only attributable to this donor when it is the project's sole funder.
    const donorSpentAmount = allExpenses
      .filter((e) => e.projectId === project.id && (e.donorId === donorId || (!e.donorId && !sharedWithOtherDonors)))
      .reduce((sum, e) => sum + e.amount, 0);

    return {
      projectId: project.id,
      projectName: project.name,
      status: project.status,
      plannedBudget,
      projectSpentAmount,
      donorSpentAmount,
      receivedAmount: receivedMap.get(project.id) ?? 0,
      physicalPerformance: physicalPerformanceOf(project.tasks),
      financialPerformance: toPercent(projectSpentAmount, plannedBudget),
      sharedWithOtherDonors,
    };
  });

  const totals = donorProjects.reduce(
    (acc, p) => {
      acc.plannedBudget += p.plannedBudget;
      acc.projectSpentAmount += p.projectSpentAmount;
      acc.donorSpentAmount += p.donorSpentAmount;
      acc.receivedAmount += p.receivedAmount;
      return acc;
    },
    { ...emptyTotals },
  );

  return { donor, projects: donorProjects, totals, generatedAt: new Date() };
}
