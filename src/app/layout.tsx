import type { Metadata } from "next";
import "./globals.css";
import { AppShell } from "@/components/AppShell";

export const metadata: Metadata = {
  title: "DropLink — Send files. Not uploads.",
  description:
    "Private peer-to-peer transfers with no cloud storage.",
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
