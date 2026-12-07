import { eq } from "drizzle-orm";
import { db, proposalTemplates } from "@/db";
import type { SessionUser } from "@/lib/auth";
import { SUPPORTED_CURRENCIES, type CurrencyCode } from "@/lib/currency";
import { canManageProject } from "@/lib/rbac";
import { isRichTextEmpty } from "@/lib/rich-text";
import { isUuid, parseAmount, parseDateInput, parseText } from "@/lib/validation";

export type ProposalFields = {
  title?: string;
  proposalType?: "grant" | "tor";
  donorId?: string | null;
  projectId?: string | null;
  templateId?: string | null;
  amountRequested?: number;
  amountApproved?: number | null;
  currency?: CurrencyCode;
  torCode?: string | null;
  torSubmissionRef?: string | null;
  templateData?: Record<string, unknown> | null;
  startDate?: Date | null;
  endDate?: Date | null;
  description?: string | null;
  notes?: string | null;
};

type ParseResult = { ok: true; data: ProposalFields } | { ok: false; error: string };

function optionalUuid(value: unknown): string | null | undefined {
  if (value === null || value === undefined || value === "") return null;
  return typeof value === "string" && isUuid(value) ? value : undefined;
}

// Only these fields can be written by clients; id, createdBy, status and the workflow dates are handled by the routes.
export function parseProposalFields(body: Record<string, unknown>, partial: boolean): ParseResult {
  const has = (key: string) => !partial || body[key] !== undefined;
  const data: ProposalFields = {};

  if (has("title")) {
    const title = parseText(body.title, 255);
    if (!title) return { ok: false, error: "Title is required (up to 255 characters)" };
    data.title = title;
  }

  if (has("proposalType")) {
    const type = body.proposalType ?? "grant";
    if (type !== "grant" && type !== "tor") return { ok: false, error: "proposalType must be grant or tor" };
    data.proposalType = type;
  }

  for (const field of ["donorId", "projectId", "templateId"] as const) {
    if (!has(field)) continue;
    const value = optionalUuid(body[field]);
    if (value === undefined) return { ok: false, error: `${field} is not a valid id` };
    data[field] = value;
  }

  if (has("amountRequested")) {
    const amount = parseAmount(body.amountRequested, { allowZero: true });
    if (amount === null) {
      return { ok: false, error: "Amount requested must be a non-negative amount of at most 2,000,000,000" };
    }
    data.amountRequested = amount;
  }

  if (has("amountApproved")) {
    const raw = body.amountApproved;
    if (raw === null || raw === undefined || raw === "") {
      data.amountApproved = null;
    } else {
      const amount = parseAmount(raw, { allowZero: true });
      if (amount === null) {
        return { ok: false, error: "Amount approved must be a non-negative amount of at most 2,000,000,000" };
      }
      data.amountApproved = amount;
    }
  }

  if (has("currency")) {
    const currency = body.currency ?? "ETB";
    if (typeof currency !== "string" || !(SUPPORTED_CURRENCIES as readonly string[]).includes(currency)) {
      return { ok: false, error: `Currency must be one of: ${SUPPORTED_CURRENCIES.join(", ")}` };
    }
    data.currency = currency as CurrencyCode;
  }

  const textLimits = { torCode: 100, torSubmissionRef: 150, description: 20000, notes: 20000 } as const;
  for (const [field, maxLength] of Object.entries(textLimits) as [keyof typeof textLimits, number][]) {
    if (!has(field)) continue;
    const value = parseText(body[field], maxLength);
    if (value === undefined) return { ok: false, error: `${field} must be text of up to ${maxLength} characters` };
    data[field] = value;
  }

  if (has("templateData")) {
    const value = body.templateData;
    if (value !== null && value !== undefined && (typeof value !== "object" || Array.isArray(value))) {
      return { ok: false, error: "templateData must be an object" };
    }
    data.templateData = (value as Record<string, unknown> | null | undefined) ?? null;
  }

  for (const field of ["startDate", "endDate"] as const) {
    if (!has(field)) continue;
    const value = parseDateInput(body[field]);
    if (value === undefined) return { ok: false, error: `${field} is not a valid date` };
    data[field] = value;
  }

  return { ok: true, data };
}

export function datesOutOfOrder(startDate: Date | null | undefined, endDate: Date | null | undefined): boolean {
  return Boolean(startDate && endDate && endDate.getTime() < startDate.getTime());
}

export function getMissingRequiredTorSections(sections: unknown, templateData: unknown): string[] {
  if (!Array.isArray(sections)) return [];

  const values =
    templateData && typeof templateData === "object" ? (templateData as Record<string, unknown>) : {};

  return sections.flatMap((rawSection, index) => {
    if (!rawSection || typeof rawSection !== "object") return [];

    const section = rawSection as { key?: string; name?: string; label?: string; required?: boolean };
    if (!section.required) return [];

    const key = section.key || section.name || `section_${index + 1}`;
    const label = section.label || section.name || `Section ${index + 1}`;
    const value = values[key];
    return typeof value !== "string" || isRichTextEmpty(value) ? [label] : [];
  });
}

export async function checkTorTemplate(
  templateId: string | null | undefined,
  templateData: unknown,
  { requireActive, snapshotSections }: { requireActive: boolean; snapshotSections?: unknown }
): Promise<{ error: string; status: number } | null> {
  if (!templateId) return { error: "Template is required for TOR submissions", status: 400 };

  const template = await db.query.proposalTemplates.findFirst({
    where: eq(proposalTemplates.id, templateId),
    columns: { id: true, sections: true, isActive: true },
  });
  if (!template) return { error: "Template not found", status: 404 };
  if (requireActive && !template.isActive) {
    return { error: "This template is inactive and can't be used for new proposals", status: 400 };
  }

  const missing = getMissingRequiredTorSections(snapshotSections ?? template.sections, templateData);
  return missing.length > 0 ? { error: `Required sections: ${missing.join(", ")}`, status: 400 } : null;
}

export async function getTemplateSectionsSnapshot(templateId: string | null | undefined): Promise<unknown> {
  if (!templateId) return null;
  const template = await db.query.proposalTemplates.findFirst({
    where: eq(proposalTemplates.id, templateId),
    columns: { sections: true },
  });
  return template?.sections ?? null;
}

// Changing a proposal is limited to an admin, its author, or the manager of the project it belongs to.
export async function canManageProposal(
  user: SessionUser,
  proposal: { createdBy: string; projectId: string | null }
): Promise<boolean> {
  if (user.role === "admin") return true;
  if (user.role !== "project_manager") return false;
  if (proposal.createdBy === user.id) return true;
  return proposal.projectId ? canManageProject(user, proposal.projectId) : false;
}
