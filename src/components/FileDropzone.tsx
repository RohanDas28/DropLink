"use client";

import { useRef, useState } from "react";
import { Folder, Plus } from "lucide-react";

function EmeraldFolderIllustration() {
  return (
    <div className="animate-folder-float relative mx-auto mb-3.5 h-20 w-24 select-none">
      <div className="absolute inset-x-2 top-3 h-14 rounded-full bg-[#4ade80]/25 blur-xl transition-all duration-300 group-hover:bg-[#4ade80]/40" />

      <svg
        viewBox="0 0 120 96"
        className="relative h-full w-full overflow-visible"
        aria-hidden="true"
      >
        <defs>
          <linearGradient id="dl-folder-back" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#166534" />
            <stop offset="100%" stopColor="#0f3d23" />
          </linearGradient>
          <linearGradient id="dl-folder-front" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="#4ade80" />
            <stop offset="100%" stopColor="#22c55e" />
          </linearGradient>
        </defs>

        <path
          d="M18 32 C18 28 21 25 25 25 L46 25 L53 32 L95 32 C99 32 102 35 102 39 L102 74 C102 78 99 81 95 81 L25 81 C21 81 18 78 18 74 Z"
          fill="url(#dl-folder-back)"
        />

        <g className="origin-bottom transition-transform duration-300 group-hover:-translate-x-1.5 group-hover:-translate-y-1.5 group-hover:-rotate-6">
          <rect
            x="24"
            y="14"
            width="28"
            height="34"
            rx="5"
            transform="rotate(-14 38 31)"
            fill="#1f2f27"
            stroke="rgba(255,255,255,0.22)"
            strokeWidth="1"
          />
          <polygon
            points="35,24 35,34 44,29"
            transform="rotate(-14 38 31)"
            fill="#9ae6b4"
          />
        </g>

        <g className="origin-bottom transition-transform duration-300 group-hover:-translate-y-2">
          <rect
            x="46"
            y="8"
            width="30"
            height="36"
            rx="5"
            fill="#283d33"
            stroke="rgba(255,255,255,0.25)"
            strokeWidth="1"
          />
          <path
            d="M52 34 L58 25 L63 30 L67 26 L71 34 Z"
            fill="#86efac"
            opacity="0.9"
          />
          <circle cx="57" cy="18" r="2.5" fill="#bbf7d0" />
        </g>

        <g className="origin-bottom transition-transform duration-300 group-hover:translate-x-1.5 group-hover:-translate-y-1.5 group-hover:rotate-6">
          <rect
            x="66"
            y="15"
            width="28"
            height="34"
            rx="5"
            transform="rotate(14 80 32)"
            fill="#1f2f27"
            stroke="rgba(255,255,255,0.22)"
            strokeWidth="1"
          />
          <rect
            x="72"
            y="24"
            width="16"
            height="2.5"
            rx="1"
            transform="rotate(14 80 32)"
            fill="#9ae6b4"
            opacity="0.9"
          />
          <rect
            x="72"
            y="30"
            width="12"
            height="2.5"
            rx="1"
            transform="rotate(14 80 32)"
            fill="#9ae6b4"
            opacity="0.65"
          />
        </g>

        <path
          d="M16 40 C16 36 19 33 23 33 L97 33 C101 33 104 36 104 40 L101 76 C101 80 98 83 94 83 L26 83 C22 83 19 80 19 76 Z"
          fill="url(#dl-folder-front)"
        />
        <path
          d="M22 34 L98 34"
          stroke="rgba(255,255,255,0.45)"
          strokeWidth="1.2"
          strokeLinecap="round"
        />
      </svg>
    </div>
  );
}

