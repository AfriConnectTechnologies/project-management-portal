import { parseText } from "@/lib/validation";

const VENDOR_TEXT_FIELDS = {
  contactPerson: 255,
  email: 255,
  phone: 50,
  address: 10_000,
  website: 500,
  taxId: 120,
  bankAccountName: 255,
  bankAccountNumber: 120,
  bankName: 255,
  category: 120,
  notes: 10_000,
} as const;

type VendorTextField = keyof typeof VENDOR_TEXT_FIELDS;

// Only the fields present in the body are returned, so an update never clears what it wasn't sent.
export function parseVendorFields(
  body: Record<string, unknown>
): { values: Partial<Record<VendorTextField, string | null>> & { name?: string; isActive?: boolean } } | { error: string } {
  const values: Partial<Record<VendorTextField, string | null>> & { name?: string; isActive?: boolean } = {};

  if (Object.prototype.hasOwnProperty.call(body, "name")) {
    const name = parseText(body.name, 255);
    if (!name) {
      return { error: "Vendor name is required and must be at most 255 characters" };
    }
    values.name = name;
  }

  for (const [field, maxLength] of Object.entries(VENDOR_TEXT_FIELDS) as Array<[VendorTextField, number]>) {
    if (!Object.prototype.hasOwnProperty.call(body, field)) continue;
    const value = parseText(body[field], maxLength);
    if (value === undefined) {
      return { error: `${field} must be text of at most ${maxLength} characters` };
    }
    values[field] = value;
  }

  if (Object.prototype.hasOwnProperty.call(body, "isActive")) {
    if (typeof body.isActive !== "boolean") {
      return { error: "isActive must be true or false" };
    }
    values.isActive = body.isActive;
  }

  return { values };
}
