import "server-only";
import fs from "node:fs";
import path from "node:path";
import PDFDocument from "pdfkit";
import type { ProjectSummaryData, FinancialReportData, DonorReportData } from "./data";

const FONT_DIR = path.join(process.cwd(), "src", "lib", "reports", "fonts");
const BODY_FONT_FILE = path.join(FONT_DIR, "NotoSansEthiopic-Regular.ttf");
const BOLD_FONT_FILE = path.join(FONT_DIR, "NotoSansEthiopic-Bold.ttf");

// The PDF standard fonts (Helvetica) have no Ethiopic glyphs, so Amharic names would print as garbage.
const hasEmbeddedFonts = fs.existsSync(BODY_FONT_FILE) && fs.existsSync(BOLD_FONT_FILE);
const BODY = hasEmbeddedFonts ? "Body" : "Helvetica";
const BOLD = hasEmbeddedFonts ? "Bold" : "Helvetica-Bold";

function createDocument(options: PDFKit.PDFDocumentOptions): PDFKit.PDFDocument {
  const doc = new PDFDocument(options);
  if (hasEmbeddedFonts) {
    doc.registerFont(BODY, BODY_FONT_FILE);
    doc.registerFont(BOLD, BOLD_FONT_FILE);
  }
  doc.font(BODY);
  return doc;
}

function formatCurrency(amount: number): string {
  return `ETB ${amount.toLocaleString("en-US")}`;
}

function formatDate(date: Date | null): string {
  if (!date) return "N/A";
  return new Date(date).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });
}

function humanize(value: string): string {
  return value.replace(/_/g, " ");
}

function pdfToBuffer(doc: PDFKit.PDFDocument): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    doc.end();
  });
}

function resetCursor(doc: PDFKit.PDFDocument, y = doc.y) {
  doc.x = doc.page.margins.left;
  doc.y = y;
}

function ensurePageSpace(doc: PDFKit.PDFDocument, minHeight = 72) {
  if (doc.y + minHeight > doc.page.height - doc.page.margins.bottom) {
    doc.addPage();
    resetCursor(doc, doc.page.margins.top);
  }
}

function addHeader(doc: PDFKit.PDFDocument, title: string, subtitle?: string) {
  resetCursor(doc, doc.page.margins.top);
  doc.fontSize(20).font(BOLD).text(title, { align: "center" });
  if (subtitle) {
    doc.moveDown(0.3).fontSize(10).font(BODY).fillColor("#666666").text(subtitle, { align: "center" });
  }
  doc.fillColor("#000000").moveDown(0.5);
  doc.moveTo(doc.page.margins.left, doc.y).lineTo(doc.page.width - doc.page.margins.right, doc.y).stroke("#cccccc");
  doc.moveDown(0.8);
  resetCursor(doc);
}

function addSectionTitle(doc: PDFKit.PDFDocument, title: string) {
  ensurePageSpace(doc, 48);
  resetCursor(doc);
  doc.fontSize(14).font(BOLD).text(title);
  doc.moveDown(0.4);
}

function addKeyValue(doc: PDFKit.PDFDocument, key: string, value: string) {
  resetCursor(doc);
  doc.fontSize(10).font(BOLD).text(`${key}: `, { continued: true }).font(BODY).text(value);
}

// ---------- Project Summary PDF ----------

