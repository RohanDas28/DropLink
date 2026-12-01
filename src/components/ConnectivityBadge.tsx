"use client";

import type { ConnectionPathType, DropLinkStatus } from "@/lib/types/droplink";
import { AlertTriangle, CheckCircle2, Loader2, ShieldAlert, Wifi } from "lucide-react";

function formatStatusLabel(status: DropLinkStatus): string {
  switch (status) {
    case "Direct connection established":
      return "Connected";
    case "TURN relay active":
      return "Using relay";
    case "Establishing direct connection":
      return "Connecting";
    case "Preparing transfer":
      return "Preparing";
    case "Verifying file":
      return "Verifying";
    case "Failed":
      return "Connection failed";
    default:
      return status;
  }
}

export function StatusPill({ status }: { status: DropLinkStatus }) {
  const isError = status === "Failed";
  const isTurn = status === "TURN relay active";
  const isComplete =
    status === "Completed" || status === "Direct connection established";
  const isPaused = status === "Paused";
  const isActive =
    status === "Connecting" ||
    status === "Establishing direct connection" ||
    status === "Preparing transfer" ||
    status === "Transferring" ||
    status === "Reconnecting" ||
    status === "Verifying file";

  const colorClasses = isError
    ? "border-rose-500/35 bg-rose-500/10 text-rose-600 dark:text-rose-300"
    : isTurn
      ? "border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300"
      : isPaused
        ? "border-slate-300 bg-slate-100 text-slate-700 dark:border-white/[0.1] dark:bg-white/[0.05] dark:text-slate-300"
        : "border-emerald-500/30 bg-emerald-500/10 text-emerald-800 dark:text-slate-100";

  return (
    <span
      data-testid="connection-status-pill"
      className={`inline-flex items-center gap-2 rounded-full border px-3.5 py-1.5 text-xs font-semibold transition-colors duration-300 ${colorClasses}`}
    >
      {isError ? (
        <ShieldAlert className="h-3.5 w-3.5 text-rose-500 dark:text-rose-400" />
      ) : isTurn ? (
        <AlertTriangle className="h-3.5 w-3.5 animate-subtle-pulse text-amber-500 dark:text-amber-400" />
      ) : isComplete ? (
        <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600 dark:text-[#4ade80]" />
      ) : isActive ? (
        <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-600 dark:text-[#4ade80]" />
      ) : (
        <span className="relative flex h-2 w-2">
          <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[#4ade80] opacity-75" />
          <span className="relative inline-flex h-2 w-2 rounded-full bg-[#4ade80]" />
        </span>
      )}
      {formatStatusLabel(status)}
    </span>
  );
}

export function formatConnectionLabel(
  connectionType: ConnectionPathType
): string {
  if (
    connectionType === "Direct P2P" ||
    connectionType === "STUN-assisted P2P"
  ) {
    return "Direct connection";
  }
  if (connectionType === "TURN relay") {
    return "Relay connection";
  }
  return "Connecting";
}

export function ConnectionTypeBadge({
  connectionType,
}: {
  connectionType: ConnectionPathType;
}) {
  const styles =
    connectionType === "Direct P2P" || connectionType === "STUN-assisted P2P"
      ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-[#4ade80]"
      : connectionType === "TURN relay"
        ? "border-amber-500/35 bg-amber-500/15 text-amber-700 dark:text-amber-300"
        : "border-slate-300/70 bg-slate-100 text-slate-600 dark:border-white/[0.08] dark:bg-white/[0.03] dark:text-[#8ba396]";

  return (
    <span
      data-testid="connection-type-badge"
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-semibold transition-colors duration-300 ${styles}`}
    >
      <Wifi className="h-3 w-3" />
      {formatConnectionLabel(connectionType)}
    </span>
  );
}
