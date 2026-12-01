"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import {
  AlertCircle,
  ArrowDownLeft,
  ArrowUpRight,
  CheckCircle2,
  ExternalLink,
  FileArchive,
  FileText,
  Film,
  History,
  Image as ImageIcon,
  MoreHorizontal,
  PauseCircle,
  Search,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import { cleanupAllOpfsPartials } from "@/lib/storage/receiver-writer";
import {
  clearAllTransferRecords,
  deleteTransferRecord,
  listTransferRecords,
  type PersistedTransferRecord,
} from "@/lib/storage/transfer-db";
import { formatBytes } from "@/lib/utils/format";

type HistoryStatus = "completed" | "interrupted" | "failed" | "cancelled";
type DirectionTab = "all" | "send" | "receive";
type StatusFilter = "all" | "completed" | "interrupted" | "failed";

function formatDateStamp(timestamp: number): string {
  try {
    return new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }).format(new Date(timestamp));
  } catch {
    return new Date(timestamp).toLocaleString();
  }
}

function getHistoryStatus(rec: PersistedTransferRecord): {
  key: HistoryStatus;
  label: string;
} {
  if (rec.state === "completed") {
    return { key: "completed", label: "Completed" };
  }
  if (rec.state === "failed") {
    return { key: "failed", label: "Failed" };
  }
  if (rec.state === "cancelled") {
    return { key: "cancelled", label: "Cancelled" };
  }
  return { key: "interrupted", label: "Interrupted" };
}

