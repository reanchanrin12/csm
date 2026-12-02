"use client";

import React, { createContext, useContext, useState, useEffect } from "react";
import { useRouter, usePathname } from "next/navigation";
import { authService, ApiError } from "./api";
import type { AuthUser, LoginDto } from "@csm/contracts";

interface AuthContextType {
  user: AuthUser | null;
  loading: boolean;
  login: (dto: LoginDto) => Promise<void>;
  logout: () => Promise<void>;
  isAuthenticated: boolean;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [loading, setLoading] = useState(true);
  const router = useRouter();
  const pathname = usePathname();

  useEffect(() => {
    if (pathname === "/login") {
      if (typeof window !== "undefined" && window.location.search.includes("logout")) {
        localStorage.removeItem("csm_token");
        localStorage.removeItem("csm_refresh_token");
        setUser(null);
      }
      setLoading(false);
      return;
    }

    async function loadUser() {
      let token = typeof window !== "undefined" ? localStorage.getItem("csm_token") : null;
      if (!token && typeof document !== "undefined") {
        const match = document.cookie.match(/(?:^|;\s*)csm_token=([^;]+)/);
        if (match && match[1]) {
          token = decodeURIComponent(match[1]);
          localStorage.setItem("csm_token", token);
        }
      }

      try {
        if (token && typeof document !== "undefined" && !document.cookie.includes("csm_token=")) {
          document.cookie = `csm_token=${encodeURIComponent(token)}; path=/; max-age=604800; SameSite=Lax`;
        }
        const currentUser = await authService.getMe();
        setUser(currentUser);
      } catch {
        // Access token expired or missing — try refreshing with 30-day refresh token first
        try {
          const storedRefreshToken =
            typeof window !== "undefined" ? localStorage.getItem("csm_refresh_token") : null;
          const refreshed = await authService.refreshToken(storedRefreshToken || undefined);
          if (refreshed?.accessToken && refreshed?.user) {
            localStorage.setItem("csm_token", refreshed.accessToken);
            document.cookie = `csm_token=${encodeURIComponent(refreshed.accessToken)}; path=/; max-age=604800; SameSite=Lax`;
            if (refreshed.refreshToken) {
              localStorage.setItem("csm_refresh_token", refreshed.refreshToken);
              document.cookie = `csm_refresh_token=${encodeURIComponent(refreshed.refreshToken)}; path=/; max-age=2592000; SameSite=Lax`;
            }
            setUser(refreshed.user);
            return;
          }
        } catch {
          // Refresh also failed — session is genuinely invalid
        }

        localStorage.removeItem("csm_token");
        localStorage.removeItem("csm_refresh_token");
        setUser(null);
        if (pathname !== "/login" && typeof window !== "undefined") {
          // Use full navigation with ?logout=true so middleware clears httpOnly cookies
          window.location.href = "/login?logout=true";
        }
      } finally {
        setLoading(false);
      }
    }

    loadUser();
  }, [pathname, router]);

  // Silent background token refresh every 30 minutes to maintain persistent session
  useEffect(() => {
    if (!user) return;

    const interval = setInterval(async () => {
      try {
        const storedRefreshToken = typeof window !== "undefined" ? localStorage.getItem("csm_refresh_token") : null;
        const res = await authService.refreshToken(storedRefreshToken || undefined);
        if (res.accessToken) {
          localStorage.setItem("csm_token", res.accessToken);
          document.cookie = `csm_token=${encodeURIComponent(res.accessToken)}; path=/; max-age=604800; SameSite=Lax`;
          if (res.refreshToken) {
            localStorage.setItem("csm_refresh_token", res.refreshToken);
            document.cookie = `csm_refresh_token=${encodeURIComponent(res.refreshToken)}; path=/; max-age=2592000; SameSite=Lax`;
          }
          setUser(res.user);
        }
      } catch {
        // Silently ignore background refresh failures
      }
    }, 30 * 60 * 1000); // 30 minutes

    return () => clearInterval(interval);
  }, [user]);

  const login = async (dto: LoginDto) => {
    setLoading(true);
    try {
      const res = await authService.login(dto);
      localStorage.setItem("csm_token", res.accessToken);
      // Ensure cookie is available for middleware
      document.cookie = `csm_token=${encodeURIComponent(res.accessToken)}; path=/; max-age=604800; SameSite=Lax`;
      if (res.refreshToken) {
        localStorage.setItem("csm_refresh_token", res.refreshToken);
        document.cookie = `csm_refresh_token=${encodeURIComponent(res.refreshToken)}; path=/; max-age=2592000; SameSite=Lax`;
      }
      setUser(res.user);
      router.replace("/");
    } finally {
      setLoading(false);
    }
  };

  const logout = async () => {
    try {
      await authService.logout();
    } catch {
      // Proceed even if network request fails
    } finally {
      localStorage.removeItem("csm_token");
      localStorage.removeItem("csm_refresh_token");
      document.cookie = "csm_token=; path=/; expires=Thu, 01 Jan 1970 00:00:00 UTC; max-age=0; SameSite=Lax;";
      document.cookie = "csm_token=; path=/; expires=Thu, 01 Jan 1970 00:00:00 UTC; max-age=0;";
      document.cookie = "csm_refresh_token=; path=/; expires=Thu, 01 Jan 1970 00:00:00 UTC; max-age=0; SameSite=Lax;";
      document.cookie = "csm_refresh_token=; path=/; expires=Thu, 01 Jan 1970 00:00:00 UTC; max-age=0;";
      setUser(null);
      if (typeof window !== "undefined") {
        window.location.href = "/login?logout=true";
      }
    }
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        loading,
        login,
        logout,
        isAuthenticated: Boolean(user),
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return context;
}
