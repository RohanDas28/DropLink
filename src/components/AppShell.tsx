"use client";

import { useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  Bell,
  Download,
  ExternalLink,
  Layers,
  Menu,
  Moon,
  Send,
  Settings,
  ShieldCheck,
  Sun,
  User,
  Users,
  X,
} from "lucide-react";
import { BrandLogo } from "@/components/BrandLogo";
import { DEVELOPER_BRANDING } from "@/lib/config/branding";

function subscribeTheme(callback: () => void): () => void {
  const observer = new MutationObserver(callback);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["class"],
  });
  return () => observer.disconnect();
}

function getThemeSnapshot(): boolean {
  return document.documentElement.classList.contains("dark");
}

function getServerThemeSnapshot(): boolean {
  return true;
}

const PRIMARY_NAV = [
  { href: "/", match: ["/", "/send"], label: "Send", icon: Send },
  { href: "/receive", match: ["/receive"], label: "Receive", icon: Download },
  { href: "/join", match: ["/join"], label: "Join", icon: Users },
];

const SECONDARY_NAV = [
  {
    href: "/transfers",
    match: ["/transfers", "/room"],
    label: "Transfers",
    icon: Layers,
  },
  {
    href: "/settings",
    match: ["/settings"],
    label: "Settings",
    icon: Settings,
  },
];

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [noticeOpen, setNoticeOpen] = useState(false);
  const dark = useSyncExternalStore(
    subscribeTheme,
    getThemeSnapshot,
    getServerThemeSnapshot
  );

  const toggleTheme = () => {
    const next = !dark;
    document.documentElement.classList.toggle("dark", next);
    try {
      localStorage.setItem("droplink-theme", next ? "dark" : "light");
    } catch {
      // ignore
    }
  };

  const isRouteActive = (matches: string[]) => {
    if (matches.includes("/room") && pathname.startsWith("/room/")) return true;
    return matches.includes(pathname);
  };

  const themeLabel = dark ? "Switch to light mode" : "Switch to dark mode";

  const SidebarContent = (
    <div className="flex h-full flex-col px-3.5 py-6">
      <div className="space-y-7">
        {/* Brand */}
        <Link
          href="/"
          onClick={() => setMobileMenuOpen(false)}
          className="group flex items-center gap-3 px-2"
        >
          <BrandLogo
            size="md"
            priority
            className="transition-transform duration-300 group-hover:scale-105"
          />
          <div className="min-w-0 leading-tight">
            <span className="block text-lg font-bold tracking-tight text-slate-900 dark:text-white">
              {DEVELOPER_BRANDING.appName}
            </span>
            <span className="block text-[11px] font-medium text-emerald-700 dark:text-[#4ade80]">
              {DEVELOPER_BRANDING.brandByline}
            </span>
          </div>
        </Link>

        {/* Primary Nav */}
        <nav className="space-y-1">
          {PRIMARY_NAV.map((item) => {
            const Icon = item.icon;
            const active = isRouteActive(item.match);
            return (
              <Link
                key={item.href}
                href={item.href}
                onClick={() => setMobileMenuOpen(false)}
                className={`group flex items-center gap-3 rounded-xl px-3.5 py-2.5 text-sm font-medium transition-all duration-200 ${
                  active
                    ? "sidebar-active-pill text-slate-950 dark:text-white"
                    : "text-slate-600 hover:bg-emerald-500/10 hover:text-slate-950 dark:text-[#8ba396] dark:hover:bg-white/[0.04] dark:hover:text-white"
                }`}
              >
                <Icon
                  className={`h-4 w-4 transition-transform duration-200 group-hover:translate-x-0.5 ${
                    active
                      ? "text-emerald-600 dark:text-[#4ade80]"
                      : "text-slate-500 dark:text-[#738a7e]"
                  }`}
                />
                <span>{item.label}</span>
              </Link>
            );
          })}
        </nav>

        <div className="mx-2 border-t border-slate-200/80 dark:border-white/[0.07]" />

        {/* Secondary Nav */}
        <nav className="space-y-1">
          {SECONDARY_NAV.map((item) => {
            const Icon = item.icon;
            const active = isRouteActive(item.match);
            return (
              <Link
                key={item.href}
                href={item.href}
                onClick={() => setMobileMenuOpen(false)}
                className={`group flex items-center gap-3 rounded-xl px-3.5 py-2.5 text-sm font-medium transition-all duration-200 ${
                  active
                    ? "sidebar-active-pill text-slate-950 dark:text-white"
                    : "text-slate-600 hover:bg-emerald-500/10 hover:text-slate-950 dark:text-[#8ba396] dark:hover:bg-white/[0.04] dark:hover:text-white"
                }`}
              >
                <Icon
                  className={`h-4 w-4 transition-transform duration-200 group-hover:scale-105 ${
                    active
                      ? "text-emerald-600 dark:text-[#4ade80]"
                      : "text-slate-500 dark:text-[#738a7e]"
                  }`}
                />
                <span>{item.label}</span>
              </Link>
            );
          })}
        </nav>
      </div>

      {/* Personal Creator Card */}
      <div className="mt-auto pt-4">
        <a
          href={DEVELOPER_BRANDING.portfolioUrl}
          target="_blank"
          rel="noopener noreferrer"
          aria-label="Rohan Das creator profile"
          className="group block rounded-2xl border border-slate-200/80 bg-white/65 p-3 transition-all duration-200 hover:border-emerald-500/40 hover:bg-emerald-500/[0.06] dark:border-white/[0.07] dark:bg-white/[0.02] dark:hover:border-[#4ade80]/30 dark:hover:bg-[#4ade80]/[0.05]"
        >
          <div className="flex items-center gap-2.5">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-emerald-500/15 text-xs font-bold tracking-tight text-emerald-700 ring-1 ring-emerald-500/25 dark:bg-[#4ade80]/15 dark:text-[#4ade80] dark:ring-[#4ade80]/25">
              RD
            </span>
            <div className="min-w-0 flex-1">
              <div className="truncate text-xs font-semibold text-slate-900 dark:text-white">
                {DEVELOPER_BRANDING.authorName}
              </div>
              <div className="truncate text-[11px] font-medium text-emerald-700 transition-colors group-hover:text-emerald-600 dark:text-[#4ade80]">
                {DEVELOPER_BRANDING.domainLabel}
              </div>
            </div>
            <ExternalLink className="h-3.5 w-3.5 shrink-0 text-slate-400 transition-transform duration-200 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-emerald-600 dark:group-hover:text-[#4ade80]" />
          </div>
        </a>
      </div>
    </div>
  );

  const footerLinks = [
    { label: "Portfolio", href: DEVELOPER_BRANDING.portfolioUrl },
    { label: "GitHub", href: DEVELOPER_BRANDING.githubUrl },
    { label: "YouTube", href: DEVELOPER_BRANDING.youtubeUrl },
  ];

  return (
    <div className="relative flex min-h-screen w-full overflow-x-hidden">
      {/* Full-viewport atmospheric backdrop */}
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 -z-10 overflow-hidden"
      >
        <div className="animate-wave-drift absolute -bottom-32 -left-28 h-[460px] w-[560px] rounded-full bg-emerald-500/15 blur-[130px] dark:bg-[#22c55e]/14" />
        <div className="animate-wave-drift-reverse absolute -bottom-24 right-[-10%] h-[420px] w-[520px] rounded-full bg-emerald-400/12 blur-[130px] dark:bg-[#4ade80]/12" />
        <div className="absolute top-[-12%] left-1/2 h-72 w-[480px] -translate-x-1/2 rounded-full bg-emerald-500/10 blur-[140px]" />
      </div>

      {/* Full-Height Docked Left Sidebar */}
      <aside className="droplink-sidebar sticky top-0 hidden h-screen w-60 shrink-0 border-r md:block">
        {SidebarContent}
      </aside>

      {/* Mobile Slide-Out Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 flex md:hidden">
          <div
            className="fixed inset-0 bg-black/60 backdrop-blur-sm"
            onClick={() => setMobileMenuOpen(false)}
          />
          <aside className="droplink-sidebar relative z-10 h-full w-64 max-w-[82vw] border-r shadow-2xl">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(false)}
              aria-label="Close navigation"
              className="absolute right-3 top-5 rounded-xl p-1.5 text-slate-500 transition hover:bg-emerald-500/10 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white"
            >
              <X className="h-4 w-4" />
            </button>
            {SidebarContent}
          </aside>
        </div>
      )}

      {/* Full-Bleed Main Workspace */}
      <div className="relative flex min-h-screen min-w-0 flex-1 flex-col">
        {/* Bottom silk wave accent */}
        <svg
          aria-hidden="true"
          viewBox="0 0 1440 220"
          preserveAspectRatio="none"
          className="pointer-events-none fixed inset-x-0 bottom-0 -z-10 h-44 w-full opacity-40 dark:opacity-55"
        >
          <defs>
            <linearGradient id="dl-wave-fill" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stopColor="#22c55e" stopOpacity="0.16" />
              <stop offset="50%" stopColor="#10b981" stopOpacity="0.03" />
              <stop offset="100%" stopColor="#4ade80" stopOpacity="0.16" />
            </linearGradient>
          </defs>
          <path
            d="M0,150 C320,75 560,210 920,145 C1150,105 1300,145 1440,110 L1440,220 L0,220 Z"
            fill="url(#dl-wave-fill)"
          />
        </svg>

        {/* Full-Width Top Header */}
        <header className="sticky top-0 z-20 flex h-16 w-full items-center justify-between border-b border-slate-200/70 bg-white/60 px-4 backdrop-blur-xl dark:border-white/[0.06] dark:bg-[#040907]/70 sm:px-8">
          <div className="flex items-center gap-2.5 md:hidden">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open navigation"
              className="btn-ghost-pill rounded-xl p-2 text-slate-700 dark:text-slate-200"
            >
              <Menu className="h-4 w-4" />
            </button>
            <Link
              href="/"
              className="flex items-center gap-2 text-base font-bold text-slate-900 dark:text-white"
            >
              <BrandLogo size="sm" />
              <span>{DEVELOPER_BRANDING.appName}</span>
            </Link>
          </div>

          <div className="hidden items-center gap-2 text-xs font-medium text-slate-500 dark:text-[#8ba396] md:flex">
            <span className="h-2 w-2 rounded-full bg-[#4ade80] shadow-sm shadow-[#4ade80]/60" />
            <span>Encrypted Device-to-Device Transfers</span>
          </div>

          <div className="relative flex items-center gap-2">
            <button
              type="button"
              onClick={() => setNoticeOpen((v) => !v)}
              aria-label="Session security info"
              title="Session security info"
              className="btn-ghost-pill flex h-9 w-9 items-center justify-center rounded-full text-slate-600 dark:text-slate-300"
            >
              <Bell className="h-4 w-4" />
            </button>

            <button
              type="button"
              onClick={toggleTheme}
              aria-label={themeLabel}
              title={themeLabel}
              data-testid="theme-toggle-btn"
              className="btn-ghost-pill flex h-9 w-9 items-center justify-center rounded-full text-slate-700 dark:text-slate-200"
            >
              {dark ? (
                <Sun className="h-4 w-4 text-[#4ade80]" />
              ) : (
                <Moon className="h-4 w-4 text-emerald-600" />
              )}
            </button>

            <Link
              href="/settings"
              aria-label="Profile and settings"
              title="Profile and settings"
              className="btn-ghost-pill flex h-9 w-9 items-center justify-center rounded-full text-slate-700 dark:text-white"
            >
              <User className="h-4 w-4" />
            </Link>

            {noticeOpen && (
              <div className="droplink-popover animate-popover-in absolute right-0 top-12 z-40 w-72 rounded-2xl p-4 text-xs">
                <div className="flex items-center gap-2 font-semibold text-slate-900 dark:text-white">
                  <ShieldCheck className="h-4 w-4 text-emerald-600 dark:text-[#4ade80]" />
                  End-to-End Encrypted Transfers
                </div>
                <p className="mt-1.5 leading-relaxed text-slate-600 dark:text-[#8ba396]">
                  Files move directly between your devices with end-to-end
                  encryption, never through a cloud drive.
                </p>
              </div>
            )}
          </div>
        </header>

        {/* Fluid Content Area */}
        <main className="relative z-10 flex w-full flex-1 flex-col px-4 py-6 sm:px-8 sm:py-8">
          {children}
        </main>

        {/* Subtle Developer Credit Footer */}
        <footer className="relative z-10 border-t border-slate-200/70 px-4 py-3 text-xs text-slate-500 dark:border-white/[0.06] dark:text-[#7a9184] sm:px-8">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <div className="inline-flex items-center gap-2">
                <BrandLogo size="xs" />
                <span className="font-medium text-slate-600 dark:text-[#96ada0]">
                  {DEVELOPER_BRANDING.creditText}
                </span>
              </div>
              <span className="hidden text-slate-300 dark:text-white/15 sm:inline">
                ·
              </span>
              <span className="text-slate-500 dark:text-[#8ba396]">
                Files move between devices, not through a cloud drive.
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-3.5">
              {footerLinks.map((item) => (
                <a
                  key={item.label}
                  href={item.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 transition-colors hover:text-emerald-600 dark:hover:text-[#4ade80]"
                >
                  <span>{item.label}</span>
                  <ExternalLink className="h-2.5 w-2.5 opacity-60" />
                </a>
              ))}
            </div>
          </div>
        </footer>
      </div>
    </div>
  );
}
