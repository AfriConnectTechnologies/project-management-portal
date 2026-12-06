import { parseText } from "@/lib/validation";

export type TemplateSection = {
  key: string;
  label: string;
  name?: string;
  type?: string;
  placeholder?: string;
  required?: boolean;
};

export function parseTemplateSections(value: unknown): { ok: true; sections: TemplateSection[] } | { ok: false; error: string } {
  if (!Array.isArray(value) || value.length === 0) {
    return { ok: false, error: "At least one section is required" };
  }
  if (value.length > 100) {
    return { ok: false, error: "A template can have at most 100 sections" };
  }

  const sections: TemplateSection[] = [];
  const keys = new Set<string>();
  for (const [index, raw] of value.entries()) {
    const position = index + 1;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { ok: false, error: `Section ${position} must be an object with a key and a label` };
    }
    const entry = raw as Record<string, unknown>;
    const key = typeof entry.key === "string" ? entry.key.trim() : "";
    const label = typeof entry.label === "string" ? entry.label.trim() : "";
    if (!key || key.length > 100 || !label || label.length > 255) {
      return { ok: false, error: `Section ${position} needs a key (up to 100 characters) and a label (up to 255)` };
    }
    if (keys.has(key)) {
      return { ok: false, error: `Section key "${key}" is used more than once` };
    }
    if (entry.required !== undefined && typeof entry.required !== "boolean") {
      return { ok: false, error: `Section ${position}: required must be true or false` };
    }
    for (const field of ["placeholder", "name", "type"] as const) {
      if (entry[field] !== undefined && entry[field] !== null && typeof entry[field] !== "string") {
        return { ok: false, error: `Section ${position}: ${field} must be text` };
      }
    }
    keys.add(key);
    sections.push({
      key,
      label,
      ...(typeof entry.name === "string" && entry.name ? { name: entry.name.slice(0, 255) } : {}),
      ...(typeof entry.type === "string" && entry.type ? { type: entry.type.slice(0, 50) } : {}),
      ...(typeof entry.placeholder === "string" && entry.placeholder ? { placeholder: entry.placeholder.slice(0, 1000) } : {}),
      ...(entry.required === true ? { required: true } : {}),
    });
  }
  return { ok: true, sections };
}

export type TemplateInput = {
  name?: string;
  description?: string | null;
  category?: string | null;
  sections?: TemplateSection[];
  isActive?: boolean;
};

export function parseTemplateInput(
  body: unknown,
  partial: boolean
): { ok: true; data: TemplateInput } | { ok: false; error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "Invalid request body" };
  }
  const input = body as Record<string, unknown>;
  const has = (key: string) => !partial || input[key] !== undefined;
  const data: TemplateInput = {};

  if (has("name")) {
    const name = parseText(input.name, 255);
    if (!name) return { ok: false, error: "Template name is required (up to 255 characters)" };
    data.name = name;
  }
  if (has("description")) {
    const description = parseText(input.description, 5000);
    if (description === undefined) return { ok: false, error: "Description must be text" };
    data.description = description;
  }
  if (has("category")) {
    const category = parseText(input.category, 100);
    if (category === undefined) return { ok: false, error: "Category must be text of up to 100 characters" };
    data.category = category;
  }
  if (has("sections")) {
    const sections = parseTemplateSections(input.sections);
    if (!sections.ok) return sections;
    data.sections = sections.sections;
  }
  if (input.isActive !== undefined) {
    if (typeof input.isActive !== "boolean") return { ok: false, error: "isActive must be true or false" };
    data.isActive = input.isActive;
  }
  return { ok: true, data };
}
