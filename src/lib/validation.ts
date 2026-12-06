export { isUuid } from "@/lib/reports/http";

// Amount columns are Postgres int4.
export const MAX_AMOUNT = 2_000_000_000;

const PLAIN_NUMBER = /^-?\d+(\.\d+)?$/;

export type AmountOptions = { allowZero?: boolean; allowNegative?: boolean; max?: number };

export function parseAmount(value: unknown, options: AmountOptions = {}): number | null {
  let numeric: number;
  if (typeof value === "number") {
    numeric = value;
  } else if (typeof value === "string" && PLAIN_NUMBER.test(value.trim())) {
    numeric = Number(value.trim());
  } else {
    return null;
  }

  if (!Number.isFinite(numeric)) return null;
  const rounded = Math.round(numeric);
  const max = options.max ?? MAX_AMOUNT;
  if (Math.abs(rounded) > max) return null;
  if (rounded < 0 && !options.allowNegative) return null;
  if (rounded === 0 && !options.allowZero) return null;
  return rounded;
}

/** undefined = invalid input, null = explicitly empty. */
export function parseDateInput(value: unknown): Date | null | undefined {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string" && !(value instanceof Date)) return undefined;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return undefined;
  // new Date("2026-02-30") silently rolls over to March 2; reject dates that don't exist.
  const dayMatch = typeof value === "string" ? /^(\d{4})-(\d{2})-(\d{2})/.exec(value) : null;
  if (dayMatch) {
    const [, y, m, d] = dayMatch.map(Number);
    const calendarDay = new Date(Date.UTC(y, m - 1, d));
    if (calendarDay.getUTCMonth() !== m - 1 || calendarDay.getUTCDate() !== d) return undefined;
  }
  const year = date.getUTCFullYear();
  if (year < 1900 || year > 2200) return undefined;
  return date;
}

/** Trimmed text, null when empty, undefined when not a string or longer than maxLength. */
export function parseText(value: unknown, maxLength: number): string | null | undefined {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > maxLength) return undefined;
  return trimmed;
}

/** Drizzle wraps driver errors, so the Postgres code can sit on error.cause. */
export function pgErrorCode(error: unknown): string | undefined {
  const candidates = [error, (error as { cause?: unknown } | null)?.cause];
  for (const candidate of candidates) {
    const code = (candidate as { code?: unknown } | null)?.code;
    if (typeof code === "string") return code;
  }
  return undefined;
}

export const PG_UNIQUE_VIOLATION = "23505";
export const PG_FOREIGN_KEY_VIOLATION = "23503";
export const PG_NUMERIC_OUT_OF_RANGE = "22003";

const configuredUploadLimit = Number.parseInt(process.env.MAX_UPLOAD_BYTES ?? "", 10);
export const MAX_UPLOAD_BYTES =
  Number.isFinite(configuredUploadLimit) && configuredUploadLimit > 0 ? configuredUploadLimit : 25 * 1024 * 1024;

const UPLOAD_CONTENT_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  csv: "text/csv",
  txt: "text/plain",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  zip: "application/zip",
};

export type UploadCheck =
  | { ok: true; extension: string; contentType: string }
  | { ok: false; error: string };

// The stored content type comes from the extension, never from the browser, so an uploaded
// file cannot be served back as HTML or script.
export function checkUpload(file: { name: string; size: number }, allowedExtensions?: readonly string[]): UploadCheck {
  const extension = file.name.includes(".") ? file.name.split(".").pop()!.toLowerCase() : "";
  const allowed = allowedExtensions ?? Object.keys(UPLOAD_CONTENT_TYPES);
  if (!extension || !allowed.includes(extension) || !UPLOAD_CONTENT_TYPES[extension]) {
    return { ok: false, error: `File type not allowed. Allowed types: ${allowed.join(", ")}` };
  }
  if (file.size <= 0) {
    return { ok: false, error: "File is empty" };
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    return { ok: false, error: `File is larger than ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB` };
  }
  return { ok: true, extension, contentType: UPLOAD_CONTENT_TYPES[extension] };
}
