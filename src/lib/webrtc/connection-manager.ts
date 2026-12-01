import { fetchShortLivedTurnFromApi } from "../crypto/turn-auth";
import type { PeerRole, ServerSignallingMessage } from "../protocol/signalling-types";
import type { SignallingClient } from "../signalling/client";
import type {
  ConnectivityDiagnostics,
  DropLinkStatus,
} from "../types/droplink";
import type { DiagnosticLogger } from "../utils/logger";
import { getStunIceServers, NatAnalyzer } from "./ice-config";
import { collectPeerStats } from "./stats-monitor";

export interface ConnectionManagerCallbacks {
  onStatusChange: (status: DropLinkStatus) => void;
  onDiagnosticsUpdate: (diag: ConnectivityDiagnostics) => void;
  onDataChannelsOpen: (
    control: RTCDataChannel,
    data: RTCDataChannel,
    maxMessageSize: number
  ) => void;
  onDataChannelsClosed: (reason: string) => void;
  onControlMessage: (raw: string) => void;
  onBinaryData: (buffer: ArrayBuffer) => void;
  onDataBufferedAmountLow: () => void;
}

const DIRECT_CONNECT_TIMEOUT_MS = 12_000;
const ICE_RESTART_TIMEOUT_MS = 10_000;
const DISCONNECTED_GRACE_MS = 5_000;

export class WebRTCConnectionManager {
  private readonly roomId: string;
  private readonly joinToken: string;
  private readonly role: PeerRole;
  private readonly polite: boolean;
  private readonly signalling: SignallingClient;
  private readonly logger: DiagnosticLogger;
  private readonly callbacks: ConnectionManagerCallbacks;

  private pc: RTCPeerConnection | null = null;
  private controlChannel: RTCDataChannel | null = null;
  private dataChannel: RTCDataChannel | null = null;

  private makingOffer = false;
  private ignoreOffer = false;
  private isSettingRemoteAnswerPending = false;
  private pendingRemoteCandidates: RTCIceCandidateInit[] = [];

  private allowTurnFallback = true;
  private lowWaterThresholdBytes = 512 * 1024;
  private turnIceServers: RTCIceServer[] = [];
  private turnChecked = false;
  private turnAvailable = false;
  private usingTurnConfig = false;
  private stage: "idle" | "direct" | "ice-restart" | "turn-fallback" | "connected" | "failed" = "idle";

  private connectWatchdog: ReturnType<typeof setTimeout> | null = null;
  private disconnectGraceTimer: ReturnType<typeof setTimeout> | null = null;
  private statsInterval: ReturnType<typeof setInterval> | null = null;
  private pingInterval: ReturnType<typeof setInterval> | null = null;

  private readonly natAnalyzer = new NatAnalyzer();
  private unsubSignalling: (() => void) | null = null;
  private destroyed = false;
  private peerOnline = false;
  private lastControlActivityAt = 0;
  private reconnectProbeTimer: ReturnType<typeof setTimeout> | null = null;

  private lastTurnStatsBytes = 0;
  private diagnostics: ConnectivityDiagnostics;

  constructor(params: {
    roomId: string;
    joinToken: string;
    role: PeerRole;
    signalling: SignallingClient;
    logger: DiagnosticLogger;
    callbacks: ConnectionManagerCallbacks;
    allowTurnFallback?: boolean;
    lowWaterThresholdBytes?: number;
  }) {
    this.roomId = params.roomId;
    this.joinToken = params.joinToken;
    this.role = params.role;
    // Perfect Negotiation: guest is polite, host is impolite
    this.polite = params.role === "guest";
    this.signalling = params.signalling;
    this.logger = params.logger;
    this.callbacks = params.callbacks;
    this.allowTurnFallback = params.allowTurnFallback ?? true;
    this.lowWaterThresholdBytes =
      params.lowWaterThresholdBytes ?? 512 * 1024;

    this.diagnostics = {
      iceConnectionState: "new",
      iceGatheringState: "new",
      peerConnectionState: "new",
      signallingStatus: this.signalling.getStatus(),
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
      pathExplanation: "Waiting for peer to join room.",
    };

    this.unsubSignalling = this.signalling.onMessage((msg) => {
      void this.handleSignallingMessage(msg);
    });
  }

