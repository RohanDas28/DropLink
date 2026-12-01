"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowRight, Layers, Radio } from "lucide-react";
import { ResumeHistoryPanel } from "@/components/ResumeHistoryPanel";

interface ActiveRoomSummary {
  roomId: string;
  joinToken: string;
  role?: string;
}

export default function TransfersPage() {
  const [activeRoom, setActiveRoom] = useState<ActiveRoomSummary | null>(null);

  useEffect(() => {
    try {
      for (let i = 0; i < sessionStorage.length; i++) {
        const key = sessionStorage.key(i);
        if (key && key.startsWith("droplink-session:")) {
          const raw = sessionStorage.getItem(key);
          if (raw) {
            const parsed = JSON.parse(raw) as ActiveRoomSummary;
            if (parsed.roomId && parsed.joinToken) {
              queueMicrotask(() => setActiveRoom(parsed));
              break;
            }
          }
        }
      }
    } catch {
      // ignore
    }
  }, []);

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
            Active session shortcut and local transfer history.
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

      {activeRoom && (
        <Link
          href={`/room/${activeRoom.roomId}#t=${activeRoom.joinToken}`}
          className="droplink-card animate-fade-up flex items-center justify-between rounded-2xl border-emerald-500/35 p-4 transition hover:border-[#4ade80]/70"
        >
          <div className="flex items-center gap-3">
            <span className="relative flex h-3 w-3">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[#4ade80] opacity-75" />
              <span className="relative inline-flex h-3 w-3 rounded-full bg-[#4ade80]" />
            </span>
            <div>
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-white">
                <Radio className="h-3.5 w-3.5 text-emerald-600 dark:text-[#4ade80]" />
                Resume Active Room
              </div>
              <p className="font-mono text-xs text-slate-500 dark:text-[#8ba396]">
                {activeRoom.roomId} ({activeRoom.role || "peer"})
              </p>
            </div>
          </div>
          <ArrowRight className="h-4 w-4 text-emerald-600 dark:text-[#4ade80]" />
        </Link>
      )}

      <ResumeHistoryPanel title="All Saved Transfers" />
    </div>
  );
}
