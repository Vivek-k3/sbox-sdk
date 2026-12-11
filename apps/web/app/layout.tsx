import { RootProvider } from "fumadocs-ui/provider/next";
import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import type { ReactNode } from "react";

import "./globals.css";
import { PosthogPageTracker } from "@/components/posthog-page-tracker";
import { KEYWORDS, REPO_URL, SITE_NAME, SITE_URL } from "@/lib/site";
import { cn } from "@/lib/utils";

const geistSans = localFont({
  src: "./fonts/geist/geist-latin-wght-normal.woff2",
  variable: "--font-sans",
  weight: "100 900",
});
const geistMono = localFont({
  src: "./fonts/geist-mono/geist-mono-latin-wght-normal.woff2",
  variable: "--font-mono",
  weight: "100 900",
});

// Display: an engineered-humanist grotesque, used big and tight for headlines.
const display = localFont({
  display: "swap",
  src: "./fonts/bricolage-grotesque/bricolage-grotesque-latin-wght-normal.woff2",
  variable: "--font-display",
  weight: "200 800",
});

// Data: the instrument-panel label voice — wide, mono, uppercase, tiny.
const dataMono = localFont({
  display: "swap",
  src: "./fonts/martian-mono/martian-mono-latin-wght-normal.woff2",
  variable: "--font-data",
  weight: "100 800",
});

const description =
  "Sandbox SDK (sbox-sdk) is one TypeScript API for every code sandbox provider: E2B, Daytona, Vercel, Modal, Docker and 30+ more. Swap providers by changing one import.";

export const metadata: Metadata = {
  applicationName: SITE_NAME,
  authors: [{ name: "sbox", url: REPO_URL }],
  category: "developer tools",
  description,
  keywords: KEYWORDS,
  metadataBase: new URL(SITE_URL),
  openGraph: {
    description,
    images: [
      {
        alt: "Sandbox SDK: one API, every sandbox",
        height: 630,
        url: "/og/home.png",
        width: 1200,
      },
    ],
    locale: "en_US",
    siteName: SITE_NAME,
    type: "website",
  },
  robots: { follow: true, index: true },
  title: {
    default: "Sandbox SDK: one TypeScript API for every sandbox provider",
    template: `%s | ${SITE_NAME}`,
  },
  twitter: {
    card: "summary_large_image",
    description,
    images: ["/og/home.png"],
  },
};

export const viewport: Viewport = {
  colorScheme: "dark light",
  themeColor: "#0a0a0b",
};

const RootLayout = ({ children }: { children: ReactNode }) => (
  <html
    lang="en"
    suppressHydrationWarning
    className={cn(
      "scroll-smooth touch-manipulation font-sans antialiased",
      geistSans.variable,
      geistMono.variable,
      display.variable,
      dataMono.variable
    )}
  >
    <body className="flex min-h-full flex-col">
      <RootProvider search={{ options: { api: "/search" } }}>
        <PosthogPageTracker />
        {children}
      </RootProvider>
    </body>
  </html>
);

export default RootLayout;
