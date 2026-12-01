"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowRight, Download, Link2 } from "lucide-react";
import { parseDropLinkInput } from "@/components/DropLinkDashboard";
import { ResumeHistoryPanel } from "@/components/ResumeHistoryPanel";

export default function ReceivePage() {
  const router = useRouter();
  const [linkInput, setLinkInput] = useState("");
  const [error, setError] = useState<string | null>(null);

  const handleOpenLink = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const parsed = parseDropLinkInput(linkInput);
    if (!parsed) {
      setError("Invalid DropLink URL");
      return;
    }
    router.push(`/room/${parsed.roomId}#t=${parsed.joinToken}`);
  };

  return (
    <div className="mx-auto w-full max-w-3xl flex-1 space-y-5 py-4 sm:py-6">
      <div className="animate-fade-up">
        <div className="flex items-center gap-2.5">
          <Download className="h-6 w-6 text-emerald-600 dark:text-[#4ade80]" />
          <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
            Receive & Resume
          </h1>
        </div>
        <p className="mt-1.5 text-sm text-slate-600 dark:text-[#8ba396]">
          Paste a DropLink URL to receive files or resume a transfer.
        </p>
      </div>

      <form
        onSubmit={handleOpenLink}
        className="droplink-input animate-fade-up flex items-center gap-2 rounded-2xl p-1.5 pl-4"
      >
        <Link2 className="h-4 w-4 shrink-0 text-slate-500 dark:text-[#7a9184]" />
        <input
          type="text"
          value={linkInput}
          onChange={(e) => setLinkInput(e.target.value)}
          placeholder="Paste DropLink URL (e.g. https://...)"
          className="min-w-0 flex-1 bg-transparent py-2 text-sm text-slate-900 outline-none placeholder:text-slate-400 dark:text-white dark:placeholder:text-[#6f8579]"
        />
        <button
          type="submit"
          className="btn-emerald group inline-flex shrink-0 items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold"
        >
          Open
          <ArrowRight className="h-3.5 w-3.5 transition-transform duration-200 group-hover:translate-x-0.5" />
        </button>
      </form>

      {error && (
        <p className="text-xs font-medium text-rose-500">{error}</p>
      )}

      <ResumeHistoryPanel title="Recent Receives" directionFilter="receive" />
    </div>
  );
}
