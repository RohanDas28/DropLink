"use client";

import { useEffect, useState } from "react";
import {
  Check,
  Dices,
  ExternalLink,
  Settings as SettingsIcon,
} from "lucide-react";
import { BrandLogo } from "@/components/BrandLogo";
import { PeerSigil } from "@/components/PeerSigil";
import { ThemedSelect, ThemedSwitch } from "@/components/ThemedControls";
import { DEVELOPER_BRANDING } from "@/lib/config/branding";
import { getPeerSigilForName } from "@/lib/identity/wizard-identities";
import {
  DEFAULT_PREFERENCES,
  loadUserPreferences,
  randomizePeerDisplayName,
  saveUserPreferences,
  type UserPreferences,
} from "@/lib/storage/preferences";
import { CHUNK_SIZE_OPTIONS, type TuningMode } from "@/lib/types/droplink";
import { formatBytes } from "@/lib/utils/format";

const CHUNK_OPTIONS = CHUNK_SIZE_OPTIONS.map((sz) => ({
  value: sz,
  label: formatBytes(sz),
  hint: sz === 256 * 1024 ? "Default" : undefined,
}));

const MODE_OPTIONS: Array<{ value: TuningMode; label: string; hint?: string }> = [
  { value: "adaptive", label: "Adaptive", hint: "Recommended" },
  { value: "max-throughput", label: "Max Throughput" },
  { value: "low-memory", label: "Low Memory" },
];

export default function SettingsPage() {
  const [prefs, setPrefs] = useState<UserPreferences>(DEFAULT_PREFERENCES);
  const [savedToast, setSavedToast] = useState(false);

  useEffect(() => {
    queueMicrotask(() => setPrefs(loadUserPreferences()));
  }, []);

  const updatePrefs = (next: UserPreferences) => {
    setPrefs(next);
    saveUserPreferences(next);
    setSavedToast(true);
    setTimeout(() => setSavedToast(false), 1400);
  };

  return (
    <div className="mx-auto w-full max-w-3xl flex-1 space-y-5 py-4 sm:py-6">
      <div className="animate-fade-up flex items-center justify-between">
        <div>
          <div className="flex items-center gap-2.5">
            <SettingsIcon className="h-6 w-6 text-emerald-600 dark:text-[#4ade80]" />
            <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
              Settings
            </h1>
          </div>
          <p className="mt-1 text-sm text-slate-600 dark:text-[#8ba396]">
            Customize your device name, transfer speed profile, and save behavior.
          </p>
        </div>

        {savedToast && (
          <span className="animate-fade-up inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-3 py-1 text-xs font-semibold text-emerald-700 dark:text-[#4ade80]">
            <Check className="h-3.5 w-3.5" />
            Saved
          </span>
        )}
      </div>

      {/* Identity & Preferences Card */}
      <div className="droplink-card animate-fade-up space-y-4 rounded-2xl p-5">
        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-xs font-medium text-slate-600 dark:text-[#8ba396]">
            <span>
              Device Identity ({getPeerSigilForName(prefs.displayName).label})
            </span>
            <button
              type="button"
              onClick={() => {
                const next = randomizePeerDisplayName();
                setPrefs(next);
                setSavedToast(true);
                setTimeout(() => setSavedToast(false), 1400);
              }}
              data-testid="randomize-identity-btn"
              className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold text-emerald-700 transition hover:bg-emerald-500/15 dark:text-[#4ade80]"
            >
              <Dices className="h-3 w-3" />
              Randomize
            </button>
          </div>
          <div className="droplink-input flex items-center gap-2.5 rounded-xl px-3.5 py-2">
            <PeerSigil name={prefs.displayName} size="sm" />
            <input
              type="text"
              aria-label="Display Name"
              value={prefs.displayName}
              maxLength={64}
              onChange={(e) =>
                updatePrefs({ ...prefs, displayName: e.target.value })
              }
              className="w-full bg-transparent text-sm text-slate-900 outline-none dark:text-white"
            />
          </div>
        </div>

        <div className="grid gap-3.5 sm:grid-cols-2">
          <ThemedSelect
            label="Transfer Block Size"
            value={prefs.tuning.chunkSize}
            options={CHUNK_OPTIONS}
            testId="settings-chunk-select"
            onChange={(chunkSize) =>
              updatePrefs({
                ...prefs,
                tuning: { ...prefs.tuning, chunkSize },
              })
            }
          />

          <ThemedSelect
            label="Speed Profile"
            value={prefs.tuning.mode}
            options={MODE_OPTIONS}
            testId="settings-mode-select"
            onChange={(mode) =>
              updatePrefs({
                ...prefs,
                tuning: {
                  ...prefs.tuning,
                  mode,
                  highWaterMarkBytes:
                    mode === "max-throughput"
                      ? 8 * 1024 * 1024
                      : mode === "low-memory"
                        ? 1024 * 1024
                        : 4 * 1024 * 1024,
                  maxInFlightBytes:
                    mode === "max-throughput"
                      ? 24 * 1024 * 1024
                      : mode === "low-memory"
                        ? 4 * 1024 * 1024
                        : 16 * 1024 * 1024,
                },
              })
            }
          />
        </div>

        <div className="grid gap-3 pt-1 sm:grid-cols-2">
          <ThemedSwitch
            checked={prefs.tuning.allowTurnFallback}
            label="Relay fallback"
            hint="Use a relay server if a direct connection isn't available"
            onChange={(allowTurnFallback) =>
              updatePrefs({
                ...prefs,
                tuning: { ...prefs.tuning, allowTurnFallback },
              })
            }
          />
          <ThemedSwitch
            checked={prefs.tuning.preferDirectSavePicker}
            label="Ask where to save files"
            hint="Choose a destination folder upfront instead of saving to Downloads"
            onChange={(preferDirectSavePicker) =>
              updatePrefs({
                ...prefs,
                tuning: { ...prefs.tuning, preferDirectSavePicker },
              })
            }
          />
        </div>
      </div>

      {/* Creator & Personal Brand Card */}
      <div className="droplink-card animate-fade-up flex flex-col justify-between gap-4 rounded-2xl p-5 sm:flex-row sm:items-center">
        <div className="flex items-center gap-3.5">
          <BrandLogo size="lg" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-bold text-slate-900 dark:text-white">
                {DEVELOPER_BRANDING.appName}
              </h2>
              <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 dark:text-[#4ade80]">
                {DEVELOPER_BRANDING.brandByline}
              </span>
            </div>
            <p className="mt-1 text-xs text-slate-600 dark:text-[#8ba396]">
              Files move between devices, not through a cloud drive.
            </p>
          </div>
        </div>

        <a
          href={DEVELOPER_BRANDING.portfolioUrl}
          target="_blank"
          rel="noopener noreferrer"
          aria-label="Open Rohan Das homepage"
          className="btn-ghost-pill inline-flex shrink-0 items-center gap-1.5 rounded-full px-4 py-2 text-xs font-semibold text-emerald-700 dark:text-[#4ade80]"
        >
          <span>{DEVELOPER_BRANDING.domainLabel}</span>
          <ExternalLink className="h-3.5 w-3.5" />
        </a>
      </div>
    </div>
  );
}
