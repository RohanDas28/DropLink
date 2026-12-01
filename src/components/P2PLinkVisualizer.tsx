"use client";

import { ArrowLeftRight, Monitor, Server } from "lucide-react";
import type { ConnectionPathType, DropLinkStatus } from "@/lib/types/droplink";

export function P2PLinkVisualizer({
  localLabel = "My Computer",
  remoteLabel = "Recipient",
  remoteOnline,
  status,
  connectionType,
  sendingActive,
  receivingActive,
  rttMs,
}: {
  localLabel?: string;
  remoteLabel?: string;
  remoteOnline: boolean;
  status: DropLinkStatus;
  connectionType: ConnectionPathType;
  sendingActive: boolean;
  receivingActive: boolean;
  rttMs: number | null;
}) {
  const isTurn =
    connectionType === "TURN relay" || status === "TURN relay active";
  const isFailed = status === "Failed";
  const isConnected =
    status === "Direct connection established" ||
    status === "TURN relay active" ||
    status === "Preparing transfer" ||
    status === "Transferring" ||
    status === "Paused" ||
    status === "Verifying file" ||
    status === "Completed";
  const isWaiting =
    status === "Waiting for recipient" ||
    status === "Connecting" ||
    status === "Establishing direct connection" ||
    status === "Reconnecting";

  const strokeHex = isFailed
    ? "#f43f5e"
    : isTurn
      ? "#f59e0b"
      : "#4ade80";

  return (
    <div className="py-3 sm:px-6">
      <div className="mx-auto flex max-w-xl items-center justify-between gap-2 sm:gap-4">
        {/* Local Node */}
        <div className="relative flex flex-col items-center gap-2">
          <div className="relative flex h-12 w-12 items-center justify-center">
            {(isWaiting || sendingActive) && (
              <span className="animate-radar-ring absolute inset-0 rounded-full border border-[#4ade80]/55" />
            )}
            <span className="relative flex h-12 w-12 items-center justify-center rounded-full border border-emerald-500/40 bg-emerald-50 text-emerald-700 shadow-md shadow-emerald-500/15 dark:border-[#4ade80]/45 dark:bg-[#0f2419] dark:text-[#4ade80]">
              <Monitor className="h-5 w-5" />
            </span>
          </div>
          <span className="max-w-[115px] truncate text-xs font-medium text-slate-700 dark:text-slate-200">
            {localLabel}
          </span>
        </div>

        {/* Dashed Emerald Conduit + Centered Swap Node */}
        <div className="relative flex flex-1 items-center pb-5">
          <svg
            viewBox="0 0 280 28"
            className="h-7 w-full overflow-visible"
            aria-hidden="true"
          >
            <line
              x1="4"
              y1="14"
              x2="276"
              y2="14"
              stroke={isFailed ? "#f43f5e" : "rgba(34, 197, 94, 0.3)"}
              strokeWidth="2"
              strokeDasharray="6 6"
            />

            {(sendingActive || (isWaiting && !isFailed) || isConnected) &&
              !isFailed && (
                <line
                  x1="4"
                  y1={receivingActive ? "11" : "14"}
                  x2="276"
                  y2={receivingActive ? "11" : "14"}
                  stroke={strokeHex}
                  strokeWidth={sendingActive ? "2.5" : "2"}
                  strokeLinecap="round"
                  opacity={sendingActive ? 1 : isConnected ? 0.72 : 0.45}
                  className={
                    sendingActive ? "animate-dash-fast" : "animate-dash-right"
                  }
                />
              )}

            {receivingActive && !isFailed && (
              <line
                x1="4"
                y1="17"
                x2="276"
                y2="17"
                stroke="#14b8a6"
                strokeWidth="2.5"
                strokeLinecap="round"
                className="animate-dash-left"
              />
            )}
          </svg>

          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center pb-5">
            <span
              className={`flex h-9 w-9 items-center justify-center rounded-full border shadow-lg transition-all duration-300 ${
                isFailed
                  ? "border-rose-500/40 bg-rose-50 text-rose-600 dark:bg-rose-950 dark:text-rose-400"
                  : isTurn
                    ? "border-amber-500/50 bg-amber-50 text-amber-700 shadow-amber-500/20 dark:bg-amber-950/90 dark:text-amber-300"
                    : "border-emerald-500/40 bg-emerald-50 text-emerald-700 shadow-emerald-500/20 dark:border-[#4ade80]/45 dark:bg-[#123322] dark:text-[#4ade80]"
              }`}
            >
              {isTurn ? (
                <Server className="h-4 w-4" />
              ) : (
                <ArrowLeftRight
                  className={`h-4 w-4 ${sendingActive || receivingActive ? "animate-subtle-pulse" : ""}`}
                />
              )}
            </span>
            {isConnected && rttMs !== null && (
              <span className="mt-1 rounded-full border border-slate-200 bg-white/95 px-2 py-0.5 text-[10px] font-semibold tabular-nums text-slate-600 shadow-sm dark:border-white/10 dark:bg-[#091510]/90 dark:text-[#9eb4a8]">
                {rttMs} ms
              </span>
            )}
          </div>
        </div>

        {/* Remote Node */}
        <div className="relative flex flex-col items-center gap-2">
          <div className="relative flex h-12 w-12 items-center justify-center">
            {remoteOnline && isConnected && (
              <span className="animate-radar-ring absolute inset-0 rounded-full border border-[#4ade80]/50" />
            )}
            <span
              className={`relative flex h-12 w-12 items-center justify-center rounded-full border transition-all duration-300 ${
                remoteOnline
                  ? "border-emerald-500/40 bg-emerald-50 text-emerald-700 shadow-md shadow-emerald-500/15 dark:border-[#4ade80]/45 dark:bg-[#0f2419] dark:text-[#4ade80]"
                  : "border-slate-300/80 bg-slate-100 text-slate-400 dark:border-white/[0.1] dark:bg-white/[0.03] dark:text-[#7c9487]"
              }`}
            >
              <Monitor className="h-5 w-5" />
            </span>
          </div>
          <span className="max-w-[115px] truncate text-xs font-medium text-slate-600 dark:text-[#8ba396]">
            {remoteOnline ? remoteLabel : "Recipient"}
          </span>
        </div>
      </div>
    </div>
  );
}
