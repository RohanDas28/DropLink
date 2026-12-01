import type { Metadata, Viewport } from "next";
import "./globals.css";
import { AppShell } from "@/components/AppShell";
import { DEVELOPER_BRANDING } from "@/lib/config/branding";

function resolveMetadataBase(): URL {
  const explicit =
    process.env.NEXT_PUBLIC_APP_URL ||
    process.env.VERCEL_PROJECT_PRODUCTION_URL ||
    process.env.VERCEL_URL;
  if (explicit) {
    const normalized = explicit.startsWith("http")
      ? explicit
      : `https://${explicit}`;
    try {
      return new URL(normalized);
    } catch {
      // fall through to local default
    }
  }
  return new URL("http://localhost:3000");
}

export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: dark)", color: "#040907" },
    { media: "(prefers-color-scheme: light)", color: "#f3f7f4" },
  ],
};

export const metadata: Metadata = {
  metadataBase: resolveMetadataBase(),
  applicationName: DEVELOPER_BRANDING.appName,
  title: {
    default: `${DEVELOPER_BRANDING.appName} | ${DEVELOPER_BRANDING.tagline}`,
    template: `%s | ${DEVELOPER_BRANDING.appName}`,
  },
  description: DEVELOPER_BRANDING.appDescription,
  keywords: [
    "DropLink",
    "Rohan Das",
    "rohandas28",
    "peer-to-peer file transfer",
    "WebRTC DataChannel",
    "private file sharing",
    "zero cloud storage",
  ],
  authors: [
    {
      name: DEVELOPER_BRANDING.authorName,
      url: DEVELOPER_BRANDING.portfolioUrl,
    },
  ],
  creator: DEVELOPER_BRANDING.authorName,
  publisher: DEVELOPER_BRANDING.authorName,
  alternates: {
    canonical: "/",
  },
  openGraph: {
    type: "website",
    locale: "en_US",
    url: "/",
    siteName: `${DEVELOPER_BRANDING.appName} ${DEVELOPER_BRANDING.brandByline}`,
    title: `${DEVELOPER_BRANDING.appName} | ${DEVELOPER_BRANDING.tagline}`,
    description: DEVELOPER_BRANDING.appDescription,
  },
  twitter: {
    card: "summary_large_image",
    title: `${DEVELOPER_BRANDING.appName} | ${DEVELOPER_BRANDING.tagline}`,
    description: DEVELOPER_BRANDING.appDescription,
    creator: DEVELOPER_BRANDING.handle,
  },
  robots: {
    index: true,
    follow: true,
  },
};

const themeInitScript = `
(function() {
  try {
    var saved = localStorage.getItem('droplink-theme');
    if (saved === 'light') {
      document.documentElement.classList.remove('dark');
    } else {
      document.documentElement.classList.add('dark');
    }
  } catch (e) {
    document.documentElement.classList.add('dark');
  }
})();
`;

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className="dark" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeInitScript }} />
      </head>
      <body
        suppressHydrationWarning
        className="min-h-screen antialiased selection:bg-[#4ade80]/25"
      >
        <AppShell>{children}</AppShell>
      </body>
    </html>
  );
}
