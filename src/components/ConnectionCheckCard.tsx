"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  RefreshCw,
  ShieldCheck,
  WifiOff,
} from "lucide-react";
import {
  checkWebAppTurnConfigured,
  wakeSignallingServer,
} from "@/lib/signalling/client";
import { detectBrowserCapabilities } from "@/lib/storage/capabilities";
import { loadUserPreferences } from "@/lib/storage/preferences";
import { runStunPreflightCheck } from "@/lib/webrtc/ice-config";

type CheckTone = "ok" | "warn" | "error" | "checking";

interface CheckRowState {
  value: string;
  tone: CheckTone;
}

export interface ConnectionCheckState {
  browser: CheckRowState;
  network: CheckRowState;
  direct: CheckRowState;
  relay: CheckRowState;
  limitedStorage: boolean;
  networkError: string | null;
}

const INITIAL_STATE: ConnectionCheckState = {
  browser: { value: "Checking...", tone: "checking" },
  network: { value: "Checking...", tone: "checking" },
  direct: { value: "Checking...", tone: "checking" },
  relay: { value: "Checking...", tone: "checking" },
  limitedStorage: false,
  networkError: null,
};

function computeAdvisory(
  state: ConnectionCheckState,
  hasLargeFiles: boolean
): string | null {
  if (state.network.value === "Offline") {
    return "You appear to be offline. Connect to a network to start a transfer.";
  }
  if (state.browser.tone === "error") {
    return "This browser does not support direct device-to-device transfers.";
  }
  if (state.network.tone === "error" && state.networkError) {
    return state.networkError;
  }
  if (state.limitedStorage && hasLargeFiles) {
    return "Private/restricted browsing limits large downloads. Use a standard HTTPS window for large files.";
  }
  if (
    state.direct.tone === "warn" &&
    state.relay.tone !== "checking" &&
    state.relay.value !== "Configured" &&
    hasLargeFiles
  ) {
    return "Your network may block direct connections between different networks, and no relay fallback is configured.";
  }
  if (state.network.tone === "warn" && state.networkError) {
    return state.networkError;
  }
  return null;
}

