import {
  pickRandomWizardPeerName,
  WIZARD_PEER_NAMES,
} from "@/lib/identity/wizard-identities";
import type { TransferTuningConfig } from "@/lib/types/droplink";
import { DEFAULT_TUNING_CONFIG } from "@/lib/types/droplink";

export interface UserPreferences {
  displayName: string;
  tuning: TransferTuningConfig;
}

const STORAGE_KEY = "droplink-preferences-v1";

export const DEFAULT_PREFERENCES: UserPreferences = {
  displayName: WIZARD_PEER_NAMES[0],
  tuning: { ...DEFAULT_TUNING_CONFIG },
};

export function loadUserPreferences(): UserPreferences {
  if (typeof window === "undefined") return DEFAULT_PREFERENCES;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as Partial<UserPreferences>) : null;
    const savedName = parsed?.displayName?.trim();
    const needsGeneratedName = !savedName || savedName === "My Computer";
    const resolvedName = needsGeneratedName
      ? pickRandomWizardPeerName()
      : savedName;

    const prefs: UserPreferences = {
      displayName: resolvedName,
      tuning: {
        ...DEFAULT_TUNING_CONFIG,
        ...(parsed?.tuning || {}),
      },
    };

    if (needsGeneratedName) {
      saveUserPreferences(prefs);
    }
    return prefs;
  } catch {
    return {
      displayName: pickRandomWizardPeerName(),
      tuning: { ...DEFAULT_TUNING_CONFIG },
    };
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

export function randomizePeerDisplayName(): UserPreferences {
  const current = loadUserPreferences();
  const next: UserPreferences = {
    ...current,
    displayName: pickRandomWizardPeerName(current.displayName),
  };
  saveUserPreferences(next);
  return next;
}
