"use client";

import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown } from "lucide-react";

export interface SelectOption<T extends string | number> {
  value: T;
  label: string;
  hint?: string;
}

interface MenuPlacement {
  top?: number;
  bottom?: number;
  left: number;
  width: number;
  maxHeight: number;
}

export function ThemedSelect<T extends string | number>({
  value,
  options,
  onChange,
  label,
  testId,
}: {
  value: T;
  options: SelectOption<T>[];
  onChange: (value: T) => void;
  label?: string;
  testId?: string;
}) {
  const [open, setOpen] = useState(false);
  const [placement, setPlacement] = useState<MenuPlacement>({
    top: 0,
    left: 0,
    width: 220,
    maxHeight: 260,
  });

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const listboxId = useId();

  const selected = options.find((o) => o.value === value) ?? options[0];

  const computePlacement = (): MenuPlacement | null => {
    const el = triggerRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    const estimatedHeight = Math.min(260, options.length * 40 + 12);
    const spaceBelow = window.innerHeight - rect.bottom - 10;
    const spaceAbove = rect.top - 10;
    const openUpward = spaceBelow < estimatedHeight && spaceAbove > spaceBelow;

    if (openUpward) {
      return {
        bottom: window.innerHeight - rect.top + 6,
        left: rect.left,
        width: rect.width,
        maxHeight: Math.max(120, Math.min(280, spaceAbove)),
      };
    }
    return {
      top: rect.bottom + 6,
      left: rect.left,
      width: rect.width,
      maxHeight: Math.max(120, Math.min(280, spaceBelow)),
    };
  };

  useEffect(() => {
    if (!open) return;

    const handleOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        triggerRef.current?.contains(target) ||
        menuRef.current?.contains(target)
      ) {
        return;
      }
      setOpen(false);
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    const handleScrollOrResize = () => {
      const next = computePlacement();
      if (next) setPlacement(next);
    };

    document.addEventListener("mousedown", handleOutside);
    document.addEventListener("keydown", handleKey);
    window.addEventListener("scroll", handleScrollOrResize, true);
    window.addEventListener("resize", handleScrollOrResize);
    return () => {
      document.removeEventListener("mousedown", handleOutside);
      document.removeEventListener("keydown", handleKey);
      window.removeEventListener("scroll", handleScrollOrResize, true);
      window.removeEventListener("resize", handleScrollOrResize);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, options.length]);

  const handleToggle = () => {
    if (!open) {
      const next = computePlacement();
      if (next) setPlacement(next);
    }
    setOpen((v) => !v);
  };

  const menu =
    open && typeof document !== "undefined"
      ? createPortal(
          <div
            ref={menuRef}
            id={listboxId}
            role="listbox"
            style={{
              position: "fixed",
              ...(placement.top !== undefined ? { top: placement.top } : {}),
              ...(placement.bottom !== undefined
                ? { bottom: placement.bottom }
                : {}),
              left: placement.left,
              width: placement.width,
              maxHeight: placement.maxHeight,
              zIndex: 9999,
            }}
            className="droplink-popover animate-popover-in overflow-y-auto rounded-xl p-1"
          >
            {options.map((opt) => {
              const isSelected = opt.value === value;
              return (
                <button
                  key={String(opt.value)}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  onClick={() => {
                    onChange(opt.value);
                    setOpen(false);
                  }}
                  className={`flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-xs font-medium transition-colors sm:text-sm ${
                    isSelected
                      ? "bg-emerald-500/15 text-emerald-700 dark:bg-[#4ade80]/15 dark:text-[#4ade80]"
                      : "text-slate-800 hover:bg-slate-100 dark:text-slate-100 dark:hover:bg-white/[0.08]"
                  }`}
                >
                  <span className="flex items-center gap-2 truncate">
                    <span>{opt.label}</span>
                    {opt.hint && (
                      <span className="text-[11px] opacity-65">
                        {opt.hint}
                      </span>
                    )}
                  </span>
                  {isSelected && (
                    <Check className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-[#4ade80]" />
                  )}
                </button>
              );
            })}
          </div>,
          document.body
        )
      : null;

  return (
    <div className="relative">
      {label && (
        <span className="mb-1.5 block text-xs font-medium text-slate-600 dark:text-[#8ba396]">
          {label}
        </span>
      )}
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-expanded={open}
        aria-controls={listboxId}
        data-testid={testId}
        onClick={handleToggle}
        className={`droplink-input flex w-full items-center justify-between gap-2 rounded-xl px-3.5 py-2.5 text-left text-xs font-medium text-slate-900 outline-none focus-visible:ring-2 focus-visible:ring-[#4ade80]/50 dark:text-white sm:text-sm ${
          open ? "border-[#4ade80]/60 ring-2 ring-[#4ade80]/15" : ""
        }`}
      >
        <span className="truncate">{selected?.label ?? String(value)}</span>
        <ChevronDown
          className={`h-4 w-4 shrink-0 text-slate-400 transition-transform duration-200 dark:text-[#8ba396] ${
            open ? "rotate-180 text-emerald-600 dark:text-[#4ade80]" : ""
          }`}
        />
      </button>
      {menu}
    </div>
  );
}

export function ThemedSwitch({
  checked,
  onChange,
  label,
  hint,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  hint?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className="group flex w-full items-center justify-between gap-3 rounded-xl border border-slate-200/80 bg-white/75 px-3.5 py-2.5 text-left transition hover:border-emerald-500/40 dark:border-white/[0.08] dark:bg-white/[0.03] dark:hover:border-[#4ade80]/35"
    >
      <div>
        <div className="text-xs font-semibold text-slate-900 dark:text-white sm:text-sm">
          {label}
        </div>
        {hint && (
          <div className="mt-0.5 text-[11px] text-slate-500 dark:text-[#8ba396]">
            {hint}
          </div>
        )}
      </div>

      <span
        className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors duration-200 ${
          checked
            ? "border-[#4ade80]/60 bg-[#4ade80]"
            : "border-slate-300 bg-slate-200 dark:border-white/15 dark:bg-white/10"
        }`}
      >
        <span
          className={`inline-block h-4 w-4 rounded-full shadow-sm transition-transform duration-200 ${
            checked
              ? "translate-x-6 bg-[#04150b]"
              : "translate-x-1 bg-white dark:bg-slate-300"
          }`}
        />
      </span>
    </button>
  );
}
