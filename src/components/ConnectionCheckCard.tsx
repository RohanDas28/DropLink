"use client";

import { useCallback, useEffect, useState } from "react";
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
  advisory: string | null;
}

const INITIAL_STATE: ConnectionCheckState = {
  browser: { value: "Checking...", tone: "checking" },
  network: { value: "Checking...", tone: "checking" },
  direct: { value: "Checking...", tone: "checking" },
  relay: { value: "Checking...", tone: "checking" },
  advisory: null,
};

export function ConnectionCheckCard({
  hasLargeFiles = false,
}: {
  hasLargeFiles?: boolean;
}) {
  const [state, setState] = useState<ConnectionCheckState>(INITIAL_STATE);
  const [running, setRunning] = useState(false);

  const runChecks = useCallback(async (forceWakeCheck = false) => {
    setRunning(true);
    setState(INITIAL_STATE);

    const prefs = loadUserPreferences();
    const online = typeof navigator !== "undefined" ? navigator.onLine : true;

    // 1. Browser compatibility
    const capsPromise = detectBrowserCapabilities().then((caps) => {
      if (!caps.webRtcSupported || !caps.dataChannelSupported) {
        return {
          value: "Unsupported",
          tone: "error" as CheckTone,
          limitedStorage: false,
        };
      }
      if (!caps.opfsSupported && !caps.fileSystemAccessSupported) {
        return {
          value: "Limited",
          tone: "warn" as CheckTone,
          limitedStorage: true,
        };
      }
      return {
        value: "Supported",
        tone: "ok" as CheckTone,
        limitedStorage: false,
      };
    });

    // 2. Direct connection check
    const directPromise = online
      ? runStunPreflightCheck(3000).then((res) => {
          if (res.stunReachable && res.natTypeHint !== "symmetric-suspected") {
            return { value: "Available", tone: "ok" as CheckTone, res };
          }
          if (res.stunReachable && res.natTypeHint === "symmetric-suspected") {
            return { value: "May need relay", tone: "warn" as CheckTone, res };
          }
          if (res.hostCount > 0) {
            return {
              value: "Same network only",
              tone: "warn" as CheckTone,
              res,
            };
          }
          return { value: "Restricted", tone: "warn" as CheckTone, res };
        })
      : Promise.resolve({
          value: "Offline",
          tone: "error" as CheckTone,
          res: null,
        });

    // 3. Network + Server wake check (proactively wakes sleeping Render instance)
    const networkPromise = online
      ? wakeSignallingServer({
          forceCheck: forceWakeCheck,
          onProgress: (p) => {
            if (p.phase === "waking") {
              setState((prev) => ({
                ...prev,
                network: {
                  value: `Waking server (${Math.floor(p.elapsedMs / 1000)}s)...`,
                  tone: "checking",
                },
              }));
            }
          },
        }).then(async (sig) => {
          const webTurn = sig.turnConfigured
            ? true
            : await checkWebAppTurnConfigured();
          return { sig, turnConfigured: sig.turnConfigured || webTurn };
        })
      : Promise.resolve({ sig: null, turnConfigured: false });

    const [browserRes, directRes, networkRes] = await Promise.all([
      capsPromise,
      directPromise,
      networkPromise,
    ]);

    const networkRow: CheckRowState = !online
      ? { value: "Offline", tone: "error" }
      : networkRes.sig?.ok
        ? { value: "Available", tone: "ok" }
        : { value: "Server unavailable", tone: "warn" };

    const relayRow: CheckRowState = !prefs.tuning.allowTurnFallback
      ? { value: "Disabled", tone: "warn" }
      : networkRes.turnConfigured
        ? { value: "Configured", tone: "ok" }
        : { value: "Not configured", tone: "warn" };

    let advisory: string | null = null;
    if (!online) {
      advisory = "You appear to be offline. Connect to a network to start a transfer.";
    } else if (browserRes.tone === "error") {
      advisory = "This browser does not support direct device-to-device transfers.";
    } else if (browserRes.limitedStorage && hasLargeFiles) {
      advisory =
        "Private/restricted browsing limits large downloads. Use a standard HTTPS window for large files.";
    } else if (
      directRes.tone === "warn" &&
      relayRow.value !== "Configured" &&
      hasLargeFiles
    ) {
      advisory =
        "Your network may block direct connections between different networks, and no relay fallback is configured.";
    }

    setState({
      browser: { value: browserRes.value, tone: browserRes.tone },
      network: networkRow,
      direct: { value: directRes.value, tone: directRes.tone },
      relay: relayRow,
      advisory,
    });
    setRunning(false);
  }, [hasLargeFiles]);

  useEffect(() => {
    const timer = setTimeout(() => {
      void runChecks(false);
    }, 50);
    return () => clearTimeout(timer);
  }, [runChecks]);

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

      {state.advisory && (
        <div className="mt-3 flex items-start gap-2 rounded-xl bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{state.advisory}</span>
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
