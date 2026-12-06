import "server-only";
import ExcelJS from "exceljs";
import type { ProjectSummaryData, FinancialReportData, DonorReportData } from "./data";

const DATE_FORMAT = "dd mmm yyyy";
const AMOUNT_FORMAT = "#,##0";

function formatDate(date: Date | null): string {
  if (!date) return "N/A";
  return new Date(date).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });
}

function humanize(value: string): string {
  return value.replace(/_/g, " ");
}

function styleHeaderRow(row: ExcelJS.Row) {
  row.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1F2937" } };
    cell.alignment = { vertical: "middle", horizontal: "left" };
    cell.border = {
      bottom: { style: "thin", color: { argb: "FF000000" } },
    };
  });
}

function formatColumns(worksheet: ExcelJS.Worksheet, columns: { date?: number[]; amount?: number[] }) {
  for (const index of columns.date ?? []) worksheet.getColumn(index).numFmt = DATE_FORMAT;
  for (const index of columns.amount ?? []) worksheet.getColumn(index).numFmt = AMOUNT_FORMAT;
}

function autoWidth(worksheet: ExcelJS.Worksheet) {
  worksheet.columns.forEach((column) => {
    if (!column.eachCell) return;
    let maxLength = 10;
    column.eachCell({ includeEmpty: true }, (cell) => {
      const cellLength = cell.value instanceof Date ? 12 : cell.value ? String(cell.value).length : 0;
      if (cellLength > maxLength) maxLength = cellLength;
    });
    column.width = Math.min(maxLength + 3, 50);
  });
}

// ---------- Project Summary Excel ----------

export async function renderProjectSummaryExcel(data: ProjectSummaryData): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "MoTRI Project Portal";
  workbook.created = data.generatedAt;

  const overview = workbook.addWorksheet("Overview");
  overview.addRow(["Project Summary Report"]).font = { bold: true, size: 16 };
  overview.addRow([`Generated: ${formatDate(data.generatedAt)}`]);
  overview.addRow([]);
  overview.addRow(["Field", "Value"]);
  styleHeaderRow(overview.getRow(4));
  overview.addRow(["Name", data.project.name]);
  overview.addRow(["Status", humanize(data.project.status)]);
  overview.addRow(["Manager", data.manager ? `${data.manager.firstName} ${data.manager.lastName}` : "N/A"]);
  overview.addRow(["Budget (ETB)", data.project.totalBudget ?? "N/A"]).getCell(2).numFmt = AMOUNT_FORMAT;
  overview.addRow(["Start Date", data.project.startDate ?? "N/A"]).getCell(2).numFmt = DATE_FORMAT;
  overview.addRow(["End Date", data.project.endDate ?? "N/A"]).getCell(2).numFmt = DATE_FORMAT;
  overview.addRow(["Description", data.project.description ?? ""]);
  autoWidth(overview);

  const msSheet = workbook.addWorksheet("Milestones");
  msSheet.addRow(["Title", "Status", "Due Date", "Completed"]);
  styleHeaderRow(msSheet.getRow(1));
  for (const m of data.milestones) {
    msSheet.addRow([m.title, humanize(m.status), m.dueDate, m.completedAt]);
  }
  formatColumns(msSheet, { date: [3, 4] });
  autoWidth(msSheet);

  const taskSheet = workbook.addWorksheet("Tasks");
  taskSheet.addRow(["Title", "Status", "Priority", "Progress %", "Assignee", "Due Date"]);
  styleHeaderRow(taskSheet.getRow(1));
  for (const t of data.tasks) {
    taskSheet.addRow([
      t.title,
      humanize(t.status),
      t.priority,
      t.progress,
      t.assignee ? `${t.assignee.firstName} ${t.assignee.lastName}` : "Unassigned",
      t.dueDate,
    ]);
  }
  formatColumns(taskSheet, { date: [6] });
  autoWidth(taskSheet);

  const teamSheet = workbook.addWorksheet("Team");
  teamSheet.addRow(["Name", "Email", "Role"]);
  styleHeaderRow(teamSheet.getRow(1));
  for (const m of data.members) {
    teamSheet.addRow([`${m.user.firstName} ${m.user.lastName}`, m.user.email, humanize(m.role)]);
  }
  autoWidth(teamSheet);

  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer);
}

// ---------- Financial Report Excel ----------