export function FileDropzone({
  onFilesSelected,
  compact = false,
  disabled = false,
  label,
  sublabel,
}: {
  onFilesSelected: (files: File[]) => void;
  compact?: boolean;
  disabled?: boolean;
  label?: string;
  sublabel?: string;
}) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [dragging, setDragging] = useState(false);

  const handleFiles = (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    onFilesSelected(Array.from(fileList));
  };

  if (compact) {
    return (
      <div
        onDragOver={(e) => {
          e.preventDefault();
          if (!disabled) setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          if (!disabled) handleFiles(e.dataTransfer.files);
        }}
        onClick={() => {
          if (!disabled) inputRef.current?.click();
        }}
        role="button"
        tabIndex={disabled ? -1 : 0}
        onKeyDown={(e) => {
          if (!disabled && (e.key === "Enter" || e.key === " ")) {
            e.preventDefault();
            inputRef.current?.click();
          }
        }}
        className={`group flex cursor-pointer items-center justify-between gap-3 rounded-2xl border border-dashed px-4 py-3 transition-all duration-200 ${
          dragging
            ? "border-[#4ade80] bg-[#4ade80]/10"
            : "border-emerald-500/30 bg-emerald-500/[0.04] hover:border-[#4ade80]/65 hover:bg-emerald-500/[0.07]"
        } ${disabled ? "pointer-events-none opacity-50" : ""}`}
      >
        <input
          ref={inputRef}
          type="file"
          multiple
          className="hidden"
          onChange={(e) => {
            handleFiles(e.target.files);
            e.target.value = "";
          }}
        />
        <div className="flex items-center gap-3">
          <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-600 transition-transform duration-200 group-hover:scale-105 dark:text-[#4ade80]">
            <Plus className="h-4 w-4 transition-transform duration-200 group-hover:rotate-90" />
          </span>
          <div>
            <p className="text-xs font-semibold text-slate-900 dark:text-white sm:text-sm">
              {label || "Drop files to send"}
            </p>
            {sublabel && (
              <p className="text-[11px] text-slate-500 dark:text-[#8ba396]">
                {sublabel}
              </p>
            )}
          </div>
        </div>
        <span className="btn-ghost-pill rounded-xl px-3.5 py-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200">
          Browse
        </span>
      </div>
    );
  }

  return (
    <div
      onDragOver={(e) => {
        e.preventDefault();
        if (!disabled) setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        if (!disabled) handleFiles(e.dataTransfer.files);
      }}
      onClick={() => {
        if (!disabled) inputRef.current?.click();
      }}
      role="button"
      tabIndex={disabled ? -1 : 0}
      onKeyDown={(e) => {
        if (!disabled && (e.key === "Enter" || e.key === " ")) {
          e.preventDefault();
          inputRef.current?.click();
        }
      }}
      className={`group relative cursor-pointer overflow-hidden rounded-2xl border border-dashed px-6 py-10 text-center transition-all duration-300 sm:py-12 ${
        dragging
          ? "scale-[1.01] border-[#4ade80] bg-[#4ade80]/10 shadow-xl shadow-emerald-500/15"
          : "border-emerald-600/30 bg-emerald-500/[0.04] hover:border-emerald-500/65 hover:bg-emerald-500/[0.07] dark:border-[#4ade80]/25 dark:bg-[#0b1912]/65 dark:hover:border-[#4ade80]/60"
      } ${disabled ? "pointer-events-none opacity-50" : ""}`}
    >
      <input
        ref={inputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          handleFiles(e.target.files);
          e.target.value = "";
        }}
      />

      <EmeraldFolderIllustration />

      <p className="text-base font-semibold text-slate-900 dark:text-white">
        Drop files or{" "}
        <span className="text-emerald-600 dark:text-[#4ade80]">browse</span>
      </p>

      <div className="btn-ghost-pill mt-4 inline-flex items-center gap-2 rounded-xl px-4 py-2 text-xs font-semibold text-slate-800 dark:text-white">
        <Folder className="h-3.5 w-3.5 text-emerald-600 dark:text-[#4ade80]" />
        Choose Files
      </div>
    </div>
  );
}