  getDiagnostics(): ConnectivityDiagnostics {
    return this.diagnostics;
  }

  getDataChannel(): RTCDataChannel | null {
    return this.dataChannel;
  }

  getControlChannel(): RTCDataChannel | null {
    return this.controlChannel;
  }

  setAllowTurnFallback(allowed: boolean): void {
    this.allowTurnFallback = allowed;
  }

  setLowWaterThreshold(bytes: number): void {
    this.lowWaterThresholdBytes = bytes;
    if (this.dataChannel) {
      this.dataChannel.bufferedAmountLowThreshold = bytes;
    }
  }

  updateTransferTelemetry(partial: Partial<ConnectivityDiagnostics>): void {
    this.diagnostics = { ...this.diagnostics, ...partial };
    this.callbacks.onDiagnosticsUpdate(this.diagnostics);
  }

  setSignallingStatus(status: ConnectivityDiagnostics["signallingStatus"]): void {
    this.diagnostics = { ...this.diagnostics, signallingStatus: status };
    this.callbacks.onDiagnosticsUpdate(this.diagnostics);
  }

  onPeerPresent(peerOnline: boolean, isReconnection = false): void {
    this.peerOnline = peerOnline;
    if (!peerOnline) {
      this.callbacks.onStatusChange(
        this.role === "host" ? "Waiting for recipient" : "Reconnecting"
      );
      return;
    }

    if (
      !this.pc ||
      this.pc.connectionState === "closed" ||
      this.pc.connectionState === "failed"
    ) {
      if (isReconnection && this.role === "host") {
        this.signalling.sendSignal({
          roomId: this.roomId,
          kind: "bye",
        });
      }
      this.startConnectionSequence(false);
      return;
    }

    if (isReconnection) {
      // Peer reconnected to signalling (either Wi-Fi recovery or full tab reload).
      if (this.controlChannel?.readyState === "open") {
        const probeStartedAt = Date.now();
        try {
          this.controlChannel.send(
            JSON.stringify({
              type: "ping",
              id: `reconn-${probeStartedAt}`,
              sentAt: performance.now(),
            })
          );
        } catch {
          // fall through to rebuild
        }
        if (this.reconnectProbeTimer) clearTimeout(this.reconnectProbeTimer);
        this.reconnectProbeTimer = setTimeout(() => {
          this.reconnectProbeTimer = null;
          if (
            !this.destroyed &&
            this.peerOnline &&
            this.lastControlActivityAt < probeStartedAt
          ) {
            this.logger.log(
              "info",
              "webrtc",
              "Peer reloaded or lost DataChannel; renegotiating fresh connection"
            );
            if (this.role === "host") {
              this.signalling.sendSignal({
                roomId: this.roomId,
                kind: "bye",
              });
              this.startConnectionSequence(false);
            }
          }
        }, 1000);
        return;
      }

      // Channel is not open: reset cleanly so fresh reload pairs renegotiate immediately
      if (this.role === "host") {
        this.signalling.sendSignal({
          roomId: this.roomId,
          kind: "bye",
        });
      }
      this.startConnectionSequence(false);
      return;
    }

    if (
      this.pc.iceConnectionState === "disconnected" ||
      this.pc.iceConnectionState === "failed"
    ) {
      this.triggerIceRestart("Peer reconnected to signalling");
    }
  }

