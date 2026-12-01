"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  Check,
  Copy,
  Download,
  Link2,
  Lock,
  LogOut,
  Minus,
  Plus,
  Power,
  RefreshCw,
  Send,
  Trash2,
  Users,
  WifiOff,
} from "lucide-react";
import { SignallingClient } from "@/lib/signalling/client";
import type {
  PeerRole,
  ServerSignallingMessage,
} from "@/lib/protocol/signalling-types";
import { loadUserPreferences } from "@/lib/storage/preferences";
import {
  DEFAULT_TUNING_CONFIG,
  type ConnectivityDiagnostics,
  type DropLinkStatus,
  type TransferItem,
  type TransferTuningConfig,
} from "@/lib/types/droplink";
import { consumePendingRoomFiles } from "@/lib/transfer/pending-files";
import {
  TransferManager,
  type SharedFileSummary,
} from "@/lib/transfer/transfer-manager";
import { copyTextToClipboard, formatBytes } from "@/lib/utils/format";
import { DiagnosticLogger, type DiagnosticLogEntry } from "@/lib/utils/logger";
import {
  WebRTCConnectionManager,
  type PeerConnectionSnapshot,
} from "@/lib/webrtc/connection-manager";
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
import { PeerSigil } from "./PeerSigil";
import { TransferCard } from "./TransferCard";
import { TurnWarningBanner } from "./TurnWarningBanner";

interface StoredRoomSession {
  roomId: string;
  joinToken: string;
  reconnectToken?: string;
  role?: PeerRole;
  peerName?: string;
  password?: string;
  maxParticipants?: number;
}

