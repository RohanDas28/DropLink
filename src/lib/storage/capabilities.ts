import type { ReceiverStorageMode } from "../types/droplink";

export interface BrowserCapabilities {
  webRtcSupported: boolean;
  dataChannelSupported: boolean;
  fileSystemAccessSupported: boolean;
  opfsSupported: boolean;
  indexedDbSupported: boolean;
  estimatedQuotaBytes: number | null;
  estimatedUsageBytes: number | null;
  estimatedAvailableBytes: number | null;
  browserName: string;
}

export const SAFE_MEMORY_FALLBACK_MAX_BYTES = 256 * 1024 * 1024; // 256 MB cap

function detectBrowserName(): string {
  if (typeof navigator === "undefined") return "Server";
  const ua = navigator.userAgent;
  if (ua.includes("Edg/")) return "Microsoft Edge";
  if (ua.includes("Firefox/")) return "Mozilla Firefox";
  if (ua.includes("Chrome/")) return "Google Chrome";
  if (ua.includes("Safari/")) return "Safari";
  return "Modern Browser";
}

let cachedCapabilities: BrowserCapabilities | null = null;

export function getCachedBrowserCapabilities(): BrowserCapabilities | null {
  return cachedCapabilities;
}

export async function detectBrowserCapabilities(): Promise<BrowserCapabilities> {
  if (typeof window === "undefined") {
    return {
      webRtcSupported: false,
      dataChannelSupported: false,
      fileSystemAccessSupported: false,
      opfsSupported: false,
      indexedDbSupported: false,
      estimatedQuotaBytes: null,
      estimatedUsageBytes: null,
      estimatedAvailableBytes: null,
      browserName: "Server",
    };
  }

  const webRtcSupported = typeof RTCPeerConnection !== "undefined";
  const dataChannelSupported =
    webRtcSupported &&
    typeof RTCDataChannel !== "undefined" &&
    "createDataChannel" in RTCPeerConnection.prototype;

  const fileSystemAccessSupported =
    typeof (window as Window & { showSaveFilePicker?: unknown })
      .showSaveFilePicker === "function";

  let opfsSupported = false;
  let estimatedQuotaBytes: number | null = null;
  let estimatedUsageBytes: number | null = null;
  let estimatedAvailableBytes: number | null = null;

  if (navigator.storage) {
    opfsSupported = typeof navigator.storage.getDirectory === "function";
    if (typeof navigator.storage.estimate === "function") {
      try {
        const est = await navigator.storage.estimate();
        if (typeof est.quota === "number") estimatedQuotaBytes = est.quota;
        if (typeof est.usage === "number") estimatedUsageBytes = est.usage;
        if (
          estimatedQuotaBytes !== null &&
          estimatedUsageBytes !== null
        ) {
          estimatedAvailableBytes = Math.max(
            0,
            estimatedQuotaBytes - estimatedUsageBytes
          );
        }
      } catch {
        // ignore quota read failures
      }
    }
  }

  const indexedDbSupported = typeof indexedDB !== "undefined";

  const result: BrowserCapabilities = {
    webRtcSupported,
    dataChannelSupported,
    fileSystemAccessSupported,
    opfsSupported,
    indexedDbSupported,
    estimatedQuotaBytes,
    estimatedUsageBytes,
    estimatedAvailableBytes,
    browserName: detectBrowserName(),
  };
  cachedCapabilities = result;
  return result;
}

export function selectReceiverStorageMode(
  caps: BrowserCapabilities,
  fileSize: number,
  options?: { preferDirectSavePicker?: boolean }
): {
  mode: ReceiverStorageMode;
  warning: string | null;
  error: string | null;
} {
  // Optional direct Save-As picker mode (bypasses browser Ctrl+J Downloads manager)
  if (options?.preferDirectSavePicker && caps.fileSystemAccessSupported) {
    return { mode: "file-system-access", warning: null, error: null };
  }

  // Default: stream crash-safely to disk in OPFS and export via Browser Downloads (Ctrl+J)
  if (caps.opfsSupported) {
    if (
      caps.estimatedAvailableBytes !== null &&
      fileSize > caps.estimatedAvailableBytes
    ) {
      if (caps.fileSystemAccessSupported) {
        return {
          mode: "file-system-access",
          warning:
            "File exceeds browser Downloads staging quota; choose a destination folder directly on disk.",
          error: null,
        };
      }
      return {
        mode: "opfs-worker",
        warning:
          "Browser storage space may be smaller than this file. If space runs low, enable Ask Where to Save Files in Settings.",
        error: null,
      };
    }
    return {
      mode: "opfs-worker",
      warning: null,
      error: null,
    };
  }

  if (caps.fileSystemAccessSupported) {
    return { mode: "file-system-access", warning: null, error: null };
  }

  if (fileSize <= SAFE_MEMORY_FALLBACK_MAX_BYTES) {
    return {
      mode: "memory-fallback",
      warning:
        "This browser lacks streaming disk APIs (or is in Private/Incognito mode). Persistent resume across browser restarts is unavailable for this transfer.",
      error: null,
    };
  }

  return {
    mode: "unsupported",
    warning: null,
    error:
      "Cannot safely receive a file larger than 256 MB without disk streaming support. Please open DropLink in a standard (non-Incognito) HTTPS or localhost Google Chrome, Microsoft Edge, or Mozilla Firefox window.",
  };
}
