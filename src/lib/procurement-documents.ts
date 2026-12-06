import "server-only";

import { R2_PUBLIC_URL } from "@/lib/storage";

export function procurementDocumentKey(url: string): string {
  if (R2_PUBLIC_URL && url.startsWith(`${R2_PUBLIC_URL}/`)) {
    return url.slice(R2_PUBLIC_URL.length + 1);
  }
  if (url.startsWith("/uploads/")) {
    return url.slice("/uploads/".length);
  }
  return url.replace(/^https?:\/\/[^/]+\//, "");
}
