"use client";

import Link from "next/link";
import { ArrowRight, HardDrive, Layers } from "lucide-react";
import { ResumeHistoryPanel } from "@/components/ResumeHistoryPanel";

export default function TransfersPage() {
  return (
    <div className="mx-auto w-full max-w-3xl flex-1 space-y-5 py-4 sm:py-6">
      <div className="animate-fade-up flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2.5">
            <Layers className="h-6 w-6 text-emerald-600 dark:text-[#4ade80]" />
            <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
              Transfers
            </h1>
          </div>
          <p className="mt-1 text-sm text-slate-600 dark:text-[#8ba396]">
            Your sent and received transfer history on this device.
          </p>
        </div>

        <Link
          href="/"
          className="btn-emerald inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-xs font-semibold"
        >
          New Transfer
          <ArrowRight className="h-3.5 w-3.5" />
        </Link>
      </div>

      {/* Explicit Local Storage Notice */}
      <div
        data-testid="local-history-notice"
        className="animate-fade-up flex items-center gap-2.5 rounded-2xl border border-slate-200/80 bg-white/60 px-4 py-2.5 text-xs text-slate-600 dark:border-white/[0.07] dark:bg-white/[0.025] dark:text-[#8ba396]"
      >
        <HardDrive className="h-4 w-4 shrink-0 text-emerald-600 dark:text-[#4ade80]" />
        <span>
          History is stored locally in this browser on your device — nothing is synced to a cloud account.
        </span>
      </div>

      <ResumeHistoryPanel title="Transfer History" showControls />
    </div>
  );
}