function isResumableRecord(rec: PersistedTransferRecord): boolean {
  if (rec.state === "completed" || rec.state === "cancelled") return false;
  if (rec.direction === "receive" && rec.storageMode === "memory-fallback") {
    return Boolean(rec.roomId && rec.joinToken);
  }
  return true;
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
  showControls = false,
}: {
  title?: string;
  directionFilter?: "send" | "receive";
  showControls?: boolean;
}) {
  const router = useRouter();
  const [records, setRecords] = useState<PersistedTransferRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [tab, setTab] = useState<DirectionTab>(directionFilter ?? "all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);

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

  const counts = useMemo(() => {
    let sent = 0;
    let received = 0;
    for (const r of records) {
      if (r.direction === "send") sent++;
      else received++;
    }
    return { all: records.length, sent, received };
  }, [records]);

  const filteredRecords = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return records.filter((rec) => {
      if (!directionFilter && tab !== "all" && rec.direction !== tab) {
        return false;
      }
      const st = getHistoryStatus(rec).key;
      if (statusFilter !== "all" && st !== statusFilter) {
        return false;
      }
      if (q && !rec.metadata.fileName.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [records, directionFilter, tab, statusFilter, searchQuery]);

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

  const handleClearAll = async () => {
    setConfirmClear(false);
    setOpenMenuId(null);
    await cleanupAllOpfsPartials();
    await clearAllTransferRecords();
    await reload();
  };

  const handleReopen = (rec: PersistedTransferRecord) => {
    if (rec.roomId && rec.joinToken) {
      router.push(`/room/${rec.roomId}#t=${rec.joinToken}`);
      return;
    }
    if (rec.direction === "receive") {
      router.push("/receive");
      return;
    }
    router.push("/");
  };

  return (
    <div className="droplink-card animate-fade-up space-y-4 rounded-2xl p-4 sm:p-5">
      {/* Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
          <History className="h-3.5 w-3.5 text-slate-500 dark:text-[#8ba396]" />
          <span>{title}</span>
        </div>

        {showControls && records.length > 0 && (
          <div className="flex items-center gap-2">
            {confirmClear ? (
              <div className="inline-flex items-center gap-1.5 rounded-full border border-rose-500/35 bg-rose-500/10 px-2.5 py-1 text-xs">
                <span className="font-medium text-rose-600 dark:text-rose-300">
                  Clear all?
                </span>
                <button
                  type="button"
                  onClick={() => void handleClearAll()}
                  data-testid="confirm-clear-history-btn"
                  className="rounded-full bg-rose-500 px-2 py-0.5 text-[11px] font-semibold text-white hover:bg-rose-600"
                >
                  Confirm
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmClear(false)}
                  className="rounded-full px-1.5 py-0.5 text-[11px] font-medium text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmClear(true)}
                data-testid="clear-history-btn"
                className="btn-ghost-pill inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold text-rose-600 hover:border-rose-500/40 dark:text-rose-400"
              >
                <Trash2 className="h-3 w-3" />
                Clear history
              </button>
            )}
          </div>
        )}
      </div>

      {/* Tabs + Search + Status Filter */}
      {showControls && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            {!directionFilter && (
              <div
                role="tablist"
                aria-label="Transfer direction"
                className="inline-flex rounded-full border border-slate-200/80 bg-slate-100/70 p-0.5 text-xs dark:border-white/[0.08] dark:bg-white/[0.03]"
              >
                {(
                  [
                    { key: "all", label: `All (${counts.all})` },
                    { key: "send", label: `Sent (${counts.sent})` },
                    { key: "receive", label: `Received (${counts.received})` },
                  ] as const
                ).map((t) => {
                  const active = tab === t.key;
                  return (
                    <button
                      key={t.key}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => setTab(t.key)}
                      className={`rounded-full px-3.5 py-1 font-semibold transition ${
                        active
                          ? "bg-white text-slate-900 shadow-sm dark:bg-[#123322] dark:text-[#4ade80]"
                          : "text-slate-600 hover:text-slate-900 dark:text-[#8ba396] dark:hover:text-white"
                      }`}
                    >
                      {t.label}
                    </button>
                  );
                })}
              </div>
            )}

            <div className="droplink-input flex min-w-[200px] flex-1 items-center gap-2 rounded-full px-3.5 py-1.5 sm:max-w-xs">
              <Search className="h-3.5 w-3.5 shrink-0 text-slate-400 dark:text-[#7a9184]" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                aria-label="Search transfers by filename"
                placeholder="Search by filename..."
                className="min-w-0 flex-1 bg-transparent text-xs text-slate-900 outline-none placeholder:text-slate-400 dark:text-white dark:placeholder:text-[#6f8579]"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery("")}
                  aria-label="Clear search"
                  className="rounded-full p-0.5 text-slate-400 hover:text-slate-700 dark:hover:text-white"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            {(
              [
                { key: "all", label: "All statuses" },
                { key: "completed", label: "Completed" },
                { key: "interrupted", label: "Interrupted" },
                { key: "failed", label: "Failed" },
              ] as const
            ).map((f) => {
              const active = statusFilter === f.key;
              return (
                <button
                  key={f.key}
                  type="button"
                  onClick={() => setStatusFilter(f.key)}
                  className={`rounded-full border px-2.5 py-0.5 font-medium transition ${
                    active
                      ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-[#4ade80]"
                      : "border-slate-200/80 text-slate-600 hover:border-slate-300 dark:border-white/[0.08] dark:text-[#8ba396] dark:hover:border-white/20"
                  }`}
                >
                  {f.label}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* List */}
      {loading ? (
        <div className="py-6 text-center text-xs text-slate-500">
          Loading...
        </div>
      ) : filteredRecords.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-200/80 py-8 text-center text-xs text-slate-500 dark:border-white/[0.08] dark:text-[#7c9487]">
          {records.length === 0
            ? "No local transfer history yet"
            : "No transfers match your current filters"}
        </div>
      ) : (
        <div className="divide-y divide-slate-200/70 dark:divide-white/[0.06]">
          {filteredRecords.map((rec) => {
            const pct =
              rec.metadata.fileSize === 0
                ? 100
                : Math.min(
                    100,
                    Math.round(
                      (rec.bytesTransferred / rec.metadata.fileSize) * 1000
                    ) / 10
                  );
            const statusInfo = getHistoryStatus(rec);
            const canReopen = isResumableRecord(rec);

            return (
              <div
                key={rec.transferId}
                data-testid={`history-row-${rec.transferId}`}
                className="relative flex flex-wrap items-center justify-between gap-3 py-3 first:pt-1 last:pb-1"
              >
                <div className="flex min-w-0 flex-1 items-center gap-3">
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-slate-200/80 bg-slate-100/80 dark:border-white/[0.08] dark:bg-white/[0.04]">
                    <FileKindIcon name={rec.metadata.fileName} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <p className="truncate text-sm font-medium text-slate-900 dark:text-white">
                        {rec.metadata.fileName}
                      </p>
                      <span className="inline-flex items-center gap-0.5 rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-semibold text-slate-600 dark:bg-white/[0.06] dark:text-[#9eb4a8]">
                        {rec.direction === "send" ? (
                          <>
                            <ArrowUpRight className="h-2.5 w-2.5" />
                            Sent
                          </>
                        ) : (
                          <>
                            <ArrowDownLeft className="h-2.5 w-2.5" />
                            Received
                          </>
                        )}
                      </span>
                    </div>

                    <p className="mt-0.5 text-xs tabular-nums text-slate-500 dark:text-[#7f968a]">
                      {formatBytes(rec.metadata.fileSize)}
                      {statusInfo.key === "interrupted" && rec.bytesTransferred > 0
                        ? ` · ${formatBytes(rec.bytesTransferred)} (${pct.toFixed(0)}%)`
                        : ""}
                      {rec.peerName
                        ? ` · ${rec.direction === "send" ? "To" : "From"} ${rec.peerName}`
                        : ""}
                      {" · "}
                      {formatDateStamp(rec.updatedAt)}
                    </p>

                    {statusInfo.key === "failed" && rec.error && (
                      <p className="mt-0.5 truncate text-[11px] text-rose-600 dark:text-rose-400">
                        {rec.error}
                      </p>
                    )}
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  <HistoryStatusBadge status={statusInfo} />

                  {showControls && canReopen && (
                    <button
                      type="button"
                      onClick={() => handleReopen(rec)}
                      className="btn-ghost-pill inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-semibold text-emerald-700 dark:text-[#4ade80]"
                    >
                      <ExternalLink className="h-3 w-3" />
                      Reopen
                    </button>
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
                      {canReopen && (
                        <button
                          type="button"
                          onClick={() => {
                            setOpenMenuId(null);
                            handleReopen(rec);
                          }}
                          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs font-medium text-emerald-700 transition hover:bg-emerald-500/15 dark:text-[#4ade80]"
                        >
                          <ExternalLink className="h-3.5 w-3.5" />
                          Reopen transfer
                        </button>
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

function HistoryStatusBadge({
  status,
}: {
  status: { key: HistoryStatus; label: string };
}) {
  if (status.key === "completed") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-700 dark:text-[#4ade80]">
        <CheckCircle2 className="h-3 w-3" />
        {status.label}
      </span>
    );
  }
  if (status.key === "failed") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-rose-600 dark:text-rose-400">
        <AlertCircle className="h-3 w-3" />
        {status.label}
      </span>
    );
  }
  if (status.key === "cancelled") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-slate-200/80 px-2.5 py-0.5 text-[11px] font-semibold text-slate-600 dark:bg-white/[0.06] dark:text-slate-400">
        <XCircle className="h-3 w-3" />
        {status.label}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-amber-700 dark:text-amber-300">
      <PauseCircle className="h-3 w-3" />
      {status.label}
    </span>
  );
}
