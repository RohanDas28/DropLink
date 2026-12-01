"use client";

import {
  getPeerSigilForName,
  type PeerSigilId,
} from "@/lib/identity/wizard-identities";

function SigilGlyph({
  sigilId,
  className,
}: {
  sigilId: PeerSigilId;
  className: string;
}) {
  switch (sigilId) {
    case "wand-star":
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
          <path d="M4 20 15 9" />
          <path d="m17 3 .9 2.1L20 6l-2.1.9L17 9l-.9-2.1L14 6l2.1-.9L17 3Z" />
          <path d="M8 6h2M9 5v2M18 14h2M19 13v2" />
        </svg>
      );
    case "crescent-moon":
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
          <path d="M19.5 14.5A8 8 0 0 1 9.5 4.5a7.5 7.5 0 1 0 10 10Z" />
          <path d="m16 5 .6 1.4L18 7l-1.4.6L16 9l-.6-1.4L14 7l1.4-.6L16 5Z" />
        </svg>
      );
    case "owl-crest":
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
          <path d="M6 5l2.5 2.5h7L18 5v6.5a6.5 6.5 0 0 1-12 0V5Z" />
          <circle cx="9.5" cy="11" r="1.4" />
          <circle cx="14.5" cy="11" r="1.4" />
          <path d="m12 12.5-1 1.5h2l-1-1.5Z" />
          <path d="M9 19l1-2M15 19l-1-2" />
        </svg>
      );
    case "phoenix-plume":
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
          <path d="M12 20c4.5-2.5 7-6.5 6.5-12-3 1.2-5 3.4-6.5 6.2C10.5 11.4 8.5 9.2 5.5 8 5 13.5 7.5 17.5 12 20Z" />
          <path d="M12 20V5M9.5 6.5 12 4l2.5 2.5" />
        </svg>
      );
    case "alchemist-flask":
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
          <path d="M9 3h6M10 3v5l-5.2 8.7A2 2 0 0 0 6.5 20h11a2 2 0 0 0 1.7-3.3L14 8V3" />
          <path d="M7.5 15h9" />
          <circle cx="11" cy="17.5" r="0.8" fill="currentColor" />
        </svg>
      );
    case "lightning-crest":
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
          <circle cx="12" cy="12" r="9" />
          <path d="M13 6 8.5 12.5H12L11 18l4.5-6.5H12L13 6Z" />
        </svg>
      );
    case "stag-crown":
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
          <path d="M12 20v-7l-3-3M12 13l3-3" />
          <path d="M9 10C6.5 9 5 7 5 4M7 8V5M15 10c2.5-1 4-3 4-6M17 8V5" />
          <circle cx="12" cy="15.5" r="1.5" />
        </svg>
      );
    case "hourglass":
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
          <path d="M7 4h10M7 20h10" />
          <path d="M8 4v3.5a4 4 0 0 0 4 4 4 4 0 0 0 4-4V4" />
          <path d="M8 20v-3.5a4 4 0 0 1 4-4 4 4 0 0 1 4 4V20" />
        </svg>
      );
    case "rune-shield":
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
          <path d="M12 3 4.5 6.5v5.5c0 4.6 3.2 7.8 7.5 9 4.3-1.2 7.5-4.4 7.5-9V6.5L12 3Z" />
          <path d="M12 7v10M8.5 10.5 12 7l3.5 3.5-3.5 3.5-3.5-3.5Z" />
        </svg>
      );
    case "raven-quill":
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
          <path d="M20 4c-5.5 0-11 3.5-13.5 10.5L4 20l5.5-2.5C16.5 15 20 9.5 20 4Z" />
          <path d="M15 9 4 20M11 8l-2 4" />
        </svg>
      );
    case "compass-star":
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
          <circle cx="12" cy="12" r="9" />
          <path d="m12 6 1.8 4.2L18 12l-4.2 1.8L12 18l-1.8-4.2L6 12l4.2-1.8L12 6Z" />
        </svg>
      );
    case "crystal-orb":
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
          <path d="M12 3 5.5 9.5 12 21l6.5-11.5L12 3Z" />
          <path d="M5.5 9.5h13M12 3v18" />
        </svg>
      );
  }
}

const SIZE_CLASSES = {
  xs: { box: "h-5 w-5 rounded-md", icon: "h-3 w-3" },
  sm: { box: "h-7 w-7 rounded-lg", icon: "h-3.5 w-3.5" },
  md: { box: "h-9 w-9 rounded-xl", icon: "h-4 w-4" },
  lg: { box: "h-12 w-12 rounded-full", icon: "h-5 w-5" },
} as const;

export function PeerSigil({
  name,
  size = "md",
  muted = false,
  className = "",
}: {
  name: string;
  size?: "xs" | "sm" | "md" | "lg";
  muted?: boolean;
  className?: string;
}) {
  const style = getPeerSigilForName(name);
  const dims = SIZE_CLASSES[size];

  return (
    <span
      title={`${name} · ${style.label}`}
      data-sigil={style.sigilId}
      className={`inline-flex shrink-0 items-center justify-center border transition-all duration-300 ${dims.box} ${
        muted
          ? "border-slate-300/80 bg-slate-100 text-slate-400 dark:border-white/[0.1] dark:bg-white/[0.03] dark:text-[#7c9487]"
          : `${style.borderClass} ${style.bgClass} ${style.textClass}`
      } ${className}`}
    >
      <SigilGlyph sigilId={style.sigilId} className={dims.icon} />
    </span>
  );
}
