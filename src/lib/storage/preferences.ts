import type { TransferTuningConfig } from "@/lib/types/droplink";
import { DEFAULT_TUNING_CONFIG } from "@/lib/types/droplink";

export interface UserPreferences {
  displayName: string;
  tuning: TransferTuningConfig;
}

const STORAGE_KEY = "droplink-preferences-v1";

export const DEFAULT_PREFERENCES: UserPreferences = {
  displayName: "My Computer",
  tuning: { ...DEFAULT_TUNING_CONFIG },
};

export function loadUserPreferences(): UserPreferences {
  if (typeof window === "undefined") return DEFAULT_PREFERENCES;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_PREFERENCES;
    const parsed = JSON.parse(raw) as Partial<UserPreferences>;
    return {
      displayName: parsed.displayName?.trim() || DEFAULT_PREFERENCES.displayName,
      tuning: {
        ...DEFAULT_TUNING_CONFIG,
        ...(parsed.tuning || {}),
      },
    };
  } catch {
    return DEFAULT_PREFERENCES;
  }
}

export function saveUserPreferences(prefs: UserPreferences): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // ignore
  }
}
