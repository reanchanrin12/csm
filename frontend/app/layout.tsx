import type { Metadata } from "next";
import "./globals.css";
import { cn } from "@/lib/utils";

import { AuthProvider } from "@/lib/auth-context";
import { GlobalLoader } from "@/components/ui/global-loader";

export const metadata: Metadata = {
  title: "WINWAY - Car Showroom Management",
  description: "WINWAY Car Showroom & Sales Management System",
  icons: {
    icon: "/images/WINWAY.png",
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="km"
      className="antialiased"
      suppressHydrationWarning
    >
      <body
        className={cn(
          "min-h-screen bg-background text-foreground antialiased font-sans"
        )}
      >
        <AuthProvider>
          <GlobalLoader />
          {children}
        </AuthProvider>
      </body>
    </html>
  );
}