export async function renderProjectSummaryPdf(data: ProjectSummaryData): Promise<Buffer> {
  const doc = createDocument({ size: "A4", margin: 50 });

  addHeader(doc, data.project.name, `Project Summary Report — Generated ${formatDate(data.generatedAt)}`);

  addSectionTitle(doc, "Project Information");
  addKeyValue(doc, "Status", humanize(data.project.status).toUpperCase());
  addKeyValue(doc, "Manager", data.manager ? `${data.manager.firstName} ${data.manager.lastName}` : "N/A");
  addKeyValue(doc, "Budget", data.project.totalBudget ? formatCurrency(data.project.totalBudget) : "N/A");
  addKeyValue(doc, "Start Date", formatDate(data.project.startDate));
  addKeyValue(doc, "End Date", formatDate(data.project.endDate));
  if (data.project.description) {
    doc.moveDown(0.3);
    addKeyValue(doc, "Description", data.project.description);
  }
  doc.moveDown(0.8);

  addSectionTitle(doc, `Milestones (${data.milestones.length})`);
  if (data.milestones.length === 0) {
    doc.fontSize(10).font(BODY).text("No milestones defined.");
  } else {
    for (const m of data.milestones) {
      doc.fontSize(10).font(BOLD).text(`• ${m.title}`, { continued: true })
        .font(BODY).text(`  —  ${humanize(m.status)} | Due: ${formatDate(m.dueDate)}`);
    }
  }
  doc.moveDown(0.8);

  addSectionTitle(doc, `Tasks (${data.tasks.length})`);
  if (data.tasks.length === 0) {
    doc.fontSize(10).font(BODY).text("No tasks created.");
  } else {
    const completed = data.tasks.filter((t) => t.status === "completed").length;
    const avgProgress = Math.round(data.tasks.reduce((s, t) => s + t.progress, 0) / data.tasks.length);
    doc.fontSize(10).font(BODY)
      .text(`Completed: ${completed}/${data.tasks.length} | Average Progress: ${avgProgress}%`);
    doc.moveDown(0.3);

    for (const t of data.tasks) {
      const assignee = t.assignee ? `${t.assignee.firstName} ${t.assignee.lastName}` : "Unassigned";
      doc.fontSize(9).font(BODY)
        .text(`• ${t.title} — ${humanize(t.status)} | ${t.priority} | ${t.progress}% | ${assignee} | Due: ${formatDate(t.dueDate)}`);
    }
  }
  doc.moveDown(0.8);

  addSectionTitle(doc, `Team Members (${data.members.length})`);
  if (data.members.length === 0) {
    doc.fontSize(10).font(BODY).text("No team members assigned.");
  } else {
    for (const m of data.members) {
      doc.fontSize(10).font(BODY)
        .text(`• ${m.user.firstName} ${m.user.lastName} (${m.user.email}) — ${humanize(m.role)}`);
    }
  }

  return pdfToBuffer(doc);
}

// ---------- Financial Report PDF ----------

export async function renderFinancialReportPdf(data: FinancialReportData): Promise<Buffer> {
  const doc = createDocument({ size: "A4", layout: "landscape", margin: 40 });
  const tableHeaders = ["Project", "Planned", "Spent", "Disbursed", "Received", "Physical%", "Financial%", "Variance%", "Status"];
  const colWidths = [150, 84, 84, 84, 84, 58, 62, 62, 90];
  const cellPaddingX = 6;
  const cellPaddingY = 6;
  const tableWidth = colWidths.reduce((sum, width) => sum + width, 0);

  const drawFinancialTableHeader = () => {
    ensurePageSpace(doc, 28);
    const startX = doc.page.margins.left;
    const startY = doc.y;
    let x = startX;

    doc.font(BOLD).fontSize(8).fillColor("#000000");
    for (let i = 0; i < tableHeaders.length; i++) {
      doc.text(tableHeaders[i], x + cellPaddingX, startY + cellPaddingY, {
        width: colWidths[i] - cellPaddingX * 2,
        align: "left",
      });
      x += colWidths[i];
    }

    const headerHeight = 22;
    doc
      .rect(startX, startY, tableWidth, headerHeight)
      .lineWidth(0.6)
      .strokeColor("#cccccc")
      .stroke();

    resetCursor(doc, startY + headerHeight + 6);
  };

  addHeader(doc, "Financial Performance Report", `Generated ${formatDate(data.generatedAt)}`);

  addSectionTitle(doc, "Portfolio Summary");
  addKeyValue(doc, "Planned Budget", formatCurrency(data.totals.plannedBudget));
  addKeyValue(doc, "Allocated to Budget Lines", formatCurrency(data.totals.allocatedAmount));
  addKeyValue(doc, "Spent Amount", formatCurrency(data.totals.spentAmount));
  addKeyValue(doc, "Disbursed to Activities", formatCurrency(data.totals.disbursedAmount));
  addKeyValue(doc, "Received from Donors", formatCurrency(data.totals.receivedAmount));
  addKeyValue(doc, "Physical Performance", `${data.totals.physicalPerformance}%`);
  addKeyValue(doc, "Financial Performance", `${data.totals.financialPerformance}%`);
  addKeyValue(doc, "Tasks", `${data.totals.completedTasks} completed / ${data.totals.totalTasks} total`);
  doc.moveDown(0.8);

  addSectionTitle(doc, "Project Breakdown");
  if (data.rows.length === 0) {
    doc.fontSize(10).font(BODY).text("No projects available.");
  } else {
    drawFinancialTableHeader();
  }

  for (const row of data.rows) {
    const cells = [
      row.projectName,
      formatCurrency(row.plannedBudget),
      formatCurrency(row.spentAmount),
      formatCurrency(row.disbursedAmount),
      formatCurrency(row.receivedAmount),
      `${row.physicalPerformance}%`,
      `${row.financialPerformance}%`,
      `${row.variance > 0 ? "+" : ""}${row.variance}%`,
      humanize(row.status),
    ];

    doc.font(BODY).fontSize(8).fillColor("#000000");
    const textHeight = cells.reduce((maxHeight, cell, index) => {
      const cellHeight = doc.heightOfString(cell, {
        width: colWidths[index] - cellPaddingX * 2,
        align: "left",
      });
      return Math.max(maxHeight, cellHeight);
    }, 0);
    const rowHeight = Math.max(20, textHeight + cellPaddingY * 2);

    if (doc.y + rowHeight > doc.page.height - doc.page.margins.bottom) {
      doc.addPage();
      resetCursor(doc, doc.page.margins.top);
      addSectionTitle(doc, "Project Breakdown (continued)");
      drawFinancialTableHeader();
      doc.font(BODY).fontSize(8).fillColor("#000000");
    }

    let x = doc.page.margins.left;
    const rowY = doc.y;

    for (let i = 0; i < cells.length; i++) {
      doc.text(cells[i], x + cellPaddingX, rowY + cellPaddingY, {
        width: colWidths[i] - cellPaddingX * 2,
        align: "left",
      });
      x += colWidths[i];
    }

    doc
      .rect(doc.page.margins.left, rowY, tableWidth, rowHeight)
      .lineWidth(0.4)
      .strokeColor("#dddddd")
      .stroke();

    resetCursor(doc, rowY + rowHeight + 4);
  }
  doc.moveDown(0.6);
  resetCursor(doc);

  if (data.budgetLines.length > 0) {
    ensurePageSpace(doc, 120);
    addSectionTitle(doc, `Budget Allocations (${data.budgetLines.length})`);
    for (const b of data.budgetLines) {
      ensurePageSpace(doc, 24);
      doc.fontSize(9).font(BODY)
        .text(`• ${b.activityName} — ${formatCurrency(b.plannedAmount)} (${b.projectName})`);
    }
  }

  return pdfToBuffer(doc);
}

