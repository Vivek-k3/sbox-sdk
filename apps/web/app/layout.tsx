import { RootProvider } from "fumadocs-ui/provider/next";
import type { Metadata, Viewport } from "next";
import {
  Bricolage_Grotesque,
  Geist,
  Geist_Mono,
  Martian_Mono,
} from "next/font/google";
import type { ReactNode } from "react";

import "./globals.css";
import { PosthogPageTracker } from "@/components/posthog-page-tracker";
import { KEYWORDS, REPO_URL, SITE_NAME, SITE_URL } from "@/lib/site";
import { cn } from "@/lib/utils";

const geistSans = Geist({ subsets: ["latin"], variable: "--font-sans" });
const geistMono = Geist_Mono({ subsets: ["latin"], variable: "--font-mono" });

// Display: an engineered-humanist grotesque, used big and tight for headlines.
const display = Bricolage_Grotesque({
  display: "swap",
  subsets: ["latin"],
  variable: "--font-display",
  weight: ["500", "600", "700"],
});

// Data: the instrument-panel label voice — wide, mono, uppercase, tiny.
const dataMono = Martian_Mono({
  display: "swap",
  subsets: ["latin"],
  variable: "--font-data",
  weight: ["500", "600"],
});

const description =
  "Track and cap sandbox spend for each of your customers. Tag each create with a customer ID, see estimated spend per customer, and refuse new sandboxes past a budget. Built on sbox-sdk, the open-source TypeScript sandbox SDK.";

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
        alt: "Sandbox SDK: sandbox spend per customer",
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
    default: "Sandbox SDK: track and cap sandbox spend per customer",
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
