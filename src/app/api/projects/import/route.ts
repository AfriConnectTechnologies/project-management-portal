import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { DeleteObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { inArray } from "drizzle-orm";
import { db, budgetAllocations, donors, projectDocuments, projectDonors, projectMembers, projects, reportingProfiles, tasks } from "@/db";
import { getSession } from "@/lib/auth";
import { ensureEditAccess } from "@/lib/rbac";
import { logAuditEvent } from "@/lib/audit";
import { ImportError, convertImportCurrency, parseProjectBudgetWorkbook } from "@/lib/project-budget-import";
import { isEligibleProjectManager } from "@/lib/project-people";
import { checkUpload, isUuid } from "@/lib/validation";
import { buildBudgetLineTaskDescription, buildBudgetLineTaskTitle } from "@/lib/budget-line-tasks";
import { hasReportingTables } from "@/lib/reports/schema-availability";
import { R2_BUCKET, R2_PUBLIC_URL, r2Client } from "@/lib/storage";

const PROJECT_STATUSES = new Set(["planning", "active", "on_hold", "completed", "cancelled"]);
const INSERT_BATCH_SIZE = 500;

function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

function normalizeActivityNameForStorage(value: string): string {
  const normalized = value.trim().replace(/\s+/g, " ");
  if (normalized.length <= 255) return normalized;
  return `${normalized.slice(0, 252).trimEnd()}...`;
}

export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    const accessError = ensureEditAccess(session?.user);
    if (accessError) return accessError;
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const formData = await request.formData();
    const file = formData.get("file");
    const managerIdValue = formData.get("managerId");
    const statusValue = formData.get("status");
    const donorIdsRaw = formData.get("donorIds");

    if (!(file instanceof File)) {
      return NextResponse.json({ error: "An .xlsx file is required" }, { status: 400 });
    }

    const upload = checkUpload(file, ["xlsx"]);
    if (!upload.ok) {
      return NextResponse.json({ error: upload.error }, { status: 400 });
    }

    const assignedManagerId = typeof managerIdValue === "string" && managerIdValue ? managerIdValue : session.userId;
    if (!(await isEligibleProjectManager(assignedManagerId))) {
      return NextResponse.json({ error: "Manager must be an active admin or project manager" }, { status: 400 });
    }
    let projectStatus = "planning";
    if (statusValue !== null) {
      if (typeof statusValue !== "string" || !statusValue) {
        return NextResponse.json({ error: "status must be a non-empty string when provided" }, { status: 400 });
      }

      if (!PROJECT_STATUSES.has(statusValue)) {
        return NextResponse.json(
          { error: "status must be one of planning, active, on_hold, completed, or cancelled" },
          { status: 400 }
        );
      }

      projectStatus = statusValue;
    }

    let donorIds: string[] = [];
    if (donorIdsRaw !== null) {
      if (typeof donorIdsRaw !== "string") {
        return NextResponse.json({ error: "donorIds must be a JSON array of donor id strings" }, { status: 400 });
      }

      let parsedDonorIds: unknown;
      try {
        parsedDonorIds = JSON.parse(donorIdsRaw);
      } catch {
        return NextResponse.json({ error: "donorIds must be valid JSON" }, { status: 400 });
      }

      if (!Array.isArray(parsedDonorIds) || !parsedDonorIds.every((value) => typeof value === "string" && isUuid(value))) {
        return NextResponse.json(
          { error: "donorIds must be a JSON array of donor ids" },
          { status: 400 }
        );
      }

      donorIds = [...new Set(parsedDonorIds as string[])];
      if (donorIds.length > 0) {
        const existingDonors = await db.query.donors.findMany({
          where: inArray(donors.id, donorIds),
          columns: { id: true },
        });
        if (existingDonors.length !== donorIds.length) {
          return NextResponse.json({ error: "One or more donors do not exist" }, { status: 400 });
        }
      }
    }

    const buffer = Buffer.from(await file.arrayBuffer());
    const parsed = await convertImportCurrency(await parseProjectBudgetWorkbook(buffer, file.name));
    const reportingTablesAvailable = await hasReportingTables();

    const normalizedAllocations = parsed.allocations.map((allocation) => ({
      ...allocation,
      activityName: normalizeActivityNameForStorage(allocation.activityName),
    }));

    const projectId = randomUUID();
    const storedFileName = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}.${upload.extension}`;
    const objectKey = `${projectId}/${storedFileName}`;
    const fileUrl = R2_PUBLIC_URL ? `${R2_PUBLIC_URL}/${objectKey}` : `/uploads/${objectKey}`;

    // The workbook goes to storage before anything is written, so a storage failure leaves no project behind.
    await r2Client.send(
      new PutObjectCommand({
        Bucket: R2_BUCKET,
        Key: objectKey,
        Body: buffer,
        ContentType: upload.contentType,
      })
    );

    let result;
    try {
      result = await db.transaction(async (tx) => {
        const [project] = await tx
          .insert(projects)
          .values({
            id: projectId,
            name: normalizeActivityNameForStorage(parsed.name) || "Imported workbook",
            description: parsed.description,
            donorId: donorIds[0] ?? null,
            totalBudget: parsed.totalBudget,
            managerId: assignedManagerId,
            status: projectStatus as "planning" | "active" | "on_hold" | "completed" | "cancelled",
          })
          .returning();

        await tx.insert(projectMembers).values({
          projectId: project.id,
          userId: assignedManagerId,
          role: "manager",
        });

        for (const allocationBatch of chunk(normalizedAllocations, INSERT_BATCH_SIZE)) {
          const insertedBudgetAllocations = await tx.insert(budgetAllocations).values(
            allocationBatch.map((allocation) => ({
              projectId: project.id,
              activityName: allocation.activityName,
              plannedAmount: allocation.plannedAmount,
              q1Amount: allocation.q1,
              q2Amount: allocation.q2,
              q3Amount: allocation.q3,
              q4Amount: allocation.q4,
              notes: allocation.notes,
              createdBy: session.userId,
            }))
          ).returning();

          await tx.insert(tasks).values(
            insertedBudgetAllocations.map((allocation) => ({
              projectId: project.id,
              budgetAllocationId: allocation.id,
              title: buildBudgetLineTaskTitle(allocation.activityName),
              description: buildBudgetLineTaskDescription(allocation.notes),
              assignedTo: allocation.assignedTo ?? null,
              createdBy: session.userId,
            }))
          );
        }

        if (reportingTablesAvailable) {
          await tx.insert(reportingProfiles).values({
            projectId: project.id,
            primaryTemplate: parsed.reportingDefaults.primaryTemplate,
            currency: parsed.reportingDefaults.currency,
            country: parsed.reportingDefaults.country,
            reportingStartDate: parsed.reportingDefaults.reportingStartDate,
            reportingEndDate: parsed.reportingDefaults.reportingEndDate,
            annualYear: parsed.reportingDefaults.annualYear,
            fundingFacility1Label: parsed.reportingDefaults.fundingFacility1Label,
            fundingFacility2Label: parsed.reportingDefaults.fundingFacility2Label,
            otherFundingLabel: parsed.reportingDefaults.otherFundingLabel,
            leadAgency: parsed.reportingDefaults.leadAgency,
            implementingPartner: parsed.reportingDefaults.implementingPartner,
            procurementNotes: parsed.reportingDefaults.procurementNotes,
          });
        }

        if (donorIds.length > 0) {
          await tx.insert(projectDonors).values(
            donorIds.map((donorId) => ({
              projectId: project.id,
              donorId,
              status: "active" as const,
            }))
          );
        }

        const [document] = await tx
          .insert(projectDocuments)
          .values({
            projectId: project.id,
            name: file.name.slice(0, 255),
            type: upload.contentType,
            url: fileUrl,
            size: file.size,
            uploadedBy: session.userId,
          })
          .returning();

        return {
          project,
          document,
          importSummary: {
            templateId: parsed.templateId,
            templateLabel: parsed.templateLabel,
            sourceSheet: parsed.sourceSheet,
            budgetYear: parsed.budgetYear,
            allocationCount: parsed.allocations.length,
            skippedRowCount: parsed.skippedRows.length,
            donorCount: donorIds.length,
          },
        };
      });
    } catch (transactionError) {
      try {
        await r2Client.send(new DeleteObjectCommand({ Bucket: R2_BUCKET, Key: objectKey }));
      } catch (cleanupError) {
        console.error("Failed to clean up uploaded import workbook after a failed import:", cleanupError);
      }
      throw transactionError;
    }
    const { document } = result;

    await logAuditEvent({
      actorUserId: session.userId,
      action: "create",
      entityType: "project",
      entityId: result.project.id,
      changes: {
        after: result.project,
        importSummary: result.importSummary,
        sourceFileName: file.name,
        sourceDocumentId: document.id,
      },
      request,
    });

    return NextResponse.json({ ...result, skippedRows: parsed.skippedRows }, { status: 201 });
  } catch (error) {
    if (error instanceof ImportError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    console.error("Error importing project from workbook:", error);
    return NextResponse.json({ error: "The import failed. Nothing was saved; please try again." }, { status: 500 });
  }
}