  startConnectionSequence(forceTurn = false): void {
    if (this.destroyed || !this.peerOnline) return;
    this.clearTimers();
    this.closePeerConnectionOnly();

    this.natAnalyzer.reset();
    this.pendingRemoteCandidates = [];
    this.makingOffer = false;
    this.ignoreOffer = false;
    this.isSettingRemoteAnswerPending = false;

    const iceServers: RTCIceServer[] = forceTurn
      ? [...getStunIceServers(), ...this.turnIceServers]
      : getStunIceServers();

    this.usingTurnConfig = forceTurn && this.turnIceServers.length > 0;
    this.stage = this.usingTurnConfig ? "turn-fallback" : "direct";

    this.callbacks.onStatusChange(
      this.usingTurnConfig ? "Connecting" : "Establishing direct connection"
    );

    this.logger.log("info", "webrtc", "Creating RTCPeerConnection", {
      role: this.role,
      stage: this.stage,
      iceServerCount: iceServers.length,
    });

    const pc = new RTCPeerConnection({
      iceServers,
      iceCandidatePoolSize: 2,
    });
    this.pc = pc;

    this.attachPeerConnectionHandlers(pc);

    if (this.role === "host") {
      const control = pc.createDataChannel("droplink-control", {
        ordered: true,
      });
      const data = pc.createDataChannel("droplink-data", {
        ordered: true,
      });
      this.attachControlChannel(control);
      this.attachDataChannel(data);
    }

    this.startWatchdog(
      this.usingTurnConfig ? ICE_RESTART_TIMEOUT_MS : DIRECT_CONNECT_TIMEOUT_MS
    );
    this.startStatsPolling();
  }

