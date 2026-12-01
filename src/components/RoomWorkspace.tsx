"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  Check,
  Copy,
  Link2,
  Lock,
  Power,
  RefreshCw,
  WifiOff,
} from "lucide-react";
import { SignallingClient } from "@/lib/signalling/client";
import type { PeerRole, ServerSignallingMessage } from "@/lib/protocol/signalling-types";
import { loadUserPreferences } from "@/lib/storage/preferences";
import {
  DEFAULT_TUNING_CONFIG,
  type ConnectivityDiagnostics,
  type DropLinkStatus,
  type TransferItem,
  type TransferTuningConfig,
} from "@/lib/types/droplink";
import { consumePendingRoomFiles } from "@/lib/transfer/pending-files";
import { TransferManager } from "@/lib/transfer/transfer-manager";
import { DiagnosticLogger, type DiagnosticLogEntry } from "@/lib/utils/logger";
import { WebRTCConnectionManager } from "@/lib/webrtc/connection-manager";
import {
  runStunPreflightCheck,
  type StunPreflightResult,
} from "@/lib/webrtc/ice-config";
import {
  ConnectionTypeBadge,
  StatusPill,
} from "./ConnectivityBadge";
import { DiagnosticsPanel } from "./DiagnosticsPanel";
import { FileDropzone } from "./FileDropzone";
import { P2PLinkVisualizer } from "./P2PLinkVisualizer";
import { TransferCard } from "./TransferCard";
import { TurnWarningBanner } from "./TurnWarningBanner";

interface StoredRoomSession {
  roomId: string;
  joinToken: string;
  reconnectToken?: string;
  role?: PeerRole;
  peerName?: string;
  password?: string;
}