export function ConnectionCheckCard({
  hasLargeFiles = false,
}: {
  hasLargeFiles?: boolean;
}) {
  const [state, setState] = useState<ConnectionCheckState>(INITIAL_STATE);
  const [running, setRunning] = useState(false);
  const runIdRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const advisory = useMemo(
    () => computeAdvisory(state, hasLargeFiles),
    [state, hasLargeFiles]
  );

  const runChecks = useCallback(async (forceWakeCheck = false) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const runId = ++runIdRef.current;
    const isCurrent = () =>
      runId === runIdRef.current && !controller.signal.aborted;

    const prefs = loadUserPreferences();
    const online = typeof navigator !== "undefined" ? navigator.onLine : true;

    setRunning(true);
    setState({
      browser: { value: "Checking...", tone: "checking" },
      network: online
        ? { value: "Checking...", tone: "checking" }
        : { value: "Offline", tone: "error" },
      direct: online
        ? { value: "Checking...", tone: "checking" }
        : { value: "Offline", tone: "error" },
      relay: !prefs.tuning.allowTurnFallback
        ? { value: "Disabled", tone: "warn" }
        : online
          ? { value: "Checking...", tone: "checking" }
          : { value: "Offline", tone: "error" },
      limitedStorage: false,
      networkError: null,
    });

    // 1. Browser compatibility (resolves immediately, never waits on network/STUN)
    const capsPromise = detectBrowserCapabilities()
      .then((caps) => {
        if (!isCurrent()) return;
        if (!caps.webRtcSupported || !caps.dataChannelSupported) {
          setState((prev) => ({
            ...prev,
            browser: { value: "Unsupported", tone: "error" },
            limitedStorage: false,
          }));
          return;
        }
        if (!caps.opfsSupported && !caps.fileSystemAccessSupported) {
          setState((prev) => ({
            ...prev,
            browser: { value: "Limited", tone: "warn" },
            limitedStorage: true,
          }));
          return;
        }
        setState((prev) => ({
          ...prev,
          browser: { value: "Supported", tone: "ok" },
          limitedStorage: false,
        }));
      })
      .catch(() => {
        if (!isCurrent()) return;
        setState((prev) => ({
          ...prev,
          browser: { value: "Limited", tone: "warn" },
          limitedStorage: true,
        }));
      });

    if (!online) {
      await capsPromise;
      if (isCurrent()) setRunning(false);
      return;
    }

    // 2. Direct connection check (STUN preflight, updates independently)
    const directPromise = runStunPreflightCheck(2600)
      .then((res) => {
        if (!isCurrent()) return;
        let row: CheckRowState;
        if (res.stunReachable && res.natTypeHint !== "symmetric-suspected") {
          row = { value: "Available", tone: "ok" };
        } else if (
          res.stunReachable &&
          res.natTypeHint === "symmetric-suspected"
        ) {
          row = { value: "May need relay", tone: "warn" };
        } else if (res.hostCount > 0) {
          row = { value: "Same network only", tone: "warn" };
        } else {
          row = { value: "Restricted", tone: "warn" };
        }
        setState((prev) => ({ ...prev, direct: row }));
      })
      .catch(() => {
        if (!isCurrent()) return;
        setState((prev) => ({
          ...prev,
          direct: { value: "Restricted", tone: "warn" },
        }));
      });

    // 3. Signalling wake/health check + web TURN config check in parallel
    let sigTurnConfigured = false;
    let webTurnConfigured = false;

    const sigPromise = wakeSignallingServer({
      forceCheck: forceWakeCheck,
      signal: controller.signal,
      onProgress: (p) => {
        if (!isCurrent()) return;
        if (p.phase === "waking") {
          setState((prev) => ({
            ...prev,
            network: {
              value: `Waking server (${Math.floor(p.elapsedMs / 1000)}s)...`,
              tone: "checking",
            },
          }));
        } else if (p.phase === "ready") {
          setState((prev) => ({
            ...prev,
            network: { value: "Available", tone: "ok" },
            networkError: null,
          }));
        }
      },
    })
      .then((sig) => {
        if (!isCurrent()) return;
        sigTurnConfigured = sig.turnConfigured;
        const networkRow: CheckRowState = sig.ok
          ? { value: "Available", tone: "ok" }
          : sig.originBlocked
            ? { value: "Origin blocked", tone: "error" }
            : { value: "Server unavailable", tone: "warn" };

        setState((prev) => ({
          ...prev,
          network: networkRow,
          networkError: sig.ok ? null : sig.error || null,
          relay:
            prefs.tuning.allowTurnFallback && sig.turnConfigured
              ? { value: "Configured", tone: "ok" }
              : prev.relay,
        }));
      })
      .catch((err) => {
        if (!isCurrent() || (err as Error).name === "AbortError") return;
        const msg =
          err instanceof Error ? err.message : "Transfer server unreachable.";
        setState((prev) => ({
          ...prev,
          network: { value: "Server unavailable", tone: "warn" },
          networkError: msg,
        }));
      });

    const webTurnPromise = prefs.tuning.allowTurnFallback
      ? checkWebAppTurnConfigured(forceWakeCheck)
          .then((configured) => {
            if (!isCurrent()) return;
            webTurnConfigured = configured;
            if (configured) {
              setState((prev) => ({
                ...prev,
                relay: { value: "Configured", tone: "ok" },
              }));
            }
          })
          .catch(() => {
            // ignore
          })
      : Promise.resolve();

    const relayPromise = prefs.tuning.allowTurnFallback
      ? Promise.allSettled([sigPromise, webTurnPromise]).then(() => {
          if (!isCurrent()) return;
          const configured = sigTurnConfigured || webTurnConfigured;
          setState((prev) => ({
            ...prev,
            relay: configured
              ? { value: "Configured", tone: "ok" }
              : { value: "Not configured", tone: "warn" },
          }));
        })
      : Promise.resolve();

    await Promise.allSettled([
      capsPromise,
      directPromise,
      sigPromise,
      relayPromise,
    ]);
    if (isCurrent()) {
      setRunning(false);
    }
  }, []);

  const cancelChecks = useCallback(() => {
    runIdRef.current++;
    abortRef.current?.abort();
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => {
      void runChecks(false);
    }, 50);
    return () => {
      clearTimeout(timer);
      cancelChecks();
    };
  }, [runChecks, cancelChecks]);

  return (
    <section
      data-testid="pre-transfer-check"
      className="droplink-card animate-fade-up rounded-2xl p-4 sm:px-5"
    >
      <div className="mb-3 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-semibold text-slate-800 dark:text-slate-100">
          <ShieldCheck className="h-4 w-4 text-emerald-600 dark:text-[#4ade80]" />
          <span>Connection check</span>
        </div>

        <button
          type="button"
          onClick={() => void runChecks(true)}
          disabled={running}
          className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium text-slate-500 transition hover:bg-emerald-500/10 hover:text-emerald-700 disabled:opacity-50 dark:text-[#8ba396] dark:hover:text-[#4ade80]"
        >
          <RefreshCw className={`h-3 w-3 ${running ? "animate-spin" : ""}`} />
          Recheck
        </button>
      </div>

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <CheckItem label="Browser compatibility" state={state.browser} />
        <CheckItem label="Network connection" state={state.network} />
        <CheckItem label="Direct connection" state={state.direct} />
        <CheckItem label="Relay fallback" state={state.relay} />
      </div>

      {advisory && (
        <div className="mt-3 flex items-start gap-2 rounded-xl bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{advisory}</span>
        </div>
      )}
    </section>
  );
}

function CheckItem({ label, state }: { label: string; state: CheckRowState }) {
  return (
    <div className="rounded-xl border border-slate-200/80 bg-white/60 px-3 py-2 dark:border-white/[0.06] dark:bg-white/[0.025]">
      <div className="truncate text-[11px] font-medium text-slate-500 dark:text-[#8ba396]">
        {label}
      </div>
      <div className="mt-1 flex items-center gap-1.5 text-xs font-semibold text-slate-900 dark:text-white">
        {state.tone === "checking" ? (
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-emerald-600 dark:text-[#4ade80]" />
        ) : state.tone === "ok" ? (
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-[#4ade80]" />
        ) : state.tone === "error" ? (
          <WifiOff className="h-3.5 w-3.5 shrink-0 text-rose-500 dark:text-rose-400" />
        ) : (
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-500 dark:text-amber-400" />
        )}
        <span className="truncate">{state.value}</span>
      </div>
    </div>
  );
}
