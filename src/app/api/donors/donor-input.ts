import { and, eq, ne, sql } from "drizzle-orm";
import { db, disbursementLogs, donors, donorTypeEnum, expenditures, projectDonors, projects, proposals, reportingTransactions } from "@/db";
import { parseAmount, parseText } from "@/lib/validation";

type DonorType = (typeof donorTypeEnum.enumValues)[number];

export type DonorInput = {
  name?: string;
  type?: DonorType;
  contactPerson?: string | null;
  email?: string | null;
  phone?: string | null;
  address?: string | null;
  website?: string | null;
  grantTypes?: string | null;
  focusAreas?: string | null;
  averageGrantSize?: number | null;
  notes?: string | null;
  isActive?: boolean;
};

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const OPTIONAL_TEXT_FIELDS = [
  ["contactPerson", 255],
  ["phone", 50],
  ["address", 5000],
  ["website", 500],
  ["grantTypes", 5000],
  ["focusAreas", 5000],
  ["notes", 10000],
] as const;

// With partial=true only the fields present in the body are validated and returned (for PUT).
export function parseDonorInput(
  body: unknown,
  partial: boolean
): { ok: true; data: DonorInput } | { ok: false; error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "Invalid request body" };
  }
  const input = body as Record<string, unknown>;
  const has = (key: string) => !partial || key in input;
  const data: DonorInput = {};

  if (has("name")) {
    const name = parseText(input.name, 255);
    if (!name) return { ok: false, error: "Name is required (up to 255 characters)" };
    data.name = name;
  }

  if (has("type")) {
    if (typeof input.type !== "string" || !donorTypeEnum.enumValues.includes(input.type as DonorType)) {
      return { ok: false, error: `Type must be one of: ${donorTypeEnum.enumValues.join(", ")}` };
    }
    data.type = input.type as DonorType;
  }

  if (has("email")) {
    const email = parseText(input.email, 255);
    if (email === undefined || (email !== null && !EMAIL_PATTERN.test(email))) {
      return { ok: false, error: "Email address is not valid" };
    }
    data.email = email;
  }

  for (const [field, maxLength] of OPTIONAL_TEXT_FIELDS) {
    if (!has(field)) continue;
    const value = parseText(input[field], maxLength);
    if (value === undefined) {
      return { ok: false, error: `${field} must be text of up to ${maxLength} characters` };
    }
    data[field] = value;
  }

  if (has("averageGrantSize")) {
    const raw = input.averageGrantSize;
    if (raw === null || raw === undefined || raw === "") {
      data.averageGrantSize = null;
    } else {
      const amount = parseAmount(raw, { allowZero: true });
      if (amount === null) {
        return { ok: false, error: "Average grant size must be a non-negative amount" };
      }
      data.averageGrantSize = amount;
    }
  }

  if ("isActive" in input && input.isActive !== undefined) {
    if (typeof input.isActive !== "boolean") {
      return { ok: false, error: "isActive must be true or false" };
    }
    data.isActive = input.isActive;
  }

  return { ok: true, data };
}

export async function findDonorWithName(name: string, excludeId?: string) {
  return db.query.donors.findFirst({
    where: excludeId
      ? and(sql`lower(${donors.name}) = lower(${name})`, ne(donors.id, excludeId))
      : sql`lower(${donors.name}) = lower(${name})`,
    columns: { id: true },
  });
}

export async function isDonorInUse(donorId: string): Promise<boolean> {
  const references = await Promise.all([
    db.query.projects.findFirst({ where: eq(projects.donorId, donorId), columns: { id: true } }),
    db.query.projectDonors.findFirst({ where: eq(projectDonors.donorId, donorId), columns: { id: true } }),
    db.query.expenditures.findFirst({ where: eq(expenditures.donorId, donorId), columns: { id: true } }),
    db.query.disbursementLogs.findFirst({ where: eq(disbursementLogs.donorId, donorId), columns: { id: true } }),
    db.query.proposals.findFirst({ where: eq(proposals.donorId, donorId), columns: { id: true } }),
    db.query.reportingTransactions.findFirst({ where: eq(reportingTransactions.donorId, donorId), columns: { id: true } }),
  ]);
  return references.some(Boolean);
}