export function RoomWorkspace({ roomId }: { roomId: string }) {
  const router = useRouter();

  const [joinToken, setJoinToken] = useState<string>("");
  const [role, setRole] = useState<PeerRole>("guest");
  const [peerName, setPeerName] = useState<string>("My Computer");
  const [remotePeerName, setRemotePeerName] = useState<string | null>(null);
  const [remotePeerOnline, setRemotePeerOnline] = useState(false);

  const [requiresPasswordPrompt, setRequiresPasswordPrompt] = useState(false);
  const [passwordInput, setPasswordInput] = useState("");
  const [roomError, setRoomError] = useState<string | null>(null);
  const [roomClosedReason, setRoomClosedReason] = useState<string | null>(null);
  const [joined, setJoined] = useState(false);

  const [status, setStatus] = useState<DropLinkStatus>("Connecting");
  const [transfers, setTransfers] = useState<TransferItem[]>([]);
  const [tuning, setTuning] = useState<TransferTuningConfig>(
    DEFAULT_TUNING_CONFIG
  );
  const [logs, setLogs] = useState<DiagnosticLogEntry[]>([]);
  const [preflight, setPreflight] = useState<StunPreflightResult | null>(null);
  const [copiedLink, setCopiedLink] = useState(false);

  const [diagnostics, setDiagnostics] = useState<ConnectivityDiagnostics>({
    iceConnectionState: "new",
    iceGatheringState: "new",
    peerConnectionState: "new",
    signallingStatus: "connecting",
    controlChannelState: "closed",
    dataChannelState: "closed",
    dataChannelBufferedAmount: 0,
    sctpMaxMessageSize: null,
    connectionType: "Unknown",
    selectedCandidatePair: null,
    natTypeHint: "unknown",
    rttMs: null,
    dcPingRttMs: null,
    currentSpeedBps: 0,
    averageSpeedBps: 0,
    peakSpeedBps: 0,
    etaSeconds: null,
    reconnectAttempts: 0,
    iceRestartCount: 0,
    turnActive: false,
    turnAvailable: false,
    turnBytesTransferred: 0,
    corruptedChunksDetected: 0,
    retransmittedChunks: 0,
    lastError: null,
    pathExplanation: "Initializing DropLink session...",
  });

  const loggerRef = useRef<DiagnosticLogger | null>(null);
  const signallingRef = useRef<SignallingClient | null>(null);
  const rtcRef = useRef<WebRTCConnectionManager | null>(null);
  const transferRef = useRef<TransferManager | null>(null);

  const shareUrl = useMemo(() => {
    if (typeof window === "undefined" || !joinToken) return "";
    return `${window.location.origin}/room/${roomId}#t=${joinToken}`;
  }, [roomId, joinToken]);

  const sendingActive = transfers.some(
    (t) => t.direction === "send" && t.state === "transferring"
  );
  const receivingActive = transfers.some(
    (t) => t.direction === "receive" && t.state === "transferring"
  );

  const handleJoinAttempt = useCallback(
    async (params: {
      token: string;
      reconnectToken?: string;
      password?: string;
      name?: string;
    }) => {
      const signalling = signallingRef.current;
      const logger = loggerRef.current;
      if (!signalling || !logger) return;

      const prefs = loadUserPreferences();
      const effectiveName = params.name || prefs.displayName || peerName;

      setRoomError(null);
      try {
        if (!params.reconnectToken && !params.password) {
          const info = await signalling.getRoomInfo(roomId, params.token);
          if (info.hostName) {
            setRemotePeerName(info.hostName);
          }
          if (info.requiresPassword) {
            setRequiresPasswordPrompt(true);
            setStatus("Connecting");
            return;
          }
        }

        const res = await signalling.joinRoom({
          roomId,
          joinToken: params.token,
          reconnectToken: params.reconnectToken,
          password: params.password,
          peerName: effectiveName,
        });

        setRequiresPasswordPrompt(false);
        setJoined(true);
        setRole(res.role);
        setPeerName(effectiveName);
        setRemotePeerOnline(Boolean(res.peer?.connected));
        setRemotePeerName(res.peer?.name ?? null);

        try {
          sessionStorage.setItem(
            `droplink-session:${roomId}`,
            JSON.stringify({
              roomId,
              joinToken: params.token,
              reconnectToken: res.reconnectToken,
              role: res.role,
              peerName: effectiveName,
              password: params.password,
            } satisfies StoredRoomSession)
          );
        } catch {
          // ignore
        }

        rtcRef.current?.destroy();
        const rtc = new WebRTCConnectionManager({
          roomId,
          joinToken: params.token,
          role: res.role,
          signalling,
          logger,
          allowTurnFallback: prefs.tuning.allowTurnFallback,
          lowWaterThresholdBytes: prefs.tuning.lowWaterThresholdBytes,
          callbacks: {
            onStatusChange: (next) => setStatus(next),
            onDiagnosticsUpdate: (diag) => setDiagnostics({ ...diag }),
            onDataChannelsOpen: (ctrl, data, maxMsg) => {
              transferRef.current?.onDataChannelsOpen(ctrl, data, maxMsg);
            },
            onDataChannelsClosed: () => {
              transferRef.current?.onDataChannelsClosed();
            },
            onControlMessage: (raw) => {
              void transferRef.current?.handleControlMessage(raw);
            },
            onBinaryData: (buf) => {
              transferRef.current?.handleBinaryData(buf);
            },
            onDataBufferedAmountLow: () => {
              transferRef.current?.onBufferedAmountLow();
            },
          },
        });
        rtcRef.current = rtc;
        rtc.onPeerPresent(Boolean(res.peer?.connected), res.reconnected);

        const staged = consumePendingRoomFiles(roomId);
        if (staged && staged.files.length > 0 && transferRef.current) {
          await transferRef.current.queueSendFiles(staged.files);
        }
      } catch (err) {
        const errWithCode = err as Error & { code?: string };
        if (
          errWithCode.code === "PASSWORD_REQUIRED" ||
          errWithCode.code === "INVALID_PASSWORD"
        ) {
          setRequiresPasswordPrompt(true);
        }
        setRoomError(err instanceof Error ? err.message : "Failed to join room.");
        setStatus("Failed");
      }
    },
    [peerName, roomId]
  );

  useEffect(() => {
    let effectCancelled = false;
    const prefs = loadUserPreferences();
    queueMicrotask(() => {
      if (!effectCancelled) {
        setTuning(prefs.tuning);
        setPeerName(prefs.displayName);
      }
    });

    const logger = new DiagnosticLogger(200);
    loggerRef.current = logger;
    const unsubLogs = logger.subscribe((entries) => setLogs(entries));

    const signalling = new SignallingClient(logger);
    signallingRef.current = signalling;

    const transferMgr = new TransferManager(
      logger,
      {
        onTransfersUpdated: (items) => setTransfers(items),
        onPingRtt: (rttMs) => {
          rtcRef.current?.updateTransferTelemetry({ dcPingRttMs: rttMs });
        },
        onDiagnosticsDelta: (delta) => {
          rtcRef.current?.updateTransferTelemetry(delta);
        },
        onStatusHint: (hint) => {
          setStatus((prev) => {
            if (hint === "Transferring" && prev === "TURN relay active") {
              return "TURN relay active";
            }
            return hint;
          });
        },
      },
      prefs.tuning
    );
    transferRef.current = transferMgr;
    void transferMgr.loadPersistedTransfers();

    const unsubStatus = signalling.onStatusChange((sigStatus) => {
      rtcRef.current?.setSignallingStatus(sigStatus);
    });

    const unsubMessages = signalling.onMessage((msg: ServerSignallingMessage) => {
      if (effectCancelled) return;
      if (msg.type === "peer-joined" || msg.type === "peer-reconnected") {
        setRemotePeerOnline(true);
        setRemotePeerName(msg.peer.name);
        rtcRef.current?.onPeerPresent(
          true,
          msg.type === "peer-reconnected"
        );
      } else if (msg.type === "peer-disconnected" || msg.type === "peer-left") {
        setRemotePeerOnline(false);
        rtcRef.current?.onPeerPresent(false);
      } else if (msg.type === "peer-updated") {
        setRemotePeerName(msg.name);
      } else if (msg.type === "room-closed") {
        setRoomClosedReason(
          msg.reason === "closed-by-peer"
            ? "Session ended by peer."
            : msg.reason === "sender-offline-timeout"
              ? "Sender offline timeout."
              : "Session expired or closed."
        );
        setStatus("Failed");
        try {
          sessionStorage.removeItem(`droplink-session:${roomId}`);
        } catch {
          // ignore
        }
      }
    });

    void runStunPreflightCheck().then((res) => {
      if (effectCancelled) return;
      setPreflight(res);
      logger.log("info", "nat", "Automatic STUN preflight completed", {
        stunReachable: res.stunReachable,
        natTypeHint: res.natTypeHint,
        hasIpv6: res.hasIpv6,
      });
    });

    const hashParams = new URLSearchParams(
      window.location.hash.startsWith("#")
        ? window.location.hash.slice(1)
        : window.location.hash
    );
    const searchParams = new URLSearchParams(window.location.search);
    let stored: StoredRoomSession | null = null;
    try {
      const raw = sessionStorage.getItem(`droplink-session:${roomId}`);
      if (raw) stored = JSON.parse(raw) as StoredRoomSession;
    } catch {
      stored = null;
    }

    const token =
      hashParams.get("t") || searchParams.get("t") || stored?.joinToken || "";
    const storedName = stored?.peerName || prefs.displayName;

    queueMicrotask(() => {
      if (effectCancelled) return;
      setJoinToken(token);
      if (storedName) {
        setPeerName(storedName);
      }

      if (!token) {
        setRoomError("Missing access token in link.");
        setStatus("Failed");
      } else {
        void handleJoinAttempt({
          token,
          reconnectToken: stored?.reconnectToken,
          password: stored?.password,
          name: storedName,
        });
      }
    });

    const handlePageHide = () => {
      void transferMgr.commitAllOnUnload();
    };
    window.addEventListener("pagehide", handlePageHide);

    return () => {
      effectCancelled = true;
      window.removeEventListener("pagehide", handlePageHide);
      unsubLogs();
      unsubStatus();
      unsubMessages();
      transferMgr.destroy();
      rtcRef.current?.destroy();
      rtcRef.current = null;
      signalling.destroy();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomId]);

  const handleCopyShareLink = async () => {
    if (!shareUrl) return;
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 2000);
    } catch {
      // ignore
    }
  };

  const handleEndSession = () => {
    signallingRef.current?.closeRoom(roomId);
    try {
      sessionStorage.removeItem(`droplink-session:${roomId}`);
    } catch {
      // ignore
    }
    router.push("/");
  };

  const handleFilesSelected = async (files: File[]) => {
    if (!transferRef.current || files.length === 0) return;
    await transferRef.current.queueSendFiles(files);
  };

  const handleUpdateTuning = (partial: Partial<TransferTuningConfig>) => {
    const next = { ...tuning, ...partial };
    setTuning(next);
    transferRef.current?.updateTuning(partial);
    if (partial.allowTurnFallback !== undefined) {
      rtcRef.current?.setAllowTurnFallback(partial.allowTurnFallback);
    }
    if (partial.lowWaterThresholdBytes !== undefined) {
      rtcRef.current?.setLowWaterThreshold(partial.lowWaterThresholdBytes);
    }
  };

  return (
    <div className="mx-auto w-full max-w-4xl flex-1 space-y-4 py-2 sm:py-4">
      <section className="droplink-card animate-fade-up space-y-4 rounded-2xl p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <StatusPill status={status} />
            <ConnectionTypeBadge connectionType={diagnostics.connectionType} />
          </div>

          <div className="flex items-center gap-2">
            {joined && (
              <button
                type="button"
                onClick={() =>
                  rtcRef.current?.triggerIceRestart("User triggered reconnect")
                }
                className="btn-ghost-pill inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200"
              >
                <RefreshCw className="h-3 w-3" />
                Reconnect
              </button>
            )}
            <button
              type="button"
              onClick={handleEndSession}
              className="inline-flex items-center gap-1.5 rounded-full border border-rose-500/35 bg-rose-500/10 px-3.5 py-1.5 text-xs font-semibold text-rose-600 transition hover:bg-rose-500/20 dark:text-rose-400"
            >
              <Power className="h-3 w-3" />
              End Session
            </button>
          </div>
        </div>

        <P2PLinkVisualizer
          localLabel={`${peerName} (${role})`}
          remoteLabel={remotePeerName || "Recipient"}
          remoteOnline={remotePeerOnline}
          status={status}
          connectionType={diagnostics.connectionType}
          sendingActive={sendingActive}
          receivingActive={receivingActive}
          rttMs={diagnostics.dcPingRttMs ?? diagnostics.rttMs}
        />

        {shareUrl && !roomClosedReason && (
          <div className="droplink-input flex items-center gap-2 rounded-xl p-1.5 pl-3">
            <Link2 className="h-3.5 w-3.5 shrink-0 text-slate-500 dark:text-[#7a9184]" />
            <input
              type="text"
              readOnly
              aria-label="Shareable room link"
              data-testid="share-link-input"
              value={shareUrl}
              className="min-w-0 flex-1 bg-transparent font-mono text-xs text-slate-700 outline-none dark:text-[#9eb4a8]"
            />
            <button
              type="button"
              onClick={() => void handleCopyShareLink()}
              data-testid="copy-share-link-btn"
              className="btn-emerald inline-flex shrink-0 items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-semibold"
            >
              {copiedLink ? (
                <>
                  <Check className="h-3.5 w-3.5" />
                  Copied
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" />
                  Copy Link
                </>
              )}
            </button>
          </div>
        )}
      </section>

      {requiresPasswordPrompt && !joined && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void handleJoinAttempt({
              token: joinToken,
              password: passwordInput,
              name: peerName,
            });
          }}
          className="droplink-card animate-fade-up rounded-2xl p-5"
        >
          <div className="mb-3 flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-300">
            <Lock className="h-3.5 w-3.5 text-emerald-600 dark:text-[#4ade80]" />
            Password Required
          </div>
          <div className="flex flex-wrap gap-2">
            <input
              type="password"
              value={passwordInput}
              onChange={(e) => setPasswordInput(e.target.value)}
              placeholder="Session password"
              className="droplink-input min-w-[200px] flex-1 rounded-xl px-3.5 py-2 text-sm text-slate-900 outline-none dark:text-white"
            />
            <button
              type="submit"
              className="btn-emerald rounded-xl px-5 py-2 text-sm font-semibold"
            >
              Join Transfer
            </button>
          </div>
          {roomError && (
            <p className="mt-2 text-xs font-medium text-rose-500">
              {roomError}
            </p>
          )}
        </form>
      )}

      {(roomClosedReason || (roomError && !requiresPasswordPrompt)) && (
        <div className="animate-fade-up flex items-center gap-3 rounded-2xl border border-rose-500/30 bg-rose-500/10 px-4 py-3.5 text-xs text-rose-600 dark:text-rose-300">
          <WifiOff className="h-4 w-4 shrink-0" />
          <span>
            <strong>Session Unavailable:</strong> {roomClosedReason || roomError}
          </span>
        </div>
      )}

      <TurnWarningBanner
        turnActive={diagnostics.turnActive}
        turnBytesTransferred={diagnostics.turnBytesTransferred}
        pathExplanation={diagnostics.pathExplanation}
      />

      {joined && !roomClosedReason && (
        <FileDropzone
          compact
          onFilesSelected={(files) => void handleFilesSelected(files)}
          label="Drop files to send"
          sublabel="Bidirectional encrypted stream"
        />
      )}

      {transfers.length > 0 && (
        <section className="space-y-2.5">
          {transfers.map((item) => (
            <TransferCard
              key={item.transferId}
              item={item}
              onAccept={(id) => void transferRef.current?.acceptIncomingTransfer(id)}
              onReject={(id) => transferRef.current?.rejectIncomingTransfer(id)}
              onPause={(id) => transferRef.current?.pauseTransfer(id)}
              onResume={(id) => void transferRef.current?.resumeTransfer(id)}
              onCancel={(id) => void transferRef.current?.cancelTransfer(id)}
              onReselectFile={(id, file) =>
                transferRef.current!.reselectFileForResume(id, file)
              }
              onExportOpfs={(id) =>
                void transferRef.current?.exportCompletedOpfsFile(id)
              }
            />
          ))}
        </section>
      )}

      <DiagnosticsPanel
        diagnostics={diagnostics}
        tuning={tuning}
        logs={logs}
        preflight={preflight}
        onUpdateTuning={handleUpdateTuning}
        onTriggerIceRestart={() =>
          rtcRef.current?.triggerIceRestart("Diagnostics ICE restart")
        }
        onRunPreflight={() => {
          void runStunPreflightCheck().then((res) => setPreflight(res));
        }}
      />
    </div>
  );
}
