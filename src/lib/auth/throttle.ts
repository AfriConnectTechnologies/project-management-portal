import "server-only";

const WINDOW_MS = 15 * 60 * 1000;
const MAX_TRACKED_KEYS = 10_000;

// In-memory is enough: the portal runs as a single Node process per server.
const failures = new Map<string, { count: number; resetAt: number }>();

function pruneExpired(now: number): void {
  for (const [key, entry] of failures) {
    if (entry.resetAt <= now) failures.delete(key);
  }
}

export function loginLockedForSeconds(key: string, maxFailures: number): number {
  const entry = failures.get(key);
  if (!entry) return 0;
  const remainingMs = entry.resetAt - Date.now();
  if (remainingMs <= 0) {
    failures.delete(key);
    return 0;
  }
  return entry.count >= maxFailures ? Math.ceil(remainingMs / 1000) : 0;
}

export function recordLoginFailure(key: string): void {
  const now = Date.now();
  if (failures.size >= MAX_TRACKED_KEYS) {
    pruneExpired(now);
  }
  const entry = failures.get(key);
  if (!entry || entry.resetAt <= now) {
    failures.set(key, { count: 1, resetAt: now + WINDOW_MS });
    return;
  }
  entry.count += 1;
}

export function clearLoginFailures(key: string): void {
  failures.delete(key);
}
