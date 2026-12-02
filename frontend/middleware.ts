import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

interface JwtPayload {
  id: string;
  username: string;
  role: string;
  exp?: number;
}

function decodeJwtPayload(token: string): JwtPayload | null {
  try {
    const cleanToken = decodeURIComponent(token.trim());
    const parts = cleanToken.split(".");
    if (parts.length !== 3) return null;
    const payloadBase64 = parts[1];
    if (!payloadBase64) return null;

    // Standardize base64url to base64 with padding
    let base64 = payloadBase64.replace(/-/g, "+").replace(/_/g, "/");
    while (base64.length % 4) {
      base64 += "=";
    }

    let jsonStr: string;
    if (typeof atob === "function") {
      const binary = atob(base64);
      const bytes = Uint8Array.from(binary, (m) => m.charCodeAt(0));
      jsonStr = new TextDecoder().decode(bytes);
    } else {
      jsonStr = Buffer.from(base64, "base64").toString("utf8");
    }

    const parsed = JSON.parse(jsonStr);

    // Check expiration
    if (parsed.exp && parsed.exp < Math.floor(Date.now() / 1000)) {
      return null; // Expired
    }
    return parsed as JwtPayload;
  } catch {
    return null;
  }
}

/**
 * Role-based access rules for protected route prefixes.
 * SUPER_ADMIN has unrestricted access to all routes.
 */
const roleAccessRules: { prefix: string; allowedRoles: string[] }[] = [
  { prefix: "/settings", allowedRoles: ["SUPER_ADMIN", "ADMIN"] },
  { prefix: "/users", allowedRoles: ["SUPER_ADMIN", "ADMIN"] },
  { prefix: "/employees", allowedRoles: ["SUPER_ADMIN", "ADMIN", "ACCOUNTANT"] },
  { prefix: "/finance", allowedRoles: ["SUPER_ADMIN", "ADMIN", "ACCOUNTANT"] },
  { prefix: "/logistics", allowedRoles: ["SUPER_ADMIN", "ADMIN", "STOCK_CONTROLLER", "ACCOUNTANT"] },
  { prefix: "/shipping", allowedRoles: ["SUPER_ADMIN", "ADMIN", "STOCK_CONTROLLER", "ACCOUNTANT"] },
  { prefix: "/tracking-shipping", allowedRoles: ["SUPER_ADMIN", "ADMIN", "STOCK_CONTROLLER", "ACCOUNTANT"] },
  { prefix: "/transfers", allowedRoles: ["SUPER_ADMIN", "ADMIN", "STOCK_CONTROLLER", "SALE"] },
  { prefix: "/reports/sales", allowedRoles: ["SUPER_ADMIN", "ADMIN", "SALE", "ACCOUNTANT"] },
  { prefix: "/reports/expenses", allowedRoles: ["SUPER_ADMIN", "ADMIN", "ACCOUNTANT"] },
  { prefix: "/reports/inventory", allowedRoles: ["SUPER_ADMIN", "ADMIN", "STOCK_CONTROLLER", "ACCOUNTANT"] },
  { prefix: "/reports/logistics", allowedRoles: ["SUPER_ADMIN", "ADMIN", "STOCK_CONTROLLER", "ACCOUNTANT"] },
  { prefix: "/reports/loans", allowedRoles: ["SUPER_ADMIN", "ADMIN", "ACCOUNTANT"] },
  { prefix: "/reports/history-payment", allowedRoles: ["SUPER_ADMIN", "ADMIN", "ACCOUNTANT"] },
  { prefix: "/reports/bank-payment", allowedRoles: ["SUPER_ADMIN", "ADMIN", "ACCOUNTANT"] },
  { prefix: "/reports/other-expenses", allowedRoles: ["SUPER_ADMIN", "ADMIN", "ACCOUNTANT"] },
  { prefix: "/reports/repairs", allowedRoles: ["SUPER_ADMIN", "ADMIN", "ACCOUNTANT", "TECHNICIAN", "STOCK_CONTROLLER"] },
  { prefix: "/repairinfo", allowedRoles: ["SUPER_ADMIN", "ADMIN", "ACCOUNTANT", "TECHNICIAN", "STOCK_CONTROLLER"] },
  { prefix: "/repairs", allowedRoles: ["SUPER_ADMIN", "ADMIN", "ACCOUNTANT", "TECHNICIAN", "STOCK_CONTROLLER"] },
];

export function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // 1. Skip static assets, Next.js system routes, and public files
  if (
    pathname.startsWith("/_next") ||
    pathname.startsWith("/api") ||
    pathname.startsWith("/favicon.ico") ||
    pathname.startsWith("/images") ||
    /\.(?:ico|png|jpg|jpeg|svg|gif|webp|woff|woff2|ttf|eot|css|js|map)$/i.test(pathname)
  ) {
    return NextResponse.next();
  }

  const token = request.cookies.get("csm_token")?.value;
  const refreshToken = request.cookies.get("csm_refresh_token")?.value;
  let user = token ? decodeJwtPayload(token) : null;

  // Fallback to refresh token if access token has expired
  if (!user && refreshToken) {
    user = decodeJwtPayload(refreshToken);
  }

  // 2. Handle /login page
  if (pathname === "/login") {
    if (request.nextUrl.searchParams.has("logout")) {
      const response = NextResponse.next();
      const isHttps = request.nextUrl.protocol === "https:" || request.headers.get("x-forwarded-proto") === "https";
      const clearOpts = {
        path: "/",
        expires: new Date(0),
        maxAge: 0,
        httpOnly: true,
        sameSite: "lax" as const,
        secure: isHttps,
      };
      response.cookies.delete("csm_token");
      response.cookies.delete("csm_refresh_token");
      response.cookies.set("csm_token", "", clearOpts);
      response.cookies.set("csm_refresh_token", "", clearOpts);
      return response;
    }
    // Only auto-redirect away from /login if the access token itself is still valid.
    // Never redirect solely on refreshToken — otherwise an expired access token causes
    // a / -> /login -> / redirect loop and a blank screen.
    const validAccessUser = token ? decodeJwtPayload(token) : null;
    if (validAccessUser) {
      // Already authenticated -> Redirect to Dashboard
      return NextResponse.redirect(new URL("/", request.url));
    }
    return NextResponse.next();
  }

  // 3. Protected Dashboard Pages: Redirect unauthenticated requests to /login
  if (!user) {
    const loginUrl = new URL("/login", request.url);
    if (pathname !== "/") {
      loginUrl.searchParams.set("redirect", pathname);
    }
    const response = NextResponse.redirect(loginUrl);
    // Clear stale or expired cookie if it was present
    if (token) {
      response.cookies.delete("csm_token");
    }
    if (refreshToken) {
      response.cookies.delete("csm_refresh_token");
    }
    return response;
  }

  // 4. Server-side RBAC Permission check
  const normalizedRole = user.role?.toUpperCase() || "";
  if (normalizedRole !== "SUPER_ADMIN") {
    for (const rule of roleAccessRules) {
      if (pathname.startsWith(rule.prefix) && !rule.allowedRoles.includes(normalizedRole)) {
        // Unauthorized access -> Redirect back to Dashboard
        return NextResponse.redirect(new URL("/", request.url));
      }
    }
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    /*
     * Match all request paths except:
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     */
    "/((?!_next/static|_next/image|favicon.ico).*)",
  ],
};