  private attachPeerConnectionHandlers(pc: RTCPeerConnection): void {
    pc.onnegotiationneeded = async () => {
      if (this.pc !== pc || this.destroyed) return;
      try {
        this.makingOffer = true;
        await pc.setLocalDescription();
        if (pc.localDescription) {
          this.logger.log("info", "webrtc", "Sending SDP offer", {
            iceRestart: this.stage === "ice-restart",
          });
          this.signalling.sendSignal({
            roomId: this.roomId,
            kind: "offer",
            sdp: {
              type: pc.localDescription.type,
              sdp: pc.localDescription.sdp,
            },
          });
        }
      } catch (err) {
        this.logger.log("error", "webrtc", "onnegotiationneeded error", {
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        this.makingOffer = false;
      }
    };

    pc.onicecandidate = (ev) => {
      if (this.pc !== pc || this.destroyed) return;
      if (ev.candidate) {
        if (ev.candidate.candidate) {
          const parsed = this.natAnalyzer.observeCandidate(ev.candidate.candidate);
          const nat = this.natAnalyzer.getSummary();
          this.updateTransferTelemetry({ natTypeHint: nat.natTypeHint });
          this.logger.log(
            "info",
            "webrtc",
            `Gathered ICE ${parsed.type} (${parsed.protocol})`,
            { address: parsed.address, port: parsed.port }
          );
        }
        this.signalling.sendSignal({
          roomId: this.roomId,
          kind: "ice-candidate",
          candidate: {
            candidate: ev.candidate.candidate,
            sdpMid: ev.candidate.sdpMid,
            sdpMLineIndex: ev.candidate.sdpMLineIndex,
            usernameFragment: ev.candidate.usernameFragment,
          },
        });
      } else {
        this.signalling.sendSignal({
          roomId: this.roomId,
          kind: "ice-candidate",
          candidate: null,
        });
      }
    };

    pc.onicegatheringstatechange = () => {
      if (this.pc !== pc) return;
      this.updateTransferTelemetry({ iceGatheringState: pc.iceGatheringState });
    };

    pc.oniceconnectionstatechange = () => {
      if (this.pc !== pc || this.destroyed) return;
      const state = pc.iceConnectionState;
      this.updateTransferTelemetry({ iceConnectionState: state });
      this.logger.log("info", "webrtc", `ICE connection state -> ${state}`, {
        stage: this.stage,
      });

      if (state === "connected" || state === "completed") {
        this.clearWatchdog();
        this.clearDisconnectGrace();
        this.stage = "connected";
        void this.refreshStats();
      } else if (state === "disconnected") {
        this.callbacks.onStatusChange("Reconnecting");
        this.clearDisconnectGrace();
        this.disconnectGraceTimer = setTimeout(() => {
          if (
            this.pc === pc &&
            (pc.iceConnectionState === "disconnected" ||
              pc.iceConnectionState === "failed")
          ) {
            this.handleConnectivityFailure("ICE disconnected past grace window");
          }
        }, DISCONNECTED_GRACE_MS);
      } else if (state === "failed") {
        this.clearWatchdog();
        this.handleConnectivityFailure("ICE connectivity checks failed");
      }
    };

    pc.onconnectionstatechange = () => {
      if (this.pc !== pc || this.destroyed) return;
      this.updateTransferTelemetry({
        peerConnectionState: pc.connectionState,
      });
      if (pc.connectionState === "failed") {
        this.handleConnectivityFailure("PeerConnection failed");
      }
    };

    pc.ondatachannel = (ev) => {
      if (this.pc !== pc || this.destroyed) return;
      const ch = ev.channel;
      if (ch.label === "droplink-control") {
        this.attachControlChannel(ch);
      } else if (ch.label === "droplink-data") {
        this.attachDataChannel(ch);
      }
    };
  }

  private attachControlChannel(ch: RTCDataChannel): void {
    this.controlChannel = ch;
    ch.onopen = () => {
      this.logger.log("info", "webrtc", "Control DataChannel open");
      this.updateTransferTelemetry({ controlChannelState: ch.readyState });
      this.maybeNotifyChannelsReady();
      this.startDcPing();
    };
    ch.onclose = () => {
      this.stopDcPing();
      this.updateTransferTelemetry({ controlChannelState: ch.readyState });
      this.callbacks.onDataChannelsClosed("Control channel closed");
    };
    ch.onerror = () => {
      this.logger.log("warn", "webrtc", "Control DataChannel error");
    };
    ch.onmessage = (ev) => {
      this.lastControlActivityAt = Date.now();
      if (typeof ev.data === "string") {
        this.callbacks.onControlMessage(ev.data);
      }
    };
  }

  private attachDataChannel(ch: RTCDataChannel): void {
    this.dataChannel = ch;
    ch.binaryType = "arraybuffer";
    ch.bufferedAmountLowThreshold = this.lowWaterThresholdBytes;

    ch.onopen = () => {
      this.logger.log("info", "webrtc", "Data DataChannel open", {
        maxMessageSize: this.pc?.sctp?.maxMessageSize ?? null,
      });
      this.updateTransferTelemetry({
        dataChannelState: ch.readyState,
        sctpMaxMessageSize: this.pc?.sctp?.maxMessageSize ?? 262144,
      });
      this.maybeNotifyChannelsReady();
    };
    ch.onclose = () => {
      this.updateTransferTelemetry({ dataChannelState: ch.readyState });
      this.callbacks.onDataChannelsClosed("Data channel closed");
    };
    ch.onerror = () => {
      this.logger.log("warn", "webrtc", "Data DataChannel error");
    };
    ch.onbufferedamountlow = () => {
      this.callbacks.onDataBufferedAmountLow();
    };
    ch.onmessage = (ev) => {
      if (ev.data instanceof ArrayBuffer) {
        this.callbacks.onBinaryData(ev.data);
      } else if (ev.data instanceof Blob) {
        void ev.data.arrayBuffer().then((buf) => this.callbacks.onBinaryData(buf));
      }
    };
  }

  private maybeNotifyChannelsReady(): void {
    if (
      this.controlChannel?.readyState === "open" &&
      this.dataChannel?.readyState === "open"
    ) {
      this.clearWatchdog();
      this.stage = "connected";
      const maxMsg = this.pc?.sctp?.maxMessageSize ?? 262144;
      void this.refreshStats().then(() => {
        if (this.controlChannel && this.dataChannel) {
          this.callbacks.onStatusChange(
            this.diagnostics.turnActive
              ? "TURN relay active"
              : "Direct connection established"
          );
          this.callbacks.onDataChannelsOpen(
            this.controlChannel,
            this.dataChannel,
            maxMsg
          );
        }
      });
    }
  }

  private async handleSignallingMessage(
    msg: ServerSignallingMessage
  ): Promise<void> {
    if (this.destroyed) return;
    if (msg.type !== "signal" || msg.roomId !== this.roomId) return;

    const pc = this.pc;
    if (!pc) {
      // Peer sent offer before local PC spun up: spin up direct PC immediately
      if (msg.kind === "offer") {
        this.peerOnline = true;
        this.startConnectionSequence(false);
      } else {
        return;
      }
    }

    const activePc = this.pc;
    if (!activePc) return;

    if (msg.kind === "offer" || msg.kind === "answer") {
      if (!msg.sdp) return;
      const description: RTCSessionDescriptionInit = {
        type: msg.sdp.type,
        sdp: msg.sdp.sdp,
      };

      const readyForOffer =
        !this.makingOffer &&
        (activePc.signalingState === "stable" ||
          this.isSettingRemoteAnswerPending);
      const offerCollision = description.type === "offer" && !readyForOffer;

      this.ignoreOffer = !this.polite && offerCollision;
      if (this.ignoreOffer) {
        this.logger.log("debug", "webrtc", "Ignoring colliding offer (impolite)");
        return;
      }

      try {
        this.logger.log("info", "webrtc", `Received SDP ${description.type}`);
        this.isSettingRemoteAnswerPending = description.type === "answer";
        await activePc.setRemoteDescription(description);
        this.isSettingRemoteAnswerPending = false;

        await this.flushPendingCandidates(activePc);

        if (description.type === "offer") {
          await activePc.setLocalDescription();
          if (activePc.localDescription) {
            this.logger.log("info", "webrtc", "Sending SDP answer");
            this.signalling.sendSignal({
              roomId: this.roomId,
              kind: "answer",
              sdp: {
                type: activePc.localDescription.type,
                sdp: activePc.localDescription.sdp,
              },
            });
          }
        }
      } catch (err) {
        this.isSettingRemoteAnswerPending = false;
        this.logger.log("error", "webrtc", "SDP negotiation error", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    } else if (msg.kind === "ice-candidate") {
      if (msg.candidate === undefined) return;
      if (msg.candidate === null) {
        if (activePc.remoteDescription) {
          try {
            await activePc.addIceCandidate(null);
          } catch {
            // ignore end-of-candidates error in some browsers
          }
        }
        return;
      }
      const candInit: RTCIceCandidateInit = {
        candidate: msg.candidate.candidate,
        sdpMid: msg.candidate.sdpMid ?? undefined,
        sdpMLineIndex: msg.candidate.sdpMLineIndex ?? undefined,
        usernameFragment: msg.candidate.usernameFragment ?? undefined,
      };
      if (!activePc.remoteDescription) {
        this.pendingRemoteCandidates.push(candInit);
        return;
      }
      try {
        await activePc.addIceCandidate(candInit);
      } catch (err) {
        if (!this.ignoreOffer) {
          this.logger.log("warn", "webrtc", "Failed to add ICE candidate", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    } else if (msg.kind === "bye") {
      this.logger.log("info", "webrtc", "Remote peer reset PeerConnection for reconnect");
      this.startConnectionSequence(false);
    } else if (msg.kind === "ice-restart") {
      this.logger.log("info", "webrtc", "Remote peer requested TURN/PC rebuild");
      if (this.allowTurnFallback) {
        await this.ensureTurnCredentials();
      }
      const useTurn = this.turnAvailable && this.turnIceServers.length > 0;
      this.startConnectionSequence(useTurn);
    }
  }

  private async flushPendingCandidates(pc: RTCPeerConnection): Promise<void> {
    const queue = this.pendingRemoteCandidates.splice(
      0,
      this.pendingRemoteCandidates.length
    );
    for (const c of queue) {
      try {
        await pc.addIceCandidate(c);
      } catch {
        // ignore stale candidate
      }
    }
  }

  private startWatchdog(timeoutMs: number): void {
    this.clearWatchdog();
    this.connectWatchdog = setTimeout(() => {
      if (this.destroyed || this.stage === "connected") return;
      this.handleConnectivityFailure(
        `Connection attempt timed out after ${Math.round(timeoutMs / 1000)}s`
      );
    }, timeoutMs);
  }

  private clearWatchdog(): void {
    if (this.connectWatchdog) {
      clearTimeout(this.connectWatchdog);
      this.connectWatchdog = null;
    }
  }

  private clearDisconnectGrace(): void {
    if (this.disconnectGraceTimer) {
      clearTimeout(this.disconnectGraceTimer);
      this.disconnectGraceTimer = null;
    }
  }

  triggerIceRestart(reason = "Manual ICE restart"): void {
    const pc = this.pc;
    if (!pc || this.destroyed || !this.peerOnline) {
      this.startConnectionSequence(false);
      return;
    }

    this.stage = "ice-restart";
    this.callbacks.onStatusChange("Reconnecting");
    const nextRestartCount = this.diagnostics.iceRestartCount + 1;
    const nextReconnectAttempts = this.diagnostics.reconnectAttempts + 1;
    this.updateTransferTelemetry({
      iceRestartCount: nextRestartCount,
      reconnectAttempts: nextReconnectAttempts,
    });
    this.logger.log("info", "webrtc", `Triggering ICE restart: ${reason}`);

    pc.restartIce();
    this.startWatchdog(ICE_RESTART_TIMEOUT_MS);
  }

  private async ensureTurnCredentials(): Promise<boolean> {
    if (this.turnChecked) return this.turnAvailable;
    this.turnChecked = true;

    try {
      const fromWs = await this.signalling.requestTurnCredentials(this.roomId);
      if (fromWs.relayAvailable && fromWs.iceServers.length > 0) {
        this.turnIceServers = fromWs.iceServers;
        this.turnAvailable = true;
        this.updateTransferTelemetry({ turnAvailable: true });
        return true;
      }
    } catch {
      // Fallback to Next.js API route
    }

    const fromApi = await fetchShortLivedTurnFromApi({
      roomId: this.roomId,
      joinToken: this.joinToken,
    });
    if (fromApi.relayAvailable && fromApi.iceServers.length > 0) {
      this.turnIceServers = fromApi.iceServers;
      this.turnAvailable = true;
      this.updateTransferTelemetry({ turnAvailable: true });
      return true;
    }

    this.turnAvailable = false;
    this.updateTransferTelemetry({ turnAvailable: false });
    return false;
  }

  private async handleConnectivityFailure(reason: string): Promise<void> {
    if (this.destroyed || !this.peerOnline) return;
    this.logger.log("warn", "webrtc", `Connectivity failure in stage ${this.stage}`, {
      reason,
      natTypeHint: this.diagnostics.natTypeHint,
    });

    // Step 1 -> Step 2: Try ICE restart on direct STUN path first
    if (this.stage === "direct") {
      this.triggerIceRestart(reason);
      return;
    }

    // Step 2 -> Step 3: Attempt TURN relay fallback if enabled and available
    if (this.stage === "ice-restart" && this.allowTurnFallback) {
      const hasTurn = await this.ensureTurnCredentials();
      if (hasTurn && this.turnIceServers.length > 0) {
        this.logger.log(
          "info",
          "webrtc",
          "Direct P2P failed; escalating to TURN relay fallback"
        );
        this.updateTransferTelemetry({
          reconnectAttempts: this.diagnostics.reconnectAttempts + 1,
        });
        this.signalling.sendSignal({
          roomId: this.roomId,
          kind: "ice-restart",
        });
        this.startConnectionSequence(true);
        return;
      }
    }

    // All stages exhausted: provide clear actionable diagnosis
    this.stage = "failed";
    const natHint =
      this.diagnostics.natTypeHint === "symmetric-suspected"
        ? "Symmetric NAT was detected on your residential network, which blocks direct STUN hole-punching between peers."
        : "UDP/STUN peer-to-peer packets could not traverse both routers or firewalls.";
    const turnNote = this.allowTurnFallback
      ? "No TURN relay server is configured (set TURN_URLS and TURN_SHARED_SECRET on the backend for relay fallback)."
      : "TURN fallback is currently disabled in settings.";

    const actionableError = `Direct peer-to-peer connection failed (${reason}). ${natHint} ${turnNote}`;
    this.updateTransferTelemetry({
      lastError: actionableError,
      pathExplanation: actionableError,
    });
    this.callbacks.onStatusChange("Failed");
  }

  private startStatsPolling(): void {
    this.stopStatsPolling();
    this.statsInterval = setInterval(() => {
      void this.refreshStats();
    }, 1000);
  }

  private stopStatsPolling(): void {
    if (this.statsInterval) {
      clearInterval(this.statsInterval);
      this.statsInterval = null;
    }
  }

  private startDcPing(): void {
    this.stopDcPing();
    this.pingInterval = setInterval(() => {
      if (this.controlChannel?.readyState === "open") {
        this.controlChannel.send(
          JSON.stringify({
            type: "ping",
            id: `${Date.now()}`,
            sentAt: performance.now(),
          })
        );
      }
    }, 3000);
  }

  private stopDcPing(): void {
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
  }

  async refreshStats(): Promise<void> {
    const pc = this.pc;
    if (!pc || this.destroyed) return;
    try {
      const snap = await collectPeerStats(pc);
      const totalPairBytes = snap.bytesSent + snap.bytesReceived;
      let turnBytesTransferred = this.diagnostics.turnBytesTransferred;
      if (snap.turnActive) {
        if (totalPairBytes >= this.lastTurnStatsBytes) {
          turnBytesTransferred += totalPairBytes - this.lastTurnStatsBytes;
        }
        this.lastTurnStatsBytes = totalPairBytes;
      } else {
        this.lastTurnStatsBytes = 0;
      }

      this.updateTransferTelemetry({
        iceConnectionState: pc.iceConnectionState,
        iceGatheringState: pc.iceGatheringState,
        peerConnectionState: pc.connectionState,
        controlChannelState: this.controlChannel?.readyState ?? "closed",
        dataChannelState: this.dataChannel?.readyState ?? "closed",
        dataChannelBufferedAmount: this.dataChannel?.bufferedAmount ?? 0,
        sctpMaxMessageSize: pc.sctp?.maxMessageSize ?? this.diagnostics.sctpMaxMessageSize,
        connectionType: snap.connectionType,
        selectedCandidatePair: snap.selectedCandidatePair,
        rttMs: snap.rttMs,
        turnActive: snap.turnActive,
        turnBytesTransferred,
        pathExplanation: snap.pathExplanation,
      });
    } catch {
      // getStats can throw if pc just closed
    }
  }

  private clearTimers(): void {
    this.clearWatchdog();
    this.clearDisconnectGrace();
    this.stopStatsPolling();
    this.stopDcPing();
    if (this.reconnectProbeTimer) {
      clearTimeout(this.reconnectProbeTimer);
      this.reconnectProbeTimer = null;
    }
  }

  private closePeerConnectionOnly(): void {
    try {
      this.controlChannel?.close();
    } catch {
      // ignore
    }
    try {
      this.dataChannel?.close();
    } catch {
      // ignore
    }
    try {
      this.pc?.close();
    } catch {
      // ignore
    }
    this.controlChannel = null;
    this.dataChannel = null;
    this.pc = null;
  }

  destroy(): void {
    this.destroyed = true;
    this.clearTimers();
    this.closePeerConnectionOnly();
    this.unsubSignalling?.();
    this.unsubSignalling = null;
  }
}
