"use client";

import React, { useEffect } from "react";
import { usePathname, useRouter } from "next/navigation";
import { useAuth } from "@/lib/auth-context";
import { AccessDenied } from "@/components/access-denied";
import { isRouteAllowed } from "@/lib/rbac";
import { Loader2 } from "lucide-react";

export function RouteGuard({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  const pathname = usePathname();
  const router = useRouter();

  useEffect(() => {
    // If finished loading and NO authenticated user, hard-redirect to /login?logout=true
    // so server middleware clears any stale httpOnly cookies and prevents redirect loops.
    if (!loading && !user && typeof window !== "undefined") {
      const redirectUrl =
        pathname && pathname !== "/"
          ? `/login?logout=true&redirect=${encodeURIComponent(pathname)}`
          : "/login?logout=true";
      window.location.href = redirectUrl;
    }
  }, [loading, user, pathname, router]);

  // 1. While auth state is verifying, NEVER expose or flash page content
  if (loading) {
    return (
      <div className="min-h-[60vh] flex flex-col items-center justify-center space-y-3">
        <Loader2 className="h-8 w-8 animate-spin text-[#1c3d73]" />
        <span className="text-xs text-slate-500 font-medium">Verifying authorization...</span>
      </div>
    );
  }

  // 2. Unauthenticated: prevent rendering anything while redirecting
  if (!user) {
    return null;
  }

  // 3. Authenticated: check role-based permissions
  if (!isRouteAllowed(pathname, user.role)) {
    return <AccessDenied userRole={user.role} />;
  }

  return <>{children}</>;
}