// ---------- Donor Report PDF ----------

export async function renderDonorReportPdf(data: DonorReportData): Promise<Buffer> {
  const doc = createDocument({ size: "A4", margin: 50 });

  addHeader(doc, `Donor Report: ${data.donor.name}`, `Generated ${formatDate(data.generatedAt)}`);

  addSectionTitle(doc, "Donor Information");
  addKeyValue(doc, "Type", humanize(data.donor.type));
  addKeyValue(doc, "Contact Person", data.donor.contactPerson ?? "N/A");
  addKeyValue(doc, "Email", data.donor.email ?? "N/A");
  addKeyValue(doc, "Phone", data.donor.phone ?? "N/A");
  doc.moveDown(0.5);

  addSectionTitle(doc, "Financial Summary");
  addKeyValue(doc, "Total Planned Budget (linked projects)", formatCurrency(data.totals.plannedBudget));
  addKeyValue(doc, "Total Spent on Linked Projects (all sources)", formatCurrency(data.totals.projectSpentAmount));
  addKeyValue(doc, "Spent from This Donor's Funds", formatCurrency(data.totals.donorSpentAmount));
  addKeyValue(doc, "Received from This Donor", formatCurrency(data.totals.receivedAmount));
  doc.moveDown(0.8);

  addSectionTitle(doc, `Linked Projects (${data.projects.length})`);
  if (data.projects.length === 0) {
    doc.fontSize(10).font(BODY).text("No projects linked to this donor.");
  } else {
    for (const p of data.projects) {
      ensurePageSpace(doc, 60);
      doc.fontSize(10).font(BOLD).text(p.projectName);
      doc.fontSize(9).font(BODY)
        .text(`  Status: ${humanize(p.status)} | Planned: ${formatCurrency(p.plannedBudget)} | Project spent: ${formatCurrency(p.projectSpentAmount)}`);
      doc.text(`  Spent from this donor: ${formatCurrency(p.donorSpentAmount)} | Received from this donor: ${formatCurrency(p.receivedAmount)}`);
      doc.text(`  Physical: ${p.physicalPerformance}% | Financial: ${p.financialPerformance}%`);
      if (p.sharedWithOtherDonors) {
        doc.fillColor("#666666")
          .text("  This project has other donors; only spending tagged to this donor is counted as its share.")
          .fillColor("#000000");
      }
      doc.moveDown(0.4);
    }
  }

  return pdfToBuffer(doc);
}
