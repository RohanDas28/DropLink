"use client";

import { CheckCircle2, CloudLightning, Loader2, X } from "lucide-react";
import type { WakeServerProgress } from "@/lib/signalling/client";

export function ServerWakeScreen({
  progress,
  mode = "create",
  onCancel,
}: {
  progress: WakeServerProgress;
  mode?: "create" | "join";
  onCancel?: () => void;
}) {
  const elapsedSec = Math.max(0, Math.floor(progress.elapsedMs / 1000));
  const pct =
    progress.phase === "ready"
      ? 100
      : Math.min(92, Math.round(18 + 74 * (1 - Math.exp(-elapsedSec / 22))));

  const stepOneDone = progress.elapsedMs >= 500 || progress.phase !== "checking";
  const stepTwoActive = progress.phase === "waking";
  const stepTwoDone = progress.phase === "ready";

  return (
    <div
      data-testid="server-wake-screen"
      className="droplink-card animate-fade-up mx-auto w-full max-w-lg rounded-3xl p-6 text-center sm:p-8"
    >
      <div className="relative mx-auto mb-5 flex h-16 w-16 items-center justify-center">
        <span className="animate-radar-ring absolute inset-0 rounded-full border border-[#4ade80]/50" />
        <span className="relative flex h-14 w-14 items-center justify-center rounded-2xl border border-emerald-500/35 bg-emerald-500/15 text-emerald-600 shadow-lg shadow-emerald-500/15 dark:border-[#4ade80]/35 dark:bg-[#4ade80]/15 dark:text-[#4ade80]">
          <CloudLightning className="h-6 w-6" />
        </span>
      </div>

      <h2 className="text-xl font-bold tracking-tight text-slate-900 dark:text-white">
        Waking up transfer server...
      </h2>
      <p className="mt-2 text-sm leading-relaxed text-slate-600 dark:text-[#8ba396]">
        {mode === "create"
          ? "Our connection server sleeps when idle on the free plan. Hang tight while it wakes up — this usually takes 20 to 50 seconds."
          : "Waking up the connection server so we can join this transfer session. This usually takes 20 to 50 seconds when idle."}
      </p>

      {/* Progress bar */}
      <div className="mt-6 space-y-2">
        <div className="h-2 w-full overflow-hidden rounded-full bg-slate-200/80 dark:bg-white/[0.08]">
          <div
            className="relative h-full overflow-hidden rounded-full bg-gradient-to-r from-[#22c55e] to-[#4ade80] transition-all duration-500"
            style={{ width: `${pct}%` }}
          >
            <div className="animate-progress-shimmer absolute inset-y-0 w-1/2 bg-gradient-to-r from-transparent via-white/60 to-transparent" />
          </div>
        </div>
        <div className="flex items-center justify-between text-xs font-medium tabular-nums text-slate-500 dark:text-[#8ba396]">
          <span>
            {progress.phase === "ready"
              ? "Server awake — opening session..."
              : `Waiting for server response${progress.attempt > 1 ? ` (attempt ${progress.attempt})` : ""}`}
          </span>
          <span>{elapsedSec}s</span>
        </div>
      </div>

      {/* Stage checklist */}
      <div className="mt-5 space-y-2 rounded-2xl border border-slate-200/80 bg-slate-50/70 p-3.5 text-left text-xs dark:border-white/[0.07] dark:bg-white/[0.025]">
        <WakeStageRow
          label="Checking connection server"
          done={stepOneDone}
          active={!stepOneDone}
        />
        <WakeStageRow
          label="Waking server from sleep"
          done={stepTwoDone}
          active={stepTwoActive}
        />
        <WakeStageRow
          label={
            mode === "create"
              ? "Creating transfer session"
              : "Connecting to transfer session"
          }
          done={false}
          active={progress.phase === "ready"}
        />
      </div>

      {onCancel && (
        <div className="mt-5">
          <button
            type="button"
            onClick={onCancel}
            className="btn-ghost-pill inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200"
          >
            <X className="h-3.5 w-3.5" />
            Cancel
          </button>
        </div>
      )}
    </div>
  );
}

function WakeStageRow({
  label,
  done,
  active,
}: {
  label: string;
  done: boolean;
  active: boolean;
}) {
  return (
    <div className="flex items-center gap-2.5">
      {done ? (
        <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600 dark:text-[#4ade80]" />
      ) : active ? (
        <Loader2 className="h-4 w-4 shrink-0 animate-spin text-emerald-600 dark:text-[#4ade80]" />
      ) : (
        <span className="h-2 w-2 shrink-0 rounded-full bg-slate-300 dark:bg-white/20 mx-1" />
      )}
      <span
        className={
          done || active
            ? "font-medium text-slate-900 dark:text-white"
            : "text-slate-500 dark:text-[#7c9487]"
        }
      >
        {label}
      </span>
    </div>
  );
}