export function RoomWorkspace({ roomId }: { roomId: string }) {
  const router = useRouter();

  const [joinToken, setJoinToken] = useState<string>("");
  const [role, setRole] = useState<PeerRole>("guest");
  const [peerName, setPeerName] = useState<string>("");
  const [peers, setPeers] = useState<PeerConnectionSnapshot[]>([]);
  const [maxParticipants, setMaxParticipants] = useState<number>(2);
  const [maxAllowedParticipants, setMaxAllowedParticipants] =
    useState<number>(10);
  const [updatingCapacity, setUpdatingCapacity] = useState(false);

  const [requiresPasswordPrompt, setRequiresPasswordPrompt] = useState(false);
  const [passwordInput, setPasswordInput] = useState("");
  const [roomError, setRoomError] = useState<string | null>(null);
  const [roomClosedReason, setRoomClosedReason] = useState<string | null>(null);
  const [joined, setJoined] = useState(false);

  const [status, setStatus] = useState<DropLinkStatus>("Connecting");
  const [transfers, setTransfers] = useState<TransferItem[]>([]);
  const [sharedFiles, setSharedFiles] = useState<SharedFileSummary[]>([]);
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
  const manualJoinInFlightRef = useRef(false);
  const mountedGenerationRef = useRef(0);

  const shareUrl = useMemo(() => {
    if (typeof window === "undefined" || !joinToken) return "";
    return `${window.location.origin}/room/${roomId}#t=${joinToken}`;
  }, [roomId, joinToken]);

  const incomingTransfers = useMemo(
    () => transfers.filter((t) => t.direction === "receive"),
    [transfers]
  );
  const outgoingTransfers = useMemo(
    () => transfers.filter((t) => t.direction === "send"),
    [transfers]
  );
  const unstagedSharedFiles = useMemo(() => {
    const withDeliveries = new Set(
      outgoingTransfers
        .map((t) => t.sharedFileId)
        .filter((id): id is string => Boolean(id))
    );
    return sharedFiles.filter((sf) => !withDeliveries.has(sf.sharedFileId));
  }, [sharedFiles, outgoingTransfers]);

  const sendingActive = outgoingTransfers.some(
    (t) => t.state === "transferring"
  );
  const receivingActive = incomingTransfers.some(
    (t) => t.state === "transferring"
  );

  const connectedPeerCount =
    1 + peers.filter((p) => p.online).length;
  const openChannelCount = peers.filter((p) => p.channelsOpen).length;

  const handleJoinAttempt = useCallback(
    async (params: {
      token: string;
      reconnectToken?: string;
      password?: string;
      name?: string;
      generation?: number;
    }) => {
      const signalling = signallingRef.current;
      const logger = loggerRef.current;
      const rtc = rtcRef.current;
      if (!signalling || !logger || !rtc) return;

      const gen = params.generation ?? mountedGenerationRef.current;
      const isStale = () => gen !== mountedGenerationRef.current;

      const prefs = loadUserPreferences();
      const effectiveName = params.name || prefs.displayName || peerName;

      setRoomError(null);
      manualJoinInFlightRef.current = true;
      try {
        if (!params.reconnectToken && !params.password) {
          const info = await signalling.getRoomInfo(roomId, params.token);
          if (isStale()) return;
          setMaxParticipants(info.maxParticipants);
          setMaxAllowedParticipants(info.maxAllowedParticipants);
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
        if (isStale()) return;

        setRequiresPasswordPrompt(false);
        setJoined(true);
        setRole(res.role);
        setPeerName(effectiveName);
        setMaxParticipants(res.maxParticipants);
        setMaxAllowedParticipants(res.maxAllowedParticipants);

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
              maxParticipants: res.maxParticipants,
            } satisfies StoredRoomSession)
          );
        } catch {
          // ignore
        }

        rtc.setLocalIdentity(res.peerId, res.role);
        const initialPeers =
          res.peers && res.peers.length > 0
            ? res.peers
            : res.peer
              ? [res.peer]
              : [];
        rtc.syncPeers(initialPeers, res.reconnected);

        const staged = consumePendingRoomFiles(roomId);
        if (staged && staged.files.length > 0 && transferRef.current) {
          await transferRef.current.queueSendFiles(staged.files);
        }
      } catch (err) {
        if (isStale()) return;
        const errWithCode = err as Error & { code?: string };
        if (
          errWithCode.code === "PASSWORD_REQUIRED" ||
          errWithCode.code === "INVALID_PASSWORD"
        ) {
          setRequiresPasswordPrompt(true);
        }
        setRoomError(err instanceof Error ? err.message : "Failed to join room.");
        setStatus("Failed");
      } finally {
        manualJoinInFlightRef.current = false;
      }
    },
    [peerName, roomId]
  );

  useEffect(() => {
    const generation = ++mountedGenerationRef.current;
    let effectCancelled = false;
    const prefs = loadUserPreferences();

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
      if (!effectCancelled) {
        setTuning(prefs.tuning);
        setPeerName(storedName || prefs.displayName);
        setJoinToken(token);
        if (stored?.maxParticipants) {
          setMaxParticipants(stored.maxParticipants);
        }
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
        onSharedFilesUpdated: (files) => setSharedFiles(files),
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

    const rtc = new WebRTCConnectionManager({
      roomId,
      joinToken: token,
      signalling,
      logger,
      allowTurnFallback: prefs.tuning.allowTurnFallback,
      lowWaterThresholdBytes: prefs.tuning.lowWaterThresholdBytes,
      callbacks: {
        onStatusChange: (next) => setStatus(next),
        onDiagnosticsUpdate: (diag) => setDiagnostics({ ...diag }),
        onPeersSnapshot: (snapshots) => setPeers(snapshots),
        onDataChannelsOpen: (peerId, remoteName, ctrl, data, maxMsg) => {
          transferRef.current?.onDataChannelsOpen(
            peerId,
            remoteName,
            ctrl,
            data,
            maxMsg
          );
        },
        onDataChannelsClosed: (peerId) => {
          transferRef.current?.onDataChannelsClosed(peerId);
        },
        onControlMessage: (peerId, raw) => {
          void transferRef.current?.handleControlMessage(peerId, raw);
        },
        onBinaryData: (peerId, buf) => {
          transferRef.current?.handleBinaryData(peerId, buf);
        },
        onDataBufferedAmountLow: () => {
          transferRef.current?.onBufferedAmountLow();
        },
      },
    });
    rtcRef.current = rtc;

    const unsubStatus = signalling.onStatusChange((sigStatus) => {
      rtc.setSignallingStatus(sigStatus);
    });

    const unsubMessages = signalling.onMessage((msg: ServerSignallingMessage) => {
      if (effectCancelled) return;
      if (msg.type === "room-joined") {
        // Handle automatic WebSocket reconnects (initial join is handled by handleJoinAttempt)
        if (!manualJoinInFlightRef.current) {
          setMaxParticipants(msg.maxParticipants);
          setMaxAllowedParticipants(msg.maxAllowedParticipants);
          rtc.setLocalIdentity(msg.peerId, msg.role);
          const list =
            msg.peers && msg.peers.length > 0
              ? msg.peers
              : msg.peer
                ? [msg.peer]
                : [];
          rtc.syncPeers(list, msg.reconnected);
        }
      } else if (msg.type === "room-updated") {
        setMaxParticipants(msg.maxParticipants);
        setMaxAllowedParticipants(msg.maxAllowedParticipants);
      } else if (msg.type === "peer-joined" || msg.type === "peer-reconnected") {
        rtc.onPeerJoined(msg.peer, msg.type === "peer-reconnected");
      } else if (msg.type === "peer-disconnected") {
        rtc.onPeerDisconnected(msg.peerId);
      } else if (msg.type === "peer-left") {
        rtc.onPeerLeft(msg.peerId);
        transferMgr.onPeerLeft(msg.peerId);
      } else if (msg.type === "peer-updated") {
        rtc.onPeerUpdated(msg.peerId, msg.name);
        if (msg.peerId) {
          transferMgr.onPeerNameUpdated(msg.peerId, msg.name);
        }
      } else if (msg.type === "room-closed") {
        setRoomClosedReason(
          msg.reason === "closed-by-peer"
            ? "Session ended by host."
            : msg.reason === "sender-offline-timeout"
              ? "Host offline timeout."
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

    const preflightTimer = setTimeout(() => {
      if (effectCancelled) return;
      void runStunPreflightCheck().then((res) => {
        if (effectCancelled) return;
        setPreflight(res);
        logger.log("info", "nat", "Automatic STUN preflight completed", {
          stunReachable: res.stunReachable,
          natTypeHint: res.natTypeHint,
          hasIpv6: res.hasIpv6,
        });
      });
    }, 1500);

    queueMicrotask(() => {
      if (effectCancelled) return;
      if (!token) {
        setRoomError("Missing access token in link.");
        setStatus("Failed");
      } else {
        void handleJoinAttempt({
          token,
          reconnectToken: stored?.reconnectToken,
          password: stored?.password,
          name: storedName,
          generation,
        });
      }
    });

    const handlePageHide = () => {
      void transferMgr.commitAllOnUnload();
    };
    window.addEventListener("pagehide", handlePageHide);

    return () => {
      effectCancelled = true;
      clearTimeout(preflightTimer);
      window.removeEventListener("pagehide", handlePageHide);
      unsubLogs();
      unsubStatus();
      unsubMessages();
      transferMgr.destroy();
      rtc.destroy();
      if (rtcRef.current === rtc) rtcRef.current = null;
      signalling.destroy();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomId]);

  const handleCopyShareLink = async () => {
    if (!shareUrl) return;
    const ok = await copyTextToClipboard(shareUrl);
    if (ok) {
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 2000);
    }
  };

  const handleChangeCapacity = async (nextMax: number) => {
    const signalling = signallingRef.current;
    if (!signalling || role !== "host" || updatingCapacity) return;
    const clamped = Math.min(
      maxAllowedParticipants,
      Math.max(2, connectedPeerCount, nextMax)
    );
    if (clamped === maxParticipants) return;
    setUpdatingCapacity(true);
    try {
      const updated = await signalling.setRoomCapacity(roomId, clamped);
      setMaxParticipants(updated.maxParticipants);
      setMaxAllowedParticipants(updated.maxAllowedParticipants);
    } catch (err) {
      setRoomError(
        err instanceof Error ? err.message : "Failed to update room limit."
      );
    } finally {
      setUpdatingCapacity(false);
    }
  };

  const handleEndOrLeaveSession = () => {
    if (role === "host") {
      signallingRef.current?.closeRoom(roomId);
    } else {
      signallingRef.current?.leaveRoom(roomId);
    }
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

  const soleRemotePeer = peers.length <= 1 ? peers[0] ?? null : null;

  return (
    <div className="mx-auto w-full max-w-4xl flex-1 space-y-4 py-2 sm:py-4">
      <section className="droplink-card animate-fade-up space-y-4 rounded-2xl p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <StatusPill status={status} />
            <ConnectionTypeBadge connectionType={diagnostics.connectionType} />
            <span
              data-testid="room-capacity-badge"
              className="inline-flex items-center gap-1.5 rounded-full border border-slate-300/70 bg-slate-100 px-2.5 py-1 text-xs font-semibold tabular-nums text-slate-700 dark:border-white/[0.1] dark:bg-white/[0.04] dark:text-slate-200"
            >
              <Users className="h-3 w-3 text-emerald-600 dark:text-[#4ade80]" />
              {connectedPeerCount} / {maxParticipants} people
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {joined && role === "host" && (
              <div className="inline-flex items-center gap-1 rounded-full border border-slate-200/80 bg-white/70 p-0.5 text-xs dark:border-white/[0.1] dark:bg-white/[0.04]">
                <button
                  type="button"
                  onClick={() => void handleChangeCapacity(maxParticipants - 1)}
                  disabled={
                    updatingCapacity ||
                    maxParticipants <= Math.max(2, connectedPeerCount)
                  }
                  aria-label="Decrease room capacity"
                  data-testid="decrease-capacity-btn"
                  className="rounded-full p-1 text-slate-600 transition hover:bg-slate-200/70 disabled:opacity-35 dark:text-slate-300 dark:hover:bg-white/10"
                >
                  <Minus className="h-3 w-3" />
                </button>
                <span className="px-1.5 font-semibold tabular-nums text-slate-700 dark:text-slate-200">
                  Max {maxParticipants}
                </span>
                <button
                  type="button"
                  onClick={() => void handleChangeCapacity(maxParticipants + 1)}
                  disabled={
                    updatingCapacity || maxParticipants >= maxAllowedParticipants
                  }
                  aria-label="Allow more people in room"
                  data-testid="increase-capacity-btn"
                  title="Allow more people into this room"
                  className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 font-semibold text-emerald-700 transition hover:bg-emerald-500/25 disabled:opacity-35 dark:text-[#4ade80]"
                >
                  <Plus className="h-3 w-3" />
                  Add person
                </button>
              </div>
            )}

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
              onClick={handleEndOrLeaveSession}
              className="inline-flex items-center gap-1.5 rounded-full border border-rose-500/35 bg-rose-500/10 px-3.5 py-1.5 text-xs font-semibold text-rose-600 transition hover:bg-rose-500/20 dark:text-rose-400"
            >
              {role === "host" ? (
                <>
                  <Power className="h-3 w-3" />
                  End Session
                </>
              ) : (
                <>
                  <LogOut className="h-3 w-3" />
                  Leave Room
                </>
              )}
            </button>
          </div>
        </div>

        {peers.length <= 1 ? (
          <P2PLinkVisualizer
            localName={peerName || "Alden Brightcloak"}
            localLabel={`${peerName || "Alden Brightcloak"} (${role})`}
            remoteName={soleRemotePeer?.name}
            remoteLabel={soleRemotePeer?.name || "Waiting for peer"}
            remoteOnline={Boolean(soleRemotePeer?.online)}
            status={status}
            connectionType={diagnostics.connectionType}
            sendingActive={sendingActive}
            receivingActive={receivingActive}
            rttMs={diagnostics.dcPingRttMs ?? diagnostics.rttMs}
          />
        ) : (
          <div
            data-testid="mesh-peers-grid"
            className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3"
          >
            <div className="flex items-center justify-between gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/[0.06] px-3 py-2.5">
              <div className="flex min-w-0 items-center gap-2.5">
                <PeerSigil name={peerName || "Alden Brightcloak"} size="sm" />
                <div className="min-w-0">
                  <p className="truncate text-xs font-semibold text-slate-900 dark:text-white">
                    {peerName || "Alden Brightcloak"} (You)
                  </p>
                  <p className="text-[11px] capitalize text-emerald-700 dark:text-[#4ade80]">
                    {role} · Ready
                  </p>
                </div>
              </div>
              <span className="h-2.5 w-2.5 shrink-0 rounded-full bg-[#4ade80]" />
            </div>

            {peers.map((p) => (
              <div
                key={p.peerId}
                className="flex items-center justify-between gap-2 rounded-xl border border-slate-200/80 bg-white/60 px-3 py-2.5 dark:border-white/[0.08] dark:bg-white/[0.03]"
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <PeerSigil name={p.name} size="sm" muted={!p.online} />
                  <div className="min-w-0">
                    <p className="truncate text-xs font-semibold text-slate-900 dark:text-white">
                      {p.name}
                    </p>
                    <p className="truncate text-[11px] text-slate-500 dark:text-[#8ba396]">
                      {p.channelsOpen
                        ? `${p.diagnostics.connectionType}${
                            (p.diagnostics.dcPingRttMs ??
                              p.diagnostics.rttMs) !== null
                              ? ` · ${p.diagnostics.dcPingRttMs ?? p.diagnostics.rttMs} ms`
                              : ""
                          }`
                        : p.status}
                    </p>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {p.status === "Failed" && (
                    <button
                      type="button"
                      onClick={() =>
                        rtcRef.current?.triggerIceRestart(
                          "Retry peer link",
                          p.peerId
                        )
                      }
                      aria-label={`Retry ${p.name}`}
                      className="rounded-lg p-1 text-rose-500 hover:bg-rose-500/10"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                    </button>
                  )}
                  <span
                    className={`h-2.5 w-2.5 rounded-full ${
                      p.channelsOpen
                        ? "bg-[#4ade80]"
                        : p.status === "Failed"
                          ? "bg-rose-500"
                          : "animate-pulse bg-amber-400"
                    }`}
                  />
                </div>
              </div>
            ))}
          </div>
        )}

        {joined && shareUrl && !roomClosedReason && (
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

      {joined && !roomClosedReason && status === "Failed" && diagnostics.lastError && (
        <div className="animate-fade-up flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-xs text-rose-700 dark:text-rose-300">
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{diagnostics.lastError}</span>
          </div>
          <button
            type="button"
            onClick={() =>
              rtcRef.current?.triggerIceRestart("User retried failed P2P link")
            }
            className="btn-ghost-pill inline-flex shrink-0 items-center gap-1.5 rounded-full border-rose-500/40 px-3 py-1.5 text-xs font-semibold text-rose-700 dark:text-rose-200"
          >
            <RefreshCw className="h-3 w-3" />
            Retry Connection
          </button>
        </div>
      )}

      <TurnWarningBanner
        turnActive={diagnostics.turnActive}
        turnBytesTransferred={diagnostics.turnBytesTransferred}
        pathExplanation={diagnostics.pathExplanation}
      />

      {joined && !roomClosedReason && (
        <>
          {/* Incoming Downloads Section — always clearly visible on receiving PCs */}
          <section
            data-testid="incoming-downloads-section"
            className="droplink-card animate-fade-up space-y-3 rounded-2xl p-4 sm:p-5"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-slate-700 dark:text-slate-200">
                <Download className="h-3.5 w-3.5 text-emerald-600 dark:text-[#4ade80]" />
                Incoming Downloads
                {incomingTransfers.length > 0 && (
                  <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-bold text-emerald-700 dark:text-[#4ade80]">
                    {incomingTransfers.length}
                  </span>
                )}
              </div>
            </div>

            {incomingTransfers.length > 0 ? (
              <div className="space-y-2.5">
                {incomingTransfers.map((item) => (
                  <TransferCard
                    key={item.transferId}
                    item={item}
                    onAccept={(id) =>
                      void transferRef.current?.acceptIncomingTransfer(id)
                    }
                    onReject={(id) =>
                      transferRef.current?.rejectIncomingTransfer(id)
                    }
                    onPause={(id) => transferRef.current?.pauseTransfer(id)}
                    onResume={(id) =>
                      void transferRef.current?.resumeTransfer(id)
                    }
                    onCancel={(id) =>
                      void transferRef.current?.cancelTransfer(id)
                    }
                    onReselectFile={(id, file) =>
                      transferRef.current!.reselectFileForResume(id, file)
                    }
                    onExportFile={(id) =>
                      void transferRef.current?.exportCompletedFile(id)
                    }
                  />
                ))}
              </div>
            ) : (
              <div className="rounded-xl border border-dashed border-slate-200/80 px-4 py-5 text-center text-xs text-slate-500 dark:border-white/[0.08] dark:text-[#8ba396]">
                {openChannelCount > 0
                  ? "Connected directly. Any file shared by another participant will appear here with a Download button."
                  : peers.length > 0
                    ? "Waiting for direct P2P connection with peers before file offers can arrive..."
                    : "Share the room link above. Files sent by other participants will appear here to download."}
              </div>
            )}
          </section>

          {/* Send / Share Files Section */}
          <section
            data-testid="send-share-section"
            className="space-y-2.5"
          >
            <div className="flex items-center gap-2 px-1 text-xs font-semibold uppercase tracking-wider text-slate-600 dark:text-[#8ba396]">
              <Send className="h-3.5 w-3.5 text-emerald-600 dark:text-[#4ade80]" />
              Share Files With Room
            </div>

            <FileDropzone
              compact
              onFilesSelected={(files) => void handleFilesSelected(files)}
              label="Drop files to share with everyone in this room"
              sublabel={
                openChannelCount > 0
                  ? `Ready to stream P2P to ${openChannelCount} connected ${
                      openChannelCount === 1 ? "peer" : "peers"
                    }`
                  : "Files will be offered automatically as soon as peers connect"
              }
            />

            {unstagedSharedFiles.map((sf) => (
              <div
                key={sf.sharedFileId}
                className="droplink-card animate-fade-up flex items-center justify-between gap-3 rounded-2xl px-4 py-3"
              >
                <div className="min-w-0">
                  <p className="truncate text-sm font-semibold text-slate-900 dark:text-white">
                    {sf.fileName}
                  </p>
                  <p className="text-xs text-slate-500 dark:text-[#8ba396]">
                    {formatBytes(sf.fileSize)} · Waiting for peers to connect...
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    void transferRef.current?.removeSharedFile(sf.sharedFileId)
                  }
                  aria-label={`Remove ${sf.fileName}`}
                  className="rounded-full p-1.5 text-slate-400 transition hover:bg-rose-500/15 hover:text-rose-500"
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
            ))}

            {outgoingTransfers.map((item) => (
              <TransferCard
                key={item.transferId}
                item={item}
                onAccept={(id) =>
                  void transferRef.current?.acceptIncomingTransfer(id)
                }
                onReject={(id) =>
                  transferRef.current?.rejectIncomingTransfer(id)
                }
                onPause={(id) => transferRef.current?.pauseTransfer(id)}
                onResume={(id) => void transferRef.current?.resumeTransfer(id)}
                onCancel={(id) => void transferRef.current?.cancelTransfer(id)}
                onReselectFile={(id, file) =>
                  transferRef.current!.reselectFileForResume(id, file)
                }
                onExportFile={(id) =>
                  void transferRef.current?.exportCompletedFile(id)
                }
              />
            ))}
          </section>
        </>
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
