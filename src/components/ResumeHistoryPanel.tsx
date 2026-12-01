"use client";

import { useEffect, useState } from "react";
import {
  CheckCircle2,
  FileArchive,
  FileText,
  Film,
  History,
  Image as ImageIcon,
  MoreHorizontal,
  PauseCircle,
  Trash2,
} from "lucide-react";
import {
  deleteTransferRecord,
  listTransferRecords,
  type PersistedTransferRecord,
} from "@/lib/storage/transfer-db";
import { formatBytes } from "@/lib/utils/format";

function formatRelativeAge(timestamp: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (diffSec < 60) return "just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

function FileKindIcon({ name }: { name: string }) {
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

export function ResumeHistoryPanel({
  title = "Recent Receives",
  directionFilter,
}: {
  title?: string;
  directionFilter?: "send" | "receive";
}) {
  const [records, setRecords] = useState<PersistedTransferRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);

  const reload = async () => {
    setLoading(true);
    try {
      const list = await listTransferRecords();
      setRecords(
        directionFilter
          ? list.filter((r) => r.direction === directionFilter)
          : list
      );
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    let active = true;
    void listTransferRecords()
      .then((list) => {
        if (!active) return;
        setRecords(
          directionFilter
            ? list.filter((r) => r.direction === directionFilter)
            : list
        );
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [directionFilter]);

  const handleDelete = async (rec: PersistedTransferRecord) => {
    setOpenMenuId(null);
    if (rec.opfsFileName && navigator.storage?.getDirectory) {
      try {
        const root = await navigator.storage.getDirectory();
        const dir = await root.getDirectoryHandle("droplink-partials");
        await dir.removeEntry(rec.opfsFileName);
      } catch {
        // ignore if already removed
      }
    }
    await deleteTransferRecord(rec.transferId);
    await reload();
  };

  return (
    <div className="droplink-card animate-fade-up rounded-2xl p-4 sm:p-5">
      <div className="mb-3.5 flex items-center gap-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
        <History className="h-3.5 w-3.5 text-slate-500 dark:text-[#8ba396]" />
        <span>{title}</span>
      </div>

      {loading ? (
        <div className="py-6 text-center text-xs text-slate-500">
          Loading...
        </div>
      ) : records.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-200/80 py-8 text-center text-xs text-slate-500 dark:border-white/[0.08] dark:text-[#7c9487]">
          No local transfer history yet
        </div>
      ) : (
        <div className="divide-y divide-slate-200/70 dark:divide-white/[0.06]">
          {records.map((rec) => {
            const pct =
              rec.metadata.fileSize === 0
                ? 100
                : Math.min(
                    100,
                    Math.round(
                      (rec.bytesTransferred / rec.metadata.fileSize) * 1000
                    ) / 10
                  );
            const isComplete = rec.state === "completed";

            return (
              <div
                key={rec.transferId}
                className="relative flex items-center justify-between gap-3 py-3 first:pt-1 last:pb-1"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-slate-200/80 bg-slate-100/80 dark:border-white/[0.08] dark:bg-white/[0.04]">
                    <FileKindIcon name={rec.metadata.fileName} />
                  </span>
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-slate-900 dark:text-white">
                      {rec.metadata.fileName}
                    </p>
                    <p className="text-xs tabular-nums text-slate-500 dark:text-[#7f968a]">
                      {formatBytes(rec.metadata.fileSize)}
                      {!isComplete ? ` · ${pct.toFixed(0)}%` : ""} ·{" "}
                      {formatRelativeAge(rec.updatedAt)}
                    </p>
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  {isComplete ? (
                    <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-[#4ade80]" />
                  ) : (
                    <PauseCircle className="h-4 w-4 text-amber-500 dark:text-amber-400" />
                  )}

                  <button
                    type="button"
                    aria-label={`Actions for ${rec.metadata.fileName}`}
                    onClick={() =>
                      setOpenMenuId(
                        openMenuId === rec.transferId ? null : rec.transferId
                      )
                    }
                    className="rounded-lg p-1.5 text-slate-500 transition hover:bg-slate-200/60 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-white/[0.06] dark:hover:text-white"
                  >
                    <MoreHorizontal className="h-4 w-4" />
                  </button>

                  {openMenuId === rec.transferId && (
                    <div className="droplink-popover animate-popover-in absolute right-0 top-10 z-30 w-48 rounded-xl p-1.5">
                      {rec.verifiedSha256 && (
                        <div className="truncate px-2.5 py-1.5 font-mono text-[10px] text-emerald-600 dark:text-[#4ade80]">
                          SHA: {rec.verifiedSha256.slice(0, 14)}…
                        </div>
                      )}
                      <button
                        type="button"
                        onClick={() => void handleDelete(rec)}
                        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs font-medium text-rose-600 transition hover:bg-rose-500/15 dark:text-rose-400"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        Remove record
                      </button>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