export async function renderFinancialReportExcel(data: FinancialReportData): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "MoTRI Project Portal";
  workbook.created = data.generatedAt;

  const summary = workbook.addWorksheet("Summary");
  summary.addRow(["Financial Performance Report"]).font = { bold: true, size: 16 };
  summary.addRow([`Generated: ${formatDate(data.generatedAt)}`]);
  summary.addRow([]);
  summary.addRow(["Metric", "Value"]);
  styleHeaderRow(summary.getRow(4));
  for (const [label, value] of [
    ["Planned Budget (ETB)", data.totals.plannedBudget],
    ["Allocated to Budget Lines (ETB)", data.totals.allocatedAmount],
    ["Spent Amount (ETB)", data.totals.spentAmount],
    ["Disbursed to Activities (ETB)", data.totals.disbursedAmount],
    ["Received from Donors (ETB)", data.totals.receivedAmount],
  ] as const) {
    summary.addRow([label, value]).getCell(2).numFmt = AMOUNT_FORMAT;
  }
  summary.addRow(["Physical Performance", `${data.totals.physicalPerformance}%`]);
  summary.addRow(["Financial Performance", `${data.totals.financialPerformance}%`]);
  summary.addRow(["Completed Tasks", `${data.totals.completedTasks} / ${data.totals.totalTasks}`]);
  autoWidth(summary);

  const perfSheet = workbook.addWorksheet("Project Performance");
  perfSheet.addRow([
    "Project", "Total Budget", "Allocated", "Planned (used for %)", "Spent", "Disbursed", "Received",
    "Tasks", "Completed", "Physical %", "Financial %", "Variance %", "Status",
  ]);
  styleHeaderRow(perfSheet.getRow(1));
  for (const row of data.rows) {
    perfSheet.addRow([
      row.projectName,
      row.totalBudget,
      row.allocatedAmount,
      row.plannedBudget,
      row.spentAmount,
      row.disbursedAmount,
      row.receivedAmount,
      row.totalTasks,
      row.completedTasks,
      row.physicalPerformance,
      row.financialPerformance,
      row.variance,
      humanize(row.status),
    ]);
  }
  formatColumns(perfSheet, { amount: [2, 3, 4, 5, 6, 7] });
  autoWidth(perfSheet);

  const budgetSheet = workbook.addWorksheet("Budget Allocations");
  budgetSheet.addRow(["Activity", "Planned Amount", "Project"]);
  styleHeaderRow(budgetSheet.getRow(1));
  for (const b of data.budgetLines) {
    budgetSheet.addRow([b.activityName, b.plannedAmount, b.projectName]);
  }
  formatColumns(budgetSheet, { amount: [2] });
  autoWidth(budgetSheet);

  const expSheet = workbook.addWorksheet("Expenditures");
  expSheet.addRow(["Activity", "Amount", "Date", "Project"]);
  styleHeaderRow(expSheet.getRow(1));
  for (const e of data.expenditures) {
    expSheet.addRow([e.activityName ?? "General", e.amount, e.expenditureDate, e.projectName]);
  }
  formatColumns(expSheet, { amount: [2], date: [3] });
  autoWidth(expSheet);

  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer);
}

// ---------- Donor Report Excel ----------

export async function renderDonorReportExcel(data: DonorReportData): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "MoTRI Project Portal";
  workbook.created = data.generatedAt;

  const info = workbook.addWorksheet("Donor Info");
  info.addRow([`Donor Report: ${data.donor.name}`]).font = { bold: true, size: 16 };
  info.addRow([`Generated: ${formatDate(data.generatedAt)}`]);
  info.addRow([]);
  info.addRow(["Field", "Value"]);
  styleHeaderRow(info.getRow(4));
  info.addRow(["Name", data.donor.name]);
  info.addRow(["Type", humanize(data.donor.type)]);
  info.addRow(["Contact Person", data.donor.contactPerson ?? "N/A"]);
  info.addRow(["Email", data.donor.email ?? "N/A"]);
  info.addRow(["Phone", data.donor.phone ?? "N/A"]);
  info.addRow([]);
  for (const [label, value] of [
    ["Total Planned Budget (ETB)", data.totals.plannedBudget],
    ["Total Spent on Linked Projects, all sources (ETB)", data.totals.projectSpentAmount],
    ["Spent from This Donor's Funds (ETB)", data.totals.donorSpentAmount],
    ["Received from This Donor (ETB)", data.totals.receivedAmount],
  ] as const) {
    info.addRow([label, value]).getCell(2).numFmt = AMOUNT_FORMAT;
  }
  autoWidth(info);

  const projSheet = workbook.addWorksheet("Linked Projects");
  projSheet.addRow([
    "Project", "Status", "Planned Budget", "Project Spent (all sources)", "Spent from This Donor",
    "Received from This Donor", "Physical %", "Financial %", "Other Donors on Project",
  ]);
  styleHeaderRow(projSheet.getRow(1));
  for (const p of data.projects) {
    projSheet.addRow([
      p.projectName,
      humanize(p.status),
      p.plannedBudget,
      p.projectSpentAmount,
      p.donorSpentAmount,
      p.receivedAmount,
      p.physicalPerformance,
      p.financialPerformance,
      p.sharedWithOtherDonors ? "Yes" : "No",
    ]);
  }
  formatColumns(projSheet, { amount: [3, 4, 5, 6] });
  autoWidth(projSheet);

  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer);
}
