"use client";

import { useState } from "react";
import {
  Activity,
  ChevronDown,
  ChevronUp,
  Copy,
  RefreshCw,
  Sliders,
  Terminal,
} from "lucide-react";
import type {
  ConnectivityDiagnostics,
  TransferTuningConfig,
  TuningMode,
} from "@/lib/types/droplink";
import { CHUNK_SIZE_OPTIONS } from "@/lib/types/droplink";
import { formatBytes, formatEta, formatSpeedMBps } from "@/lib/utils/format";
import type { DiagnosticLogEntry } from "@/lib/utils/logger";
import type { StunPreflightResult } from "@/lib/webrtc/ice-config";
import { ThemedSelect, ThemedSwitch } from "./ThemedControls";

const CHUNK_OPTIONS = CHUNK_SIZE_OPTIONS.map((sz) => ({
  value: sz,
  label: formatBytes(sz),
  hint: sz === 256 * 1024 ? "Default" : undefined,
}));

const MODE_OPTIONS: Array<{ value: TuningMode; label: string; hint?: string }> = [
  { value: "adaptive", label: "Adaptive", hint: "Auto" },
  { value: "max-throughput", label: "Max Throughput", hint: "300+ Mbps" },
  { value: "low-memory", label: "Low Memory" },
];

export function DiagnosticsPanel({
  diagnostics,
  tuning,
  logs,
  preflight,
  onUpdateTuning,
  onTriggerIceRestart,
  onRunPreflight,
}: {
  diagnostics: ConnectivityDiagnostics;
  tuning: TransferTuningConfig;
  logs: DiagnosticLogEntry[];
  preflight: StunPreflightResult | null;
  onUpdateTuning: (partial: Partial<TransferTuningConfig>) => void;
  onTriggerIceRestart: () => void;
  onRunPreflight: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);

  const handleCopyJson = async () => {
    try {
      await navigator.clipboard.writeText(
        JSON.stringify({ diagnostics, preflight, tuning, logs }, null, 2)
      );
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <section className="droplink-card overflow-visible rounded-2xl">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        data-testid="diagnostics-toggle"
        className="flex w-full items-center justify-between rounded-2xl px-4 py-3.5 text-left transition hover:bg-emerald-500/[0.04] sm:px-5"
      >
        <div className="flex items-center gap-2.5">
          <Activity className="h-4 w-4 text-emerald-600 dark:text-[#4ade80]" />
          <span className="text-sm font-semibold text-slate-900 dark:text-white">
            Diagnostics
          </span>
        </div>
        {expanded ? (
          <ChevronUp className="h-4 w-4 text-slate-500 dark:text-slate-400" />
        ) : (
          <ChevronDown className="h-4 w-4 text-slate-500 dark:text-slate-400" />
        )}
      </button>

      {expanded && (
        <div className="animate-fade-up space-y-5 border-t border-slate-200/70 px-4 py-4 dark:border-white/[0.06] sm:px-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-slate-600 dark:text-[#8ba396]">
              {diagnostics.pathExplanation}
            </p>
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={onRunPreflight}
                className="btn-ghost-pill inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium text-slate-700 dark:text-slate-200"
              >
                <Activity className="h-3 w-3 text-emerald-600 dark:text-[#4ade80]" />
                Test STUN
              </button>
              <button
                type="button"
                onClick={onTriggerIceRestart}
                className="btn-ghost-pill inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium text-slate-700 dark:text-slate-200"
              >
                <RefreshCw className="h-3 w-3 text-emerald-600 dark:text-[#4ade80]" />
                ICE Restart
              </button>
              <button
                type="button"
                onClick={handleCopyJson}
                className="btn-ghost-pill inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium text-slate-700 dark:text-slate-200"
              >
                <Copy className="h-3 w-3" />
                {copied ? "Copied" : "JSON"}
              </button>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-4">
            <MetricBox label="Connection" value={diagnostics.connectionType} />
            <MetricBox label="ICE State" value={diagnostics.iceConnectionState} />
            <MetricBox label="ICE Gathering" value={diagnostics.iceGatheringState} />
            <MetricBox label="Signalling" value={diagnostics.signallingStatus} />
            <MetricBox
              label="Channels (Data/Ctrl)"
              value={`${diagnostics.dataChannelState} / ${diagnostics.controlChannelState}`}
            />
            <MetricBox
              label="NAT Type"
              value={
                diagnostics.natTypeHint === "symmetric-suspected"
                  ? "Symmetric Suspected"
                  : diagnostics.natTypeHint === "cone-or-direct"
                    ? "Cone / Direct"
                    : "Probing"
              }
            />
            <MetricBox
              label="Latency"
              value={
                diagnostics.dcPingRttMs !== null
                  ? `${diagnostics.dcPingRttMs} ms (DC)`
                  : diagnostics.rttMs !== null
                    ? `${diagnostics.rttMs} ms (ICE)`
                    : "-"
              }
            />
            <MetricBox
              label="Cur / Avg / Peak"
              value={`${formatSpeedMBps(diagnostics.currentSpeedBps)} / ${formatSpeedMBps(diagnostics.averageSpeedBps)} / ${formatSpeedMBps(diagnostics.peakSpeedBps)}`}
            />
            <MetricBox
              label="ETA"
              value={
                diagnostics.etaSeconds !== null
                  ? formatEta(diagnostics.etaSeconds)
                  : "-"
              }
            />
            <MetricBox
              label="Buffer / Max Msg"
              value={`${formatBytes(diagnostics.dataChannelBufferedAmount)} / ${diagnostics.sctpMaxMessageSize ? formatBytes(diagnostics.sctpMaxMessageSize) : "-"}`}
            />
            <MetricBox
              label="Reconnect / Restart"
              value={`${diagnostics.reconnectAttempts} / ${diagnostics.iceRestartCount}`}
            />
            <MetricBox
              label="TURN"
              value={
                diagnostics.turnActive
                  ? `Active (${formatBytes(diagnostics.turnBytesTransferred)})`
                  : diagnostics.turnAvailable
                    ? "Standby (Direct Active)"
                    : "Not Configured"
              }
            />
            <MetricBox
              label="Corrupt / Retried"
              value={`${diagnostics.corruptedChunksDetected} / ${diagnostics.retransmittedChunks}`}
            />
          </div>

          {diagnostics.selectedCandidatePair && (
            <div className="rounded-xl border border-slate-200/80 bg-slate-100/80 p-3 text-xs dark:border-white/[0.06] dark:bg-black/25">
              <p className="mb-1 font-semibold text-slate-800 dark:text-slate-200">
                Selected ICE Candidate Pair
              </p>
              <div className="grid gap-1.5 font-mono text-[11px] text-slate-600 dark:text-[#8ba396] sm:grid-cols-2">
                <div className="truncate">
                  L: {diagnostics.selectedCandidatePair.localType} (
                  {diagnostics.selectedCandidatePair.localProtocol}){" "}
                  {diagnostics.selectedCandidatePair.localAddress}:
                  {diagnostics.selectedCandidatePair.localPort ?? "?"}
                </div>
                <div className="truncate">
                  R: {diagnostics.selectedCandidatePair.remoteType} (
                  {diagnostics.selectedCandidatePair.remoteProtocol}){" "}
                  {diagnostics.selectedCandidatePair.remoteAddress}:
                  {diagnostics.selectedCandidatePair.remotePort ?? "?"}
                </div>
              </div>
            </div>
          )}

          {preflight && (
            <div className="text-xs tabular-nums text-slate-600 dark:text-[#8ba396]">
              Preflight ({preflight.durationMs} ms):{" "}
              {preflight.stunReachable ? "STUN OK" : "STUN blocked"} ·{" "}
              {preflight.srflxCount} srflx / {preflight.hostCount} host ·{" "}
              {preflight.hasIpv6 ? "IPv6" : "IPv4"}
            </div>
          )}

          {diagnostics.lastError && (
            <div className="rounded-xl bg-rose-500/10 p-3 text-xs text-rose-600 dark:text-rose-300">
              {diagnostics.lastError}
            </div>
          )}

          {/* Custom Themed Tuning Controls */}
          <div className="rounded-xl border border-slate-200/80 bg-slate-50/70 p-3.5 dark:border-white/[0.06] dark:bg-white/[0.02]">
            <div className="mb-3 flex items-center gap-1.5 text-xs font-semibold text-slate-800 dark:text-slate-200">
              <Sliders className="h-3.5 w-3.5 text-emerald-600 dark:text-[#4ade80]" />
              Tuning
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <ThemedSelect
                label="Chunk Size"
                value={tuning.chunkSize}
                options={CHUNK_OPTIONS}
                testId="chunk-size-select"
                onChange={(chunkSize) => onUpdateTuning({ chunkSize })}
              />

              <ThemedSelect
                label="Flow Mode"
                value={tuning.mode}
                options={MODE_OPTIONS}
                testId="flow-mode-select"
                onChange={(mode) => {
                  if (mode === "max-throughput") {
                    onUpdateTuning({
                      mode,
                      highWaterMarkBytes: 8 * 1024 * 1024,
                      maxInFlightBytes: 24 * 1024 * 1024,
                    });
                  } else if (mode === "low-memory") {
                    onUpdateTuning({
                      mode,
                      highWaterMarkBytes: 1024 * 1024,
                      maxInFlightBytes: 4 * 1024 * 1024,
                    });
                  } else {
                    onUpdateTuning({
                      mode,
                      highWaterMarkBytes: 4 * 1024 * 1024,
                      maxInFlightBytes: 16 * 1024 * 1024,
                    });
                  }
                }}
              />

              <ThemedSwitch
                checked={tuning.perChunkSha256}
                label="Per-chunk SHA-256"
                onChange={(perChunkSha256) =>
                  onUpdateTuning({ perChunkSha256 })
                }
              />

              <ThemedSwitch
                checked={tuning.allowTurnFallback}
                label="TURN fallback"
                onChange={(allowTurnFallback) =>
                  onUpdateTuning({ allowTurnFallback })
                }
              />
            </div>
          </div>

          <div>
            <div className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-slate-600 dark:text-[#8ba396]">
              <Terminal className="h-3.5 w-3.5" />
              Events ({logs.length})
            </div>
            <div className="max-h-40 overflow-y-auto rounded-xl bg-slate-900 p-3 font-mono text-[11px] text-slate-200 dark:bg-[#040806]">
              {logs.length === 0 ? (
                <div className="text-slate-500">-</div>
              ) : (
                logs.slice(-40).map((entry) => (
                  <div key={entry.id} className="leading-relaxed">
                    <span className="text-slate-500">
                      {entry.ts.slice(11, 23)}
                    </span>{" "}
                    <span
                      className={
                        entry.level === "error"
                          ? "text-rose-400"
                          : entry.level === "warn"
                            ? "text-amber-400"
                            : "text-[#4ade80]"
                      }
                    >
                      [{entry.category}]
                    </span>{" "}
                    <span>{entry.message}</span>
                    {entry.details && (
                      <span className="text-slate-400">
                        {" "}
                        {JSON.stringify(entry.details)}
                      </span>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

function MetricBox({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl border border-slate-200/80 bg-slate-100/80 px-3 py-2 dark:border-white/[0.06] dark:bg-black/25">
      <div className="text-[10px] font-medium uppercase tracking-wider text-slate-500 dark:text-[#7c9487]">
        {label}
      </div>
      <div className="mt-0.5 truncate text-xs font-semibold tabular-nums text-slate-900 dark:text-white">
        {value}
      </div>
    </div>
  );
}
