"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  CheckCircle2,
  Copy,
  Download,
  FileArchive,
  FileText,
  Film,
  Image as ImageIcon,
  Link2,
  Lock,
  LogOut,
  Minus,
  Pause,
  Play,
  Plus,
  Power,
  QrCode,
  RefreshCw,
  Send,
  ShieldAlert,
  Trash2,
  Users,
  Wifi,
  WifiOff,
  X,
} from "lucide-react";
import {
  SignallingClient,
  type WakeServerProgress,
} from "@/lib/signalling/client";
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
import {
  copyTextToClipboard,
  formatBytes,
  formatEta,
  formatSpeedMBps,
  formatSpeedMbps,
} from "@/lib/utils/format";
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
  formatConnectionLabel,
  StatusPill,
} from "./ConnectivityBadge";
import { DiagnosticsPanel } from "./DiagnosticsPanel";
import { FileDropzone } from "./FileDropzone";
import { P2PLinkVisualizer } from "./P2PLinkVisualizer";
import { PeerSigil } from "./PeerSigil";
import { QrCodeCard } from "./QrCodeCard";
import { ServerWakeScreen } from "./ServerWakeScreen";
import { TransferCard } from "./TransferCard";
import { TurnWarningBanner } from "./TurnWarningBanner";

function SessionFileIcon({ name }: { name: string }) {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  const cls = "h-4 w-4 text-slate-600 dark:text-slate-300";
  if (["mp4", "mkv", "mov", "avi", "webm"].includes(ext)) {
    return <Film className={cls} />;
  }
  if (["png", "jpg", "jpeg", "webp", "gif"].includes(ext)) {
    return <ImageIcon className={cls} />;
  }
  if (["zip", "rar", "7z", "tar", "gz"].includes(ext)) {
    return <FileArchive className={cls} />;
  }
  return <FileText className={cls} />;
}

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
  const [wakeProgress, setWakeProgress] = useState<WakeServerProgress | null>(
    null
  );
  const [showShareDrawer, setShowShareDrawer] = useState(false);

  const [status, setStatus] = useState<DropLinkStatus>("Connecting");
  const [transfers, setTransfers] = useState<TransferItem[]>([]);
  const [sharedFiles, setSharedFiles] = useState<SharedFileSummary[]>([]);
  const [tuning, setTuning] = useState<TransferTuningConfig>(
    DEFAULT_TUNING_CONFIG
  );
  const [logs, setLogs] = useState<DiagnosticLogEntry[]>([]);
  const [preflight, setPreflight] = useState<StunPreflightResult | null>(null);
  const [copiedLink, setCopiedLink] = useState(false);
  const addFilesInputRef = useRef<HTMLInputElement | null>(null);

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

  const sessionTransfers = useMemo(
    () =>
      transfers.filter(
        (t) =>
          Boolean(t.peerId || t.sharedFileId) ||
          t.roomId === roomId ||
          t.state === "transferring" ||
          t.state === "preparing" ||
          t.state === "verifying" ||
          t.state === "completed"
      ),
    [transfers, roomId]
  );

  const incomingTransfers = useMemo(
    () => sessionTransfers.filter((t) => t.direction === "receive"),
    [sessionTransfers]
  );
  const outgoingTransfers = useMemo(
    () => sessionTransfers.filter((t) => t.direction === "send"),
    [sessionTransfers]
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
  const hasConnectedPeer = openChannelCount > 0;
  const isWaitingForRecipient =
    joined &&
    role === "host" &&
    !hasConnectedPeer &&
    sessionTransfers.length === 0 &&
    !roomClosedReason;

  const stagedTotalBytes = useMemo(
    () => sharedFiles.reduce((acc, f) => acc + f.fileSize, 0),
    [sharedFiles]
  );

  const dashboardSummary = useMemo(() => {
    const activeItems = sessionTransfers.filter((t) => t.state !== "cancelled");
    const totalFiles = activeItems.length + unstagedSharedFiles.length;
    const totalBytes =
      activeItems.reduce((acc, t) => acc + t.metadata.fileSize, 0) +
      unstagedSharedFiles.reduce((acc, sf) => acc + sf.fileSize, 0);
    const transferredBytes = activeItems.reduce(
      (acc, t) =>
        acc +
        (t.state === "completed" ? t.metadata.fileSize : t.bytesTransferred),
      0
    );
    const remainingBytes = Math.max(0, totalBytes - transferredBytes);
    const completedCount = activeItems.filter(
      (t) => t.state === "completed"
    ).length;
    const transferringItems = activeItems.filter(
      (t) => t.state === "transferring"
    );
    const totalSpeedBps = transferringItems.reduce(
      (acc, t) => acc + t.currentSpeedBps,
      0
    );
    const allCompleted =
      activeItems.length > 0 &&
      unstagedSharedFiles.length === 0 &&
      completedCount === activeItems.length;
    const anyTransferring = transferringItems.length > 0;
    const anyPreparing = activeItems.some((t) => t.state === "preparing");
    const anyVerifying = activeItems.some((t) => t.state === "verifying");
    const anyPaused = activeItems.some(
      (t) => t.state === "paused" && !t.needsFileReselect
    );
    const anyPendingReceive = incomingTransfers.some(
      (t) => t.state === "pending-acceptance"
    );
    const anyPendingSend = outgoingTransfers.some(
      (t) => t.state === "pending-acceptance"
    );
    const anyCancelable = activeItems.some(
      (t) => t.state !== "completed" && t.state !== "cancelled"
    );
    const overallPct =
      totalBytes === 0
        ? allCompleted
          ? 100
          : 0
        : Math.min(100, Math.round((transferredBytes / totalBytes) * 1000) / 10);
    const etaSeconds =
      allCompleted
        ? 0
        : anyTransferring && totalSpeedBps > 0
          ? remainingBytes / totalSpeedBps
          : null;

    return {
      totalFiles,
      totalBytes,
      transferredBytes,
      remainingBytes,
      completedCount,
      totalSpeedBps,
      overallPct,
      etaSeconds,
      allCompleted,
      anyTransferring,
      anyPreparing,
      anyVerifying,
      anyPaused,
      anyPendingReceive,
      anyPendingSend,
      anyCancelable,
    };
  }, [
    sessionTransfers,
    unstagedSharedFiles,
    incomingTransfers,
    outgoingTransfers,
  ]);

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
      setWakeProgress(null);
      manualJoinInFlightRef.current = true;
      const handleWakeProgress = (p: WakeServerProgress) => {
        if (isStale()) return;
        if (p.phase === "waking" || p.phase === "ready") {
          setWakeProgress((prev) =>
            p.phase === "waking" || prev ? p : null
          );
        }
      };
      try {
        if (!params.reconnectToken && !params.password) {
          const info = await signalling.getRoomInfo(roomId, params.token, {
            onWakeProgress: handleWakeProgress,
          });
          if (isStale()) return;
          setMaxParticipants(info.maxParticipants);
          setMaxAllowedParticipants(info.maxAllowedParticipants);
          if (info.requiresPassword) {
            setWakeProgress(null);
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
          onWakeProgress: handleWakeProgress,
        });
        if (isStale()) return;

        setWakeProgress(null);
        setRequiresPasswordPrompt(false);
        setJoined(true);
        setRole(res.role);
        setPeerName(effectiveName);
        setMaxParticipants(res.maxParticipants);
        setMaxAllowedParticipants(res.maxAllowedParticipants);
        transferRef.current?.setRoomContext(roomId, params.token);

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
        setWakeProgress(null);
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
      prefs.tuning,
      { roomId, joinToken: token }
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
  const isRelay =
    diagnostics.connectionType === "TURN relay" || diagnostics.turnActive;

  if (wakeProgress && !joined && !roomClosedReason) {
    return (
      <div className="mx-auto flex w-full max-w-4xl flex-1 flex-col justify-center py-6">
        <ServerWakeScreen
          progress={wakeProgress}
          mode="join"
          onCancel={() => router.push("/")}
        />
      </div>
    );
  }

  const SessionHeaderBar = (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex flex-wrap items-center gap-2.5">
        <h1 className="text-lg font-bold tracking-tight text-slate-900 dark:text-white sm:text-xl">
          Transfer session
        </h1>
        <StatusPill status={status} />
        {!isWaitingForRecipient && (
          <ConnectionTypeBadge connectionType={diagnostics.connectionType} />
        )}
        {isWaitingForRecipient && sharedFiles.length > 0 && (
          <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-xs font-semibold text-emerald-700 dark:text-[#4ade80]">
            <CheckCircle2 className="h-3 w-3" />
            Ready to send
          </span>
        )}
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

        {joined && !isWaitingForRecipient && shareUrl && !roomClosedReason && (
          <button
            type="button"
            onClick={() => setShowShareDrawer((v) => !v)}
            className="btn-ghost-pill inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200"
          >
            <QrCode className="h-3.5 w-3.5 text-emerald-600 dark:text-[#4ade80]" />
            {showShareDrawer ? "Hide Share" : "Share / QR"}
          </button>
        )}

        {joined && !isWaitingForRecipient && (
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
  );

  return (
    <div className="mx-auto w-full max-w-4xl flex-1 space-y-4 py-2 sm:py-4">
      {/* Top Session Bar */}
      <section className="droplink-card animate-fade-up space-y-4 rounded-2xl p-4 sm:p-5">
        {SessionHeaderBar}

        {/* Expandable Share / QR Drawer inside Live Dashboard */}
        {joined &&
          !isWaitingForRecipient &&
          showShareDrawer &&
          shareUrl &&
          !roomClosedReason && (
            <div className="animate-fade-up grid gap-4 rounded-2xl border border-slate-200/80 bg-slate-50/70 p-4 dark:border-white/[0.08] dark:bg-white/[0.02] sm:grid-cols-[1fr_auto] sm:items-center">
              <div className="space-y-2.5">
                <p className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                  Share this link with the receiving device
                </p>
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
                        Copy
                      </>
                    )}
                  </button>
                </div>
              </div>
              <QrCodeCard url={shareUrl} compact />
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
        <div className="animate-fade-up flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-rose-500/30 bg-rose-500/10 px-4 py-3.5 text-xs text-rose-600 dark:text-rose-300">
          <div className="flex items-center gap-3">
            <WifiOff className="h-4 w-4 shrink-0" />
            <span>
              <strong>Session Unavailable:</strong> {roomClosedReason || roomError}
            </span>
          </div>
          <button
            type="button"
            onClick={() => router.push("/")}
            className="btn-ghost-pill inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-semibold text-slate-800 dark:text-white"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            Start New Transfer
          </button>
        </div>
      )}

      {/* DEDICATED WAITING FOR RECIPIENT SCREEN */}
      {isWaitingForRecipient && (
        <div
          data-testid="waiting-session-screen"
          className="grid gap-4 lg:grid-cols-[1.2fr_0.85fr]"
        >
          <div className="space-y-4">
            {/* Share Link + QR Card */}
            {shareUrl && (
              <section className="droplink-card animate-fade-up space-y-5 rounded-2xl p-5 sm:p-6">
                <div>
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                    Share this link with the receiving device
                  </h2>
                  <div className="droplink-input mt-2.5 flex items-center gap-2 rounded-xl p-1.5 pl-3">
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
                          Copy
                        </>
                      )}
                    </button>
                  </div>
                </div>

                <div className="border-t border-slate-200/70 pt-5 dark:border-white/[0.06]">
                  <QrCodeCard url={shareUrl} />
                </div>
              </section>
            )}

            {/* Selected Files Card */}
            <section
              data-testid="selected-files-card"
              className="droplink-card animate-fade-up space-y-3 rounded-2xl p-5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                    Selected files
                  </h2>
                  <p className="text-xs tabular-nums text-slate-500 dark:text-[#8ba396]">
                    {sharedFiles.length > 0
                      ? `${sharedFiles.length} ${sharedFiles.length === 1 ? "file" : "files"} · ${formatBytes(stagedTotalBytes)}`
                      : "No files selected yet"}
                  </p>
                </div>

                <input
                  ref={addFilesInputRef}
                  type="file"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    const list = e.target.files ? Array.from(e.target.files) : [];
                    e.target.value = "";
                    if (list.length > 0) void handleFilesSelected(list);
                  }}
                />
                <button
                  type="button"
                  onClick={() => addFilesInputRef.current?.click()}
                  className="btn-ghost-pill inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200"
                >
                  <Plus className="h-3.5 w-3.5 text-emerald-600 dark:text-[#4ade80]" />
                  Add files
                </button>
              </div>

              {sharedFiles.length > 0 ? (
                <div className="divide-y divide-slate-200/70 dark:divide-white/[0.06]">
                  {sharedFiles.map((sf) => (
                    <div
                      key={sf.sharedFileId}
                      className="flex items-center justify-between gap-3 py-2.5 first:pt-1 last:pb-1"
                    >
                      <div className="flex min-w-0 items-center gap-3">
                        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-slate-200/80 bg-slate-100/80 dark:border-white/[0.08] dark:bg-white/[0.04]">
                          <SessionFileIcon name={sf.fileName} />
                        </span>
                        <div className="min-w-0">
                          <p className="truncate text-sm font-medium text-slate-900 dark:text-white">
                            {sf.fileName}
                          </p>
                          <p className="text-xs tabular-nums text-slate-500 dark:text-[#8ba396]">
                            {formatBytes(sf.fileSize)}
                          </p>
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-2">
                        <span className="rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-700 dark:text-[#4ade80]">
                          Ready
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            void transferRef.current?.removeSharedFile(
                              sf.sharedFileId
                            )
                          }
                          aria-label={`Remove ${sf.fileName}`}
                          className="rounded-full p-1.5 text-slate-400 transition hover:bg-rose-500/15 hover:text-rose-500"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <FileDropzone
                  compact
                  onFilesSelected={(files) => void handleFilesSelected(files)}
                  label="Drop files to stage them for transfer"
                  sublabel="They will be ready as soon as the receiving device opens the link"
                />
              )}
            </section>
          </div>

          {/* Right Column: Waiting Connection Status */}
          <div className="space-y-4">
            <section
              data-testid="connection-status-card"
              className="droplink-card animate-fade-up flex flex-col justify-between space-y-5 rounded-2xl p-5 sm:p-6"
            >
              <div>
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                    Connection
                  </h2>
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 text-xs font-semibold text-emerald-700 dark:text-[#4ade80]">
                    <span className="h-1.5 w-1.5 rounded-full bg-[#4ade80] animate-pulse" />
                    {peers.length > 0 ? "Connecting" : "Waiting"}
                  </span>
                </div>

                <p className="mt-3 text-sm text-slate-600 dark:text-[#8ba396]">
                  {peers.length > 0
                    ? `Establishing connection with ${soleRemotePeer?.name || "the receiving device"}...`
                    : "The recipient's connection status will appear here."}
                </p>
              </div>

              <div className="rounded-xl border border-slate-200/70 bg-slate-50/70 px-2 py-2 dark:border-white/[0.06] dark:bg-white/[0.02]">
                <P2PLinkVisualizer
                  localName={peerName || "Alden Brightcloak"}
                  localLabel={peerName || "This device"}
                  remoteName={soleRemotePeer?.name}
                  remoteLabel={soleRemotePeer?.name || "Recipient"}
                  remoteOnline={Boolean(soleRemotePeer?.online)}
                  status={status}
                  connectionType={diagnostics.connectionType}
                  sendingActive={false}
                  receivingActive={false}
                  rttMs={null}
                />
              </div>

              {status === "Failed" && diagnostics.lastError && (
                <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-600 dark:text-rose-300">
                  <p>{diagnostics.lastError}</p>
                  <button
                    type="button"
                    onClick={() =>
                      rtcRef.current?.triggerIceRestart(
                        "User retried failed link"
                      )
                    }
                    className="btn-ghost-pill mt-2 inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold"
                  >
                    <RefreshCw className="h-3 w-3" />
                    Retry Connection
                  </button>
                </div>
              )}
            </section>
          </div>
        </div>
      )}

      {/* LIVE TRANSFER DASHBOARD (once recipient connects or on recipient device) */}
      {joined && !roomClosedReason && !isWaitingForRecipient && (
        <div data-testid="live-transfer-dashboard" className="space-y-4">
          {status === "Failed" && diagnostics.lastError && (
            <div className="animate-fade-up flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-xs text-rose-700 dark:text-rose-300">
              <div className="flex min-w-0 flex-1 items-start gap-2.5">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{diagnostics.lastError}</span>
              </div>
              <button
                type="button"
                onClick={() =>
                  rtcRef.current?.triggerIceRestart("User retried failed link")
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

          {/* Overall Transfer Progress + Connection Summary Grid */}
          <div className="grid gap-4 lg:grid-cols-[1.35fr_0.85fr]">
            {/* Overall Transfer Progress Card */}
            <section className="droplink-card animate-fade-up flex flex-col justify-between space-y-4 rounded-2xl p-5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2">
                    <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                      Overall transfer
                    </h2>
                    <span className="rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-[11px] font-semibold tabular-nums text-emerald-700 dark:text-[#4ade80]">
                      {dashboardSummary.totalFiles > 0
                        ? `${dashboardSummary.completedCount} / ${dashboardSummary.totalFiles} files`
                        : "Ready"}
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-slate-500 dark:text-[#8ba396]">
                    {dashboardSummary.allCompleted
                      ? "All files transferred and verified."
                      : dashboardSummary.anyTransferring
                        ? "Transferring directly between devices..."
                        : dashboardSummary.anyVerifying
                          ? "Verifying file integrity..."
                          : dashboardSummary.anyPaused
                            ? "Transfer paused. Resume whenever ready."
                            : dashboardSummary.anyPendingReceive
                              ? "Incoming files ready to download."
                              : dashboardSummary.anyPendingSend
                                ? "Waiting for recipient to start download."
                                : "Drop files below to send."}
                  </p>
                </div>

                <div className="text-right tabular-nums">
                  <span className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
                    {dashboardSummary.overallPct.toFixed(0)}%
                  </span>
                </div>
              </div>

              {/* Overall Progress Bar */}
              <div className="h-2.5 w-full overflow-hidden rounded-full bg-slate-200/80 dark:bg-white/[0.08]">
                <div
                  className={`relative h-full overflow-hidden rounded-full transition-all duration-300 ${
                    status === "Failed"
                      ? "bg-rose-500"
                      : dashboardSummary.anyPaused &&
                          !dashboardSummary.anyTransferring
                        ? "bg-amber-400"
                        : "bg-gradient-to-r from-[#22c55e] to-[#4ade80]"
                  }`}
                  style={{ width: `${dashboardSummary.overallPct}%` }}
                >
                  {dashboardSummary.anyTransferring && (
                    <div className="animate-progress-shimmer absolute inset-y-0 w-1/2 bg-gradient-to-r from-transparent via-white/60 to-transparent" />
                  )}
                </div>
              </div>

              {/* 4 Telemetry Readouts */}
              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                <DashboardMetric
                  label="Current speed"
                  value={
                    dashboardSummary.anyTransferring
                      ? formatSpeedMBps(dashboardSummary.totalSpeedBps)
                      : "0.0 MB/s"
                  }
                  sub={
                    dashboardSummary.anyTransferring
                      ? formatSpeedMbps(dashboardSummary.totalSpeedBps)
                      : undefined
                  }
                />
                <DashboardMetric
                  label="Estimated remaining"
                  value={
                    dashboardSummary.allCompleted
                      ? "Done"
                      : dashboardSummary.anyTransferring
                        ? formatEta(dashboardSummary.etaSeconds)
                        : dashboardSummary.anyPaused
                          ? "Paused"
                          : "—"
                  }
                />
                <DashboardMetric
                  label="Transferred"
                  value={formatBytes(dashboardSummary.transferredBytes)}
                  sub={`of ${formatBytes(dashboardSummary.totalBytes)}`}
                />
                <DashboardMetric
                  label="Remaining"
                  value={formatBytes(dashboardSummary.remainingBytes)}
                />
              </div>

              {/* Batch Controls */}
              {(dashboardSummary.anyPendingReceive ||
                dashboardSummary.anyTransferring ||
                dashboardSummary.anyPreparing ||
                dashboardSummary.anyPaused ||
                dashboardSummary.anyCancelable) && (
                <div className="flex flex-wrap items-center gap-2 border-t border-slate-200/70 pt-3 dark:border-white/[0.06]">
                  {dashboardSummary.anyPendingReceive && (
                    <button
                      type="button"
                      onClick={() =>
                        void transferRef.current?.acceptAllIncomingTransfers()
                      }
                      className="btn-emerald inline-flex items-center gap-1.5 rounded-full px-4 py-1.5 text-xs font-semibold"
                    >
                      <Download className="h-3.5 w-3.5" />
                      Download All
                    </button>
                  )}

                  {(dashboardSummary.anyTransferring ||
                    dashboardSummary.anyPreparing) && (
                    <button
                      type="button"
                      onClick={() => transferRef.current?.pauseAllTransfers()}
                      className="btn-ghost-pill inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200"
                    >
                      <Pause className="h-3.5 w-3.5" />
                      Pause All
                    </button>
                  )}

                  {dashboardSummary.anyPaused && (
                    <button
                      type="button"
                      onClick={() =>
                        void transferRef.current?.resumeAllTransfers()
                      }
                      className="btn-emerald inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-semibold"
                    >
                      <Play className="h-3.5 w-3.5" />
                      Resume All
                    </button>
                  )}

                  {dashboardSummary.anyCancelable && (
                    <button
                      type="button"
                      onClick={() =>
                        void transferRef.current?.cancelAllTransfers()
                      }
                      className="inline-flex items-center gap-1.5 rounded-full border border-rose-500/30 bg-rose-500/10 px-3.5 py-1.5 text-xs font-semibold text-rose-600 transition hover:bg-rose-500/20 dark:text-rose-400"
                    >
                      <X className="h-3.5 w-3.5" />
                      Cancel All
                    </button>
                  )}
                </div>
              )}
            </section>

            {/* Real Connection Status Card */}
            <section
              data-testid="connection-status-card"
              className="droplink-card animate-fade-up flex flex-col justify-between space-y-4 rounded-2xl p-5"
            >
              <div>
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                    Connection
                  </h2>
                  <span
                    className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-semibold ${
                      status === "Failed"
                        ? "border-rose-500/35 bg-rose-500/10 text-rose-600 dark:text-rose-300"
                        : isRelay
                          ? "border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                          : hasConnectedPeer
                            ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-[#4ade80]"
                            : "border-slate-300/70 bg-slate-100 text-slate-600 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-[#8ba396]"
                    }`}
                  >
                    {status === "Failed" ? (
                      <>
                        <ShieldAlert className="h-3 w-3" />
                        Disconnected
                      </>
                    ) : isRelay ? (
                      <>
                        <AlertTriangle className="h-3 w-3" />
                        Using relay
                      </>
                    ) : hasConnectedPeer ? (
                      <>
                        <Wifi className="h-3 w-3" />
                        Connected
                      </>
                    ) : (
                      "Connecting"
                    )}
                  </span>
                </div>

                <div className="mt-3">
                  <p className="text-sm font-semibold text-slate-900 dark:text-white">
                    {status === "Failed"
                      ? "Connection failed"
                      : isRelay
                        ? "Relay connection"
                        : hasConnectedPeer
                          ? "Direct connection"
                          : "Connecting devices..."}
                  </p>
                  <p className="mt-1 text-xs leading-relaxed text-slate-600 dark:text-[#8ba396]">
                    {status === "Failed"
                      ? "Could not establish a connection with the other device. Click Retry Connection to try again."
                      : isRelay
                        ? "A relay is helping connect your devices because a direct connection wasn't available."
                        : hasConnectedPeer
                          ? "Your devices are communicating directly. No relay is currently being used."
                          : "Setting up a secure connection between your devices."}
                  </p>
                </div>
              </div>

              {peers.length <= 1 ? (
                <div className="rounded-xl border border-slate-200/70 bg-slate-50/70 px-2 py-1 dark:border-white/[0.06] dark:bg-white/[0.02]">
                  <P2PLinkVisualizer
                    localName={peerName || "Alden Brightcloak"}
                    localLabel={peerName || "You"}
                    remoteName={soleRemotePeer?.name}
                    remoteLabel={soleRemotePeer?.name || "Other device"}
                    remoteOnline={Boolean(soleRemotePeer?.online)}
                    status={status}
                    connectionType={diagnostics.connectionType}
                    sendingActive={sendingActive}
                    receivingActive={receivingActive}
                    rttMs={diagnostics.dcPingRttMs ?? diagnostics.rttMs}
                  />
                </div>
              ) : (
                <div
                  data-testid="mesh-peers-grid"
                  className="grid gap-2 sm:grid-cols-2"
                >
                  {peers.map((p) => (
                    <div
                      key={p.peerId}
                      className="flex items-center justify-between gap-2 rounded-xl border border-slate-200/80 bg-white/60 px-2.5 py-2 dark:border-white/[0.08] dark:bg-white/[0.03]"
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <PeerSigil name={p.name} size="sm" muted={!p.online} />
                        <div className="min-w-0">
                          <p className="truncate text-xs font-semibold text-slate-900 dark:text-white">
                            {p.name}
                          </p>
                          <p className="truncate text-[11px] text-slate-500 dark:text-[#8ba396]">
                            {p.channelsOpen
                              ? `${formatConnectionLabel(p.diagnostics.connectionType)}${
                                  (p.diagnostics.dcPingRttMs ??
                                    p.diagnostics.rttMs) !== null
                                    ? ` · ${p.diagnostics.dcPingRttMs ?? p.diagnostics.rttMs} ms`
                                    : ""
                                }`
                              : p.status}
                          </p>
                        </div>
                      </div>
                      <span
                        className={`h-2 w-2 shrink-0 rounded-full ${
                          p.channelsOpen
                            ? "bg-[#4ade80]"
                            : p.status === "Failed"
                              ? "bg-rose-500"
                              : "animate-pulse bg-amber-400"
                        }`}
                      />
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>

          {/* Incoming Downloads Section (Recipient or when receiving files) */}
          {(role === "guest" || incomingTransfers.length > 0) && (
            <section
              data-testid="incoming-downloads-section"
              className="droplink-card animate-fade-up space-y-3 rounded-2xl p-4 sm:p-5"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-slate-700 dark:text-slate-200">
                  <Download className="h-3.5 w-3.5 text-emerald-600 dark:text-[#4ade80]" />
                  Incoming Files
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
                    ? "Connected. Files shared by the sender will appear here ready to download."
                    : "Connecting to the sender before file offers arrive..."}
                </div>
              )}
            </section>
          )}

          {/* Outgoing / Send Files Section */}
          <section
            data-testid="send-share-section"
            className="space-y-2.5"
          >
            <div className="flex items-center gap-2 px-1 text-xs font-semibold uppercase tracking-wider text-slate-600 dark:text-[#8ba396]">
              <Send className="h-3.5 w-3.5 text-emerald-600 dark:text-[#4ade80]" />
              {role === "host" ? "Files to Send" : "Send Files Back"}
            </div>

            <FileDropzone
              compact
              onFilesSelected={(files) => void handleFilesSelected(files)}
              label="Drop files to send"
              sublabel={
                openChannelCount > 0
                  ? `Ready to transfer directly to ${openChannelCount} connected ${
                      openChannelCount === 1 ? "device" : "devices"
                    }`
                  : "Files will be offered automatically as soon as the other device connects"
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
                    {formatBytes(sf.fileSize)} · Waiting for device to connect...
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
        </div>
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

function DashboardMetric({
  label,
  value,
  sub,
}: {
  label: string;
  value: string;
  sub?: string;
}) {
  return (
    <div className="rounded-xl border border-slate-200/80 bg-white/60 px-3 py-2.5 dark:border-white/[0.06] dark:bg-white/[0.025]">
      <div className="truncate text-[11px] font-medium text-slate-500 dark:text-[#8ba396]">
        {label}
      </div>
      <div className="mt-0.5 truncate text-sm font-bold tabular-nums text-slate-900 dark:text-white">
        {value}
      </div>
      {sub && (
        <div className="truncate text-[11px] tabular-nums text-slate-500 dark:text-[#7c9487]">
          {sub}
        </div>
      )}
    </div>
  );
}
