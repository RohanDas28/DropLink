"use client";

import { useRef, useState } from "react";
import {
  CheckCircle2,
  Download,
  FileArchive,
  FileCheck2,
  FileText,
  FileWarning,
  Film,
  Image as ImageIcon,
  Pause,
  Play,
  RotateCcw,
  ShieldCheck,
  X,
} from "lucide-react";
import type { TransferItem } from "@/lib/types/droplink";
import {
  formatBytes,
  formatEta,
  formatSpeedMBps,
} from "@/lib/utils/format";
import { PeerSigil } from "./PeerSigil";

function MediaIcon({ name }: { name: string }) {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  const cls = "h-4 w-4 text-slate-600 dark:text-slate-300";
  if (["mp4", "mkv", "mov", "avi", "webm"].includes(ext)) {
    return <Film className={cls} />;
  }
  if (["png", "jpg", "jpeg", "webp", "gif"].includes(ext)) {
    return <ImageIcon className={cls} />;
  }
  if (["zip", "rar", "7z", "tar", "gz"].includes(ext)) {
    return <FileArchive className={cls} />;
  }
  return <FileText className={cls} />;
}

export function TransferCard({
  item,
  onAccept,
  onReject,
  onPause,
  onResume,
  onCancel,
  onReselectFile,
  onExportFile,
}: {
  item: TransferItem;
  onAccept: (transferId: string) => void;
  onReject: (transferId: string) => void;
  onPause: (transferId: string) => void;
  onResume: (transferId: string) => void;
  onCancel: (transferId: string) => void;
  onReselectFile: (transferId: string, file: File) => Promise<void>;
  onExportFile: (transferId: string) => void;
}) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [reselectError, setReselectError] = useState<string | null>(null);

  const pct =
    item.metadata.fileSize === 0
      ? item.state === "completed"
        ? 100
        : 0
      : Math.min(
          100,
          Math.round((item.bytesTransferred / item.metadata.fileSize) * 1000) /
            10
        );

  const isReceive = item.direction === "receive";
  const isTransferring = item.state === "transferring";
  const remainingBytes = Math.max(
    0,
    item.metadata.fileSize - item.bytesTransferred
  );
  const verifyPct =
    item.metadata.fileSize > 0
      ? Math.min(
          100,
          Math.round((item.hashProgressBytes / item.metadata.fileSize) * 100)
        )
      : 100;
  const canSaveCopy =
    isReceive &&
    item.state === "completed" &&
    (item.storageMode === "opfs-worker" ||
      item.storageMode === "memory-fallback");

  return (
    <div
      data-testid={`transfer-card-${item.transferId}`}
      className="droplink-card animate-fade-up rounded-2xl p-4 transition-all duration-200 hover:border-emerald-500/30"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <span
            className={`relative flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-slate-200/80 bg-slate-100/80 dark:border-white/[0.08] dark:bg-white/[0.04] ${
              isTransferring ? "ring-1 ring-[#4ade80]/35" : ""
            }`}
          >
            <MediaIcon name={item.metadata.fileName} />
          </span>

          <div className="min-w-0">
            <h3 className="truncate text-sm font-semibold text-slate-900 dark:text-white">
              {item.metadata.fileName}
            </h3>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs tabular-nums text-slate-500 dark:text-[#8ba396]">
              <span>
                {item.state === "transferring" || item.state === "paused"
                  ? `${formatBytes(item.bytesTransferred)} / ${formatBytes(item.metadata.fileSize)}`
                  : formatBytes(item.metadata.fileSize)}
              </span>
              {item.peerName && (
                <>
                  <span>·</span>
                  <span className="inline-flex items-center gap-1.5">
                    <PeerSigil name={item.peerName} size="xs" />
                    <span>
                      {isReceive
                        ? `From ${item.peerName}`
                        : `To ${item.peerName}`}
                    </span>
                  </span>
                </>
              )}
              <span>·</span>
              <span>{pct.toFixed(0)}%</span>
              {!isReceive && item.state === "pending-acceptance" && (
                <>
                  <span>·</span>
                  <span>Ready — waiting for recipient</span>
                </>
              )}
              {isReceive && item.state === "pending-acceptance" && (
                <>
                  <span>·</span>
                  <span>Ready to receive</span>
                </>
              )}
              {isTransferring && (
                <>
                  <span>·</span>
                  <span className="font-semibold text-emerald-600 dark:text-[#4ade80]">
                    {formatSpeedMBps(item.currentSpeedBps)}
                  </span>
                  <span>·</span>
                  <span>{formatEta(item.etaSeconds)} left</span>
                  <span>·</span>
                  <span>{formatBytes(remainingBytes)} remaining</span>
                </>
              )}
              {item.state === "paused" && (
                <>
                  <span>·</span>
                  <span className="font-medium text-amber-600 dark:text-amber-300">
                    Paused ({formatBytes(remainingBytes)} left)
                  </span>
                </>
              )}
              {item.state === "verifying" && (
                <>
                  <span>·</span>
                  <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-[#4ade80]">
                    <ShieldCheck className="h-3 w-3 animate-pulse" />
                    Verifying{verifyPct > 0 ? ` (${verifyPct}%)` : "..."}
                  </span>
                </>
              )}
              {item.state === "completed" && (
                <>
                  <span>·</span>
                  <span className="inline-flex items-center gap-1 font-semibold text-emerald-600 dark:text-[#4ade80]">
                    <CheckCircle2 className="h-3 w-3" />
                    Integrity Verified
                  </span>
                  {isReceive &&
                    (item.storageMode === "opfs-worker" ||
                      item.storageMode === "memory-fallback") && (
                      <span className="text-slate-500 dark:text-[#8ba396]">
                        (Saved to Downloads)
                      </span>
                    )}
                  {isReceive && item.storageMode === "file-system-access" && (
                    <span className="text-slate-500 dark:text-[#8ba396]">
                      (Saved to chosen folder)
                    </span>
                  )}
                </>
              )}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {isReceive && item.state === "pending-acceptance" && (
            <>
              <button
                type="button"
                onClick={() => onAccept(item.transferId)}
                data-testid={`download-btn-${item.transferId}`}
                className="btn-emerald inline-flex items-center gap-1.5 rounded-full px-4 py-1.5 text-xs font-semibold"
              >
                <Download className="h-3.5 w-3.5" />
                {item.canResume && item.chunksCompleted > 0
                  ? `Resume Download (${pct.toFixed(0)}%)`
                  : "Download"}
              </button>
              <button
                type="button"
                onClick={() => onReject(item.transferId)}
                className="btn-ghost-pill rounded-full px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200"
              >
                Decline
              </button>
            </>
          )}

          {(item.state === "transferring" || item.state === "preparing") && (
            <button
              type="button"
              onClick={() => onPause(item.transferId)}
              className="btn-ghost-pill inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200"
            >
              <Pause className="h-3 w-3" />
              Pause
            </button>
          )}

          {item.state === "paused" && !item.needsFileReselect && (
            <button
              type="button"
              onClick={() => onResume(item.transferId)}
              className="btn-emerald inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-semibold"
            >
              <Play className="h-3 w-3" />
              {item.needsPermissionGrant ? "Grant & Resume" : "Resume"}
            </button>
          )}

          {item.needsFileReselect && item.state !== "cancelled" && (
            <>
              <input
                ref={fileInputRef}
                type="file"
                className="hidden"
                onChange={async (e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (!file) return;
                  setReselectError(null);
                  try {
                    await onReselectFile(item.transferId, file);
                  } catch (err) {
                    setReselectError(
                      err instanceof Error ? err.message : String(err)
                    );
                  }
                }}
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-1.5 rounded-full bg-amber-500 px-3.5 py-1.5 text-xs font-semibold text-slate-950 transition hover:bg-amber-400"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Reselect File
              </button>
            </>
          )}

          {canSaveCopy && (
            <button
              type="button"
              onClick={() => onExportFile(item.transferId)}
              className="btn-ghost-pill inline-flex items-center gap-1.5 rounded-full border-emerald-500/35 px-3 py-1.5 text-xs font-semibold text-emerald-700 dark:text-[#4ade80]"
            >
              <Download className="h-3.5 w-3.5" />
              Download Again
            </button>
          )}

          {item.state !== "completed" && item.state !== "cancelled" && (
            <button
              type="button"
              onClick={() => onCancel(item.transferId)}
              aria-label="Cancel transfer"
              className="rounded-full p-1.5 text-slate-400 transition hover:bg-rose-500/15 hover:text-rose-500"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>
      </div>

      {/* Slim Emerald Progress Bar */}
      <div className="mt-3.5 h-1.5 w-full overflow-hidden rounded-full bg-slate-200/80 dark:bg-white/[0.08]">
        <div
          className={`relative h-full overflow-hidden rounded-full transition-all duration-300 ${
            item.state === "failed"
              ? "bg-rose-500"
              : item.state === "paused" || item.state === "reconnecting"
                ? "bg-amber-400"
                : "bg-gradient-to-r from-[#22c55e] to-[#4ade80]"
          }`}
          style={{ width: `${pct}%` }}
        >
          {isTransferring && (
            <div className="animate-progress-shimmer absolute inset-y-0 w-1/2 bg-gradient-to-r from-transparent via-white/60 to-transparent" />
          )}
        </div>
      </div>

      {item.verifiedSha256 && (
        <div className="mt-2.5 flex items-center gap-2 rounded-xl bg-emerald-500/10 px-3 py-1.5 text-[11px] text-emerald-700 dark:text-[#4ade80]">
          <FileCheck2 className="h-3.5 w-3.5 shrink-0" />
          <span className="truncate font-mono">
            SHA-256: {item.verifiedSha256}
          </span>
        </div>
      )}

      {(item.error || reselectError) && (
        <div className="mt-2.5 flex items-center gap-2 rounded-xl bg-amber-500/10 px-3 py-1.5 text-xs text-amber-800 dark:text-amber-300">
          <FileWarning className="h-3.5 w-3.5 shrink-0" />
          <span>{reselectError || item.error}</span>
        </div>
      )}
    </div>
  );
}
