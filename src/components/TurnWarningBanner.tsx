"use client";

import { AlertTriangle } from "lucide-react";
import { formatBytes } from "@/lib/utils/format";

export function TurnWarningBanner({
  turnActive,
  turnBytesTransferred,
  pathExplanation,
}: {
  turnActive: boolean;
  turnBytesTransferred: number;
  pathExplanation: string;
}) {
  if (!turnActive) return null;

  return (
    <div
      role="alert"
      data-testid="turn-warning-banner"
      className="animate-fade-up rounded-2xl border border-amber-500/35 bg-amber-500/10 px-4 py-3 text-xs text-amber-950 backdrop-blur-md dark:text-amber-100"
    >
      <div className="flex items-center gap-3">
        <AlertTriangle className="h-4 w-4 shrink-0 animate-subtle-pulse text-amber-500" />
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="font-semibold">
            TURN Relay Active (Not Direct P2P)
          </span>
          <span className="opacity-85">{pathExplanation}</span>
          <span className="opacity-85">
            Large transfers consume relay bandwidth.
          </span>
          {turnBytesTransferred > 0 && (
            <span className="rounded-full bg-amber-500/20 px-2 py-0.5 font-semibold tabular-nums">
              {formatBytes(turnBytesTransferred)} relayed
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
