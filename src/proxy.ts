import { NextRequest, NextResponse } from "next/server";
import { jwtVerify } from "jose";

const COOKIE_NAME = "session";
const DEFAULT_AUTH_ME_TIMEOUT_MS = 4000;
const MIN_AUTH_ME_TIMEOUT_MS = 100;

const parsedAuthMeTimeoutMs = Number.parseInt(process.env.AUTH_ME_TIMEOUT_MS ?? "", 10);
const AUTH_ME_TIMEOUT_MS =
  Number.isFinite(parsedAuthMeTimeoutMs) && parsedAuthMeTimeoutMs > 0
    ? Math.max(parsedAuthMeTimeoutMs, MIN_AUTH_ME_TIMEOUT_MS)
    : DEFAULT_AUTH_ME_TIMEOUT_MS;

const PUBLIC_PAGE_PREFIXES = ["/login", "/verify-otp", "/donor-portal"];
const FILE_PATH = /\.[a-z0-9]+$/i;
const DONOR_BLOCKED_PREFIXES = ["/procurement", "/donors", "/proposals", "/financials"];
const ADMIN_ONLY_PREFIXES = ["/users"];

type SessionClaims = { userId: string; pwc?: boolean; purpose?: string };
type SessionState = "valid" | "must_change_password" | "invalid" | "unknown";
type SessionCheck = { state: SessionState; role?: string };

function matchesPrefix(pathname: string, prefixes: string[]): boolean {
  return prefixes.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

async function verifySessionForEdge(token: string, secret: string): Promise<SessionClaims | null> {
  try {
    const key = new TextEncoder().encode(secret);
    const { payload } = await jwtVerify(token, key);
    const claims = payload as SessionClaims;
    return typeof claims.userId === "string" && !claims.purpose ? claims : null;
  } catch {
    return null;
  }
}

// Behind a reverse proxy the public URL may be HTTPS with a certificate this process does not
// trust, so the session check talks to the app directly on its own port.
function internalOrigin(request: NextRequest): string {
  const port = process.env.PORT || request.nextUrl.port || "3000";
  return `http://127.0.0.1:${port}`;
}

async function checkSession(request: NextRequest): Promise<SessionCheck> {
  const cookie = request.headers.get("cookie");
  if (!cookie) {
    return { state: "invalid" };
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), AUTH_ME_TIMEOUT_MS);
  try {
    const response = await fetch(new URL("/api/auth/me", internalOrigin(request)), {
      headers: { cookie },
      cache: "no-store",
      signal: controller.signal,
    });

    if (response.status === 401) {
      return { state: "invalid" };
    }
    if (!response.ok) {
      return { state: "unknown" };
    }

    const data = (await response.json()) as { user?: { mustChangePassword?: boolean; role?: string } | null };
    if (!data.user) {
      return { state: "invalid" };
    }
    return {
      state: data.user.mustChangePassword ? "must_change_password" : "valid",
      role: data.user.role,
    };
  } catch {
    return { state: "unknown" };
  } finally {
    clearTimeout(timeoutId);
  }
}

function redirectTo(request: NextRequest, pathname: string, clearCookie = false): NextResponse {
  const response = NextResponse.redirect(new URL(pathname, request.url));
  if (clearCookie) {
    response.cookies.delete(COOKIE_NAME);
  }
  return response;
}

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const token = request.cookies.get(COOKIE_NAME)?.value;
  const secret = process.env.SESSION_SECRET;

  const isApiAuth = pathname === "/api/auth" || pathname.startsWith("/api/auth/");
  const isApiRoute = pathname === "/api" || pathname.startsWith("/api/");
  const isPublicPage = PUBLIC_PAGE_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
  const isAuthPage = pathname === "/login" || pathname.startsWith("/login/");

  if (isApiAuth || (!isApiRoute && FILE_PATH.test(pathname))) {
    return NextResponse.next();
  }

  const claims = token && secret ? await verifySessionForEdge(token, secret) : null;

  if (isApiRoute) {
    if (claims?.pwc) {
      return NextResponse.json({ error: "Change your password before continuing" }, { status: 403 });
    }
    return NextResponse.next();
  }

  if (pathname === "/" && !claims) {
    return NextResponse.next();
  }

  if (!claims) {
    if (isPublicPage) {
      return NextResponse.next();
    }
    return redirectTo(request, "/login", Boolean(token));
  }

  if (pathname.startsWith("/donor-portal")) {
    return NextResponse.next();
  }

  const { state, role } = await checkSession(request);

  if (state === "invalid") {
    if (isPublicPage) {
      const response = NextResponse.next();
      response.cookies.delete(COOKIE_NAME);
      return response;
    }
    return redirectTo(request, "/login", true);
  }

  if (state === "must_change_password" && pathname !== "/profile") {
    return redirectTo(request, "/profile");
  }

  if (state === "valid" && (isAuthPage || pathname === "/")) {
    return redirectTo(request, "/dashboard");
  }

  if (
    (role === "donor" && matchesPrefix(pathname, DONOR_BLOCKED_PREFIXES)) ||
    (role && role !== "admin" && matchesPrefix(pathname, ADMIN_ONLY_PREFIXES))
  ) {
    return redirectTo(request, "/dashboard");
  }

  return NextResponse.next();
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|public).*)"],
};
