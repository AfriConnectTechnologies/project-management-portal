import { NextRequest, NextResponse } from "next/server";
import { db, reportingProfiles } from "@/db";
import { eq } from "drizzle-orm";
import { getSession } from "@/lib/auth";
import { canAccessProject, ensureProjectManageAccess } from "@/lib/rbac";
import { isUuid } from "@/lib/reports/http";
import { logAuditEvent } from "@/lib/audit";
import { hasReportingTables, isMissingReportingTableError } from "@/lib/reports/schema-availability";

const TEMPLATE_VALUES = new Set(["agra_budget_breakdown", "eif_cpd_annex", "ppg_boost"]);
const CURRENCY_VALUES = new Set(["ETB", "USD", "EUR"]);

function asNullableString(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function asNullableDate(value: unknown): Date | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value !== "string") return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

function asNullableYear(value: unknown): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const rounded = Math.round(value);
  return rounded >= 2000 && rounded <= 2100 ? rounded : undefined;
}

export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { id } = await params;
    if (!isUuid(id) || !(await canAccessProject(session.user, id))) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }
    if (!(await hasReportingTables())) {
      return NextResponse.json({ profile: null, available: false });
    }

    const profile = await db.query.reportingProfiles.findFirst({
      where: eq(reportingProfiles.projectId, id),
    });

    return NextResponse.json({ profile: profile ?? null, available: true });
  } catch (error) {
    if (isMissingReportingTableError(error)) {
      return NextResponse.json({ profile: null, available: false });
    }
    console.error("Error fetching reporting profile:", error);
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
    if (!(await hasReportingTables())) {
      return NextResponse.json(
        { error: "Reporting tables are not available yet. Apply the reporting schema update before saving reporting settings." },
        { status: 503 }
      );
    }

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Invalid request payload" }, { status: 400 });
    }
    const payload = body as Record<string, unknown>;
    const existing = await db.query.reportingProfiles.findFirst({
      where: eq(reportingProfiles.projectId, id),
    });

    const updateData: Record<string, unknown> = {
      updatedAt: new Date(),
    };

    const primaryTemplate = asNullableString(payload.primaryTemplate);
    if (payload.primaryTemplate !== undefined && primaryTemplate === undefined) {
      return NextResponse.json({ error: "Invalid primaryTemplate" }, { status: 400 });
    }
    if (primaryTemplate !== undefined) {
      if (primaryTemplate !== null && !TEMPLATE_VALUES.has(primaryTemplate)) {
        return NextResponse.json({ error: "Invalid primaryTemplate" }, { status: 400 });
      }
      updateData.primaryTemplate = primaryTemplate ?? "eif_cpd_annex";
    }

    const currency = asNullableString(payload.currency);
    if (payload.currency !== undefined && currency === undefined) {
      return NextResponse.json({ error: "Invalid currency" }, { status: 400 });
    }
    if (currency !== undefined) {
      if (currency !== null && !CURRENCY_VALUES.has(currency)) {
        return NextResponse.json({ error: "Invalid currency" }, { status: 400 });
      }
      updateData.currency = currency ?? "ETB";
    }

    const stringFields = [
      ["country", 120],
      ["fundingFacility1Label", 120],
      ["fundingFacility2Label", 120],
      ["otherFundingLabel", 120],
      ["leadAgency", 255],
      ["implementingPartner", 255],
      ["procurementNotes", 10000],
    ] as const;

    for (const [field, maxLength] of stringFields) {
      if (payload[field] === undefined) continue;
      const value = asNullableString(payload[field]);
      if (value === undefined || (value !== null && value.length > maxLength)) {
        return NextResponse.json({ error: `Invalid ${field} (text up to ${maxLength} characters)` }, { status: 400 });
      }
      updateData[field] = value;
    }

    const reportingStartDate = asNullableDate(payload.reportingStartDate);
    if (payload.reportingStartDate !== undefined && reportingStartDate === undefined) {
      return NextResponse.json({ error: "Invalid reportingStartDate" }, { status: 400 });
    }
    if (reportingStartDate !== undefined) updateData.reportingStartDate = reportingStartDate;

    const reportingEndDate = asNullableDate(payload.reportingEndDate);
    if (payload.reportingEndDate !== undefined && reportingEndDate === undefined) {
      return NextResponse.json({ error: "Invalid reportingEndDate" }, { status: 400 });
    }
    if (reportingEndDate !== undefined) updateData.reportingEndDate = reportingEndDate;

    const annualYear = asNullableYear(payload.annualYear);
    if (payload.annualYear !== undefined && annualYear === undefined) {
      return NextResponse.json({ error: "annualYear must be a year between 2000 and 2100" }, { status: 400 });
    }
    if (annualYear !== undefined) updateData.annualYear = annualYear;

    const effectiveStart = reportingStartDate !== undefined ? reportingStartDate : existing?.reportingStartDate ?? null;
    const effectiveEnd = reportingEndDate !== undefined ? reportingEndDate : existing?.reportingEndDate ?? null;
    if (effectiveStart && effectiveEnd && effectiveEnd.getTime() < effectiveStart.getTime()) {
      return NextResponse.json({ error: "Reporting end date cannot be before the start date" }, { status: 400 });
    }

    if (payload.metadata !== undefined) {
      if (payload.metadata !== null && (typeof payload.metadata !== "object" || Array.isArray(payload.metadata))) {
        return NextResponse.json({ error: "metadata must be an object or null" }, { status: 400 });
      }
      updateData.metadata = payload.metadata;
    }

    let profile;
    if (existing) {
      [profile] = await db
        .update(reportingProfiles)
        .set(updateData)
        .where(eq(reportingProfiles.projectId, id))
        .returning();
    } else {
      [profile] = await db
        .insert(reportingProfiles)
        .values({
          projectId: id,
          primaryTemplate: (updateData.primaryTemplate as "agra_budget_breakdown" | "eif_cpd_annex" | "ppg_boost" | undefined) ?? "eif_cpd_annex",
          currency: (updateData.currency as string | undefined) ?? "ETB",
          country: (updateData.country as string | null | undefined) ?? null,
          reportingStartDate: (updateData.reportingStartDate as Date | null | undefined) ?? null,
          reportingEndDate: (updateData.reportingEndDate as Date | null | undefined) ?? null,
          annualYear: (updateData.annualYear as number | null | undefined) ?? null,
          fundingFacility1Label: (updateData.fundingFacility1Label as string | null | undefined) ?? null,
          fundingFacility2Label: (updateData.fundingFacility2Label as string | null | undefined) ?? null,
          otherFundingLabel: (updateData.otherFundingLabel as string | null | undefined) ?? null,
          leadAgency: (updateData.leadAgency as string | null | undefined) ?? null,
          implementingPartner: (updateData.implementingPartner as string | null | undefined) ?? null,
          procurementNotes: (updateData.procurementNotes as string | null | undefined) ?? null,
          metadata: (updateData.metadata as Record<string, unknown> | null | undefined) ?? null,
        })
        .returning();
    }

    await logAuditEvent({
      actorUserId: session.userId,
      action: existing ? "update" : "create",
      entityType: "reporting_profile",
      entityId: profile.id,
      changes: { before: existing, after: profile },
      request,
    });

    return NextResponse.json({ profile });
  } catch (error) {
    if (isMissingReportingTableError(error)) {
      return NextResponse.json(
        { error: "Reporting tables are not available yet. Apply the reporting schema update before saving reporting settings." },
        { status: 503 }
      );
    }
    console.error("Error updating reporting profile:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
