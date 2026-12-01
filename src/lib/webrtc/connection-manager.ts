import { fetchShortLivedTurnFromApi } from "../crypto/turn-auth";
import type {
  PeerDescriptor,
  PeerRole,
  ServerSignallingMessage,
} from "../protocol/signalling-types";
import type { SignallingClient } from "../signalling/client";
import type {
  ConnectivityDiagnostics,
  DropLinkStatus,
} from "../types/droplink";
import type { DiagnosticLogger } from "../utils/logger";
import { getStunIceServers, NatAnalyzer } from "./ice-config";
import { collectPeerStats } from "./stats-monitor";

export interface PeerConnectionSnapshot {
  peerId: string;
  name: string;
  role: PeerRole;
  online: boolean;
  status: DropLinkStatus;
  channelsOpen: boolean;
  diagnostics: ConnectivityDiagnostics;
}

export interface ConnectionManagerCallbacks {
  onStatusChange: (status: DropLinkStatus) => void;
  onDiagnosticsUpdate: (diag: ConnectivityDiagnostics) => void;
  onPeersSnapshot?: (peers: PeerConnectionSnapshot[]) => void;
  onDataChannelsOpen: (
    peerId: string,
    peerName: string,
    control: RTCDataChannel,
    data: RTCDataChannel,
    maxMessageSize: number
  ) => void;
  onDataChannelsClosed: (peerId: string, reason: string) => void;
  onControlMessage: (peerId: string, raw: string) => void;
  onBinaryData: (peerId: string, buffer: ArrayBuffer) => void;
  onDataBufferedAmountLow: (peerId: string) => void;
}

const DIRECT_CONNECT_TIMEOUT_MS = 12_000;
const ICE_RESTART_TIMEOUT_MS = 10_000;
const DISCONNECTED_GRACE_MS = 5_000;

function createBaseDiagnostics(
  signallingStatus: ConnectivityDiagnostics["signallingStatus"],
  pathExplanation = "Waiting for peer to join room."
): ConnectivityDiagnostics {
  return {
    iceConnectionState: "new",
    iceGatheringState: "new",
    peerConnectionState: "new",
    signallingStatus,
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
    pathExplanation,
  };
}

class PeerLink {
  readonly peer: PeerDescriptor;
  readonly isInitiator: boolean;
  readonly polite: boolean;

  private readonly manager: WebRTCConnectionManager;
  private pc: RTCPeerConnection | null = null;
  private controlChannel: RTCDataChannel | null = null;
  private dataChannel: RTCDataChannel | null = null;

  private makingOffer = false;
  private ignoreOffer = false;
  private isSettingRemoteAnswerPending = false;
  private pendingRemoteCandidates: RTCIceCandidateInit[] = [];
  private signalQueue: Promise<void> = Promise.resolve();

  private usingTurnConfig = false;
  private stage:
    | "idle"
    | "direct"
    | "ice-restart"
    | "turn-fallback"
    | "connected"
    | "failed" = "idle";
  private status: DropLinkStatus = "Connecting";
  private peerOnline = false;
  private lastControlActivityAt = 0;
  private lastTurnStatsBytes = 0;

  private connectWatchdog: ReturnType<typeof setTimeout> | null = null;
  private disconnectGraceTimer: ReturnType<typeof setTimeout> | null = null;
  private statsInterval: ReturnType<typeof setInterval> | null = null;
  private pingInterval: ReturnType<typeof setInterval> | null = null;
  private reconnectProbeTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly natAnalyzer = new NatAnalyzer();
  private destroyed = false;
  private diagnostics: ConnectivityDiagnostics;

  constructor(
    manager: WebRTCConnectionManager,
    peer: PeerDescriptor,
    isInitiator: boolean
  ) {
    this.manager = manager;
    this.peer = { ...peer };
    this.isInitiator = isInitiator;
    this.polite = !isInitiator;
    this.peerOnline = peer.connected;
    this.diagnostics = createBaseDiagnostics(
      manager.getSignallingStatus(),
      `Connecting to ${peer.name}...`
    );
  }

  getPeerSnapshot(): PeerConnectionSnapshot {
    return {
      peerId: this.peer.peerId,
      name: this.peer.name,
      role: this.peer.role,
      online: this.peerOnline,
      status: this.status,
      channelsOpen:
        this.controlChannel?.readyState === "open" &&
        this.dataChannel?.readyState === "open",
      diagnostics: { ...this.diagnostics },
    };
  }

  getStage() {
    return this.stage;
  }

  getStatus(): DropLinkStatus {
    return this.status;
  }

  getDiagnostics(): ConnectivityDiagnostics {
    return this.diagnostics;
  }

  areChannelsOpen(): boolean {
    return (
      this.controlChannel?.readyState === "open" &&
      this.dataChannel?.readyState === "open"
    );
  }

  setLowWaterThreshold(bytes: number): void {
    if (this.dataChannel) {
      this.dataChannel.bufferedAmountLowThreshold = bytes;
    }
  }

  setSignallingStatus(status: ConnectivityDiagnostics["signallingStatus"]): void {
    this.diagnostics = { ...this.diagnostics, signallingStatus: status };
  }

  updateName(name: string): void {
    this.peer.name = name;
  }

  updateDiagnostics(partial: Partial<ConnectivityDiagnostics>): void {
    this.diagnostics = { ...this.diagnostics, ...partial };
    this.manager.emitAggregateState();
  }

  onPeerPresent(peerOnline: boolean, isReconnection = false): void {
    this.peerOnline = peerOnline;
    this.peer.connected = peerOnline;

    if (!peerOnline) {
      this.status = "Reconnecting";
      this.manager.emitAggregateState();
      return;
    }

    if (
      !this.pc ||
      this.pc.connectionState === "closed" ||
      this.pc.connectionState === "failed" ||
      this.stage === "failed"
    ) {
      if (isReconnection && this.isInitiator) {
        this.manager.sendSignal({
          toPeerId: this.peer.peerId,
          kind: "bye",
        });
      }
      this.startConnectionSequence(false);
      return;
    }

    if (isReconnection) {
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
          // fall through
        }
        if (this.reconnectProbeTimer) clearTimeout(this.reconnectProbeTimer);
        this.reconnectProbeTimer = setTimeout(() => {
          this.reconnectProbeTimer = null;
          if (
            !this.destroyed &&
            this.peerOnline &&
            this.lastControlActivityAt < probeStartedAt
          ) {
            this.manager.logger.log(
              "info",
              "webrtc",
              `Peer ${this.peer.name} reloaded or lost DataChannel; renegotiating`,
              { peerId: this.peer.peerId }
            );
            if (this.isInitiator) {
              this.manager.sendSignal({
                toPeerId: this.peer.peerId,
                kind: "bye",
              });
              this.startConnectionSequence(false);
            }
          }
        }, 1000);
        return;
      }

      if (this.isInitiator) {
        this.manager.sendSignal({
          toPeerId: this.peer.peerId,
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

    const turnServers = this.manager.getCachedTurnServers();
    const iceServers: RTCIceServer[] = forceTurn
      ? [...getStunIceServers(), ...turnServers]
      : getStunIceServers();

    this.usingTurnConfig = forceTurn && turnServers.length > 0;
    this.stage = this.usingTurnConfig ? "turn-fallback" : "direct";
    this.status = this.usingTurnConfig
      ? "Connecting"
      : "Establishing direct connection";

    this.diagnostics = {
      ...this.diagnostics,
      lastError: null,
      pathExplanation: this.usingTurnConfig
        ? `Establishing TURN relay link to ${this.peer.name}...`
        : `Establishing direct P2P link to ${this.peer.name}...`,
    };
    this.manager.emitAggregateState();

    this.manager.logger.log("info", "webrtc", "Creating RTCPeerConnection", {
      peerId: this.peer.peerId,
      peerName: this.peer.name,
      isInitiator: this.isInitiator,
      stage: this.stage,
      iceServerCount: iceServers.length,
    });

    const pc = new RTCPeerConnection({
      iceServers,
    });
    this.pc = pc;

    this.attachPeerConnectionHandlers(pc);

    if (this.isInitiator) {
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

  enqueueSignal(
    msg: Extract<ServerSignallingMessage, { type: "signal" }>
  ): void {
    this.signalQueue = this.signalQueue
      .then(() => this.handleSignallingMessage(msg))
      .catch((err) => {
        this.manager.logger.log("error", "webrtc", "Signalling queue error", {
          peerId: this.peer.peerId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }

  private async handleSignallingMessage(
    msg: Extract<ServerSignallingMessage, { type: "signal" }>
  ): Promise<void> {
    if (this.destroyed) return;

    if (!this.pc) {
      if (msg.kind === "offer") {
        this.peerOnline = true;
        this.peer.connected = true;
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
        this.manager.logger.log(
          "debug",
          "webrtc",
          "Ignoring colliding offer (impolite)",
          { peerId: this.peer.peerId }
        );
        return;
      }

      try {
        this.manager.logger.log(
          "info",
          "webrtc",
          `Received SDP ${description.type}`,
          { peerId: this.peer.peerId }
        );
        this.isSettingRemoteAnswerPending = description.type === "answer";
        await activePc.setRemoteDescription(description);
        this.isSettingRemoteAnswerPending = false;

        await this.flushPendingCandidates(activePc);

        if (description.type === "offer") {
          await activePc.setLocalDescription();
          if (activePc.localDescription) {
            this.manager.logger.log("info", "webrtc", "Sending SDP answer", {
              peerId: this.peer.peerId,
            });
            this.manager.sendSignal({
              toPeerId: this.peer.peerId,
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
        this.manager.logger.log("error", "webrtc", "SDP negotiation error", {
          peerId: this.peer.peerId,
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
            // ignore end-of-candidates error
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
          this.manager.logger.log("warn", "webrtc", "Failed to add ICE candidate", {
            peerId: this.peer.peerId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    } else if (msg.kind === "bye") {
      if (
        !this.isInitiator &&
        this.pc &&
        !this.pc.localDescription &&
        !this.pc.remoteDescription &&
        this.pc.signalingState === "stable"
      ) {
        this.manager.logger.log(
          "debug",
          "webrtc",
          "Skipping redundant PeerConnection reset on fresh link",
          { peerId: this.peer.peerId }
        );
        return;
      }
      this.manager.logger.log(
        "info",
        "webrtc",
        "Remote peer reset PeerConnection for reconnect",
        { peerId: this.peer.peerId }
      );
      this.startConnectionSequence(false);
    } else if (msg.kind === "ice-restart") {
      this.manager.logger.log(
        "info",
        "webrtc",
        "Remote peer requested TURN/PC rebuild",
        { peerId: this.peer.peerId }
      );
      if (this.manager.getAllowTurnFallback()) {
        await this.manager.ensureTurnCredentials();
      }
      const useTurn =
        this.manager.isTurnAvailable() &&
        this.manager.getCachedTurnServers().length > 0;
      this.startConnectionSequence(useTurn);
    }
  }

  private attachPeerConnectionHandlers(pc: RTCPeerConnection): void {
    pc.onnegotiationneeded = async () => {
      if (this.pc !== pc || this.destroyed) return;
      try {
        this.makingOffer = true;
        await pc.setLocalDescription();
        if (pc.localDescription) {
          this.manager.logger.log("info", "webrtc", "Sending SDP offer", {
            peerId: this.peer.peerId,
            iceRestart: this.stage === "ice-restart",
          });
          this.manager.sendSignal({
            toPeerId: this.peer.peerId,
            kind: "offer",
            sdp: {
              type: pc.localDescription.type,
              sdp: pc.localDescription.sdp,
            },
          });
        }
      } catch (err) {
        this.manager.logger.log("error", "webrtc", "onnegotiationneeded error", {
          peerId: this.peer.peerId,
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
          const parsed = this.natAnalyzer.observeCandidate(
            ev.candidate.candidate
          );
          const nat = this.natAnalyzer.getSummary();
          this.updateDiagnostics({ natTypeHint: nat.natTypeHint });
          this.manager.logger.log(
            "info",
            "webrtc",
            `Gathered ICE ${parsed.type} (${parsed.protocol})`,
            {
              peerId: this.peer.peerId,
              address: parsed.address,
              port: parsed.port,
            }
          );
        }
        this.manager.sendSignal({
          toPeerId: this.peer.peerId,
          kind: "ice-candidate",
          candidate: {
            candidate: ev.candidate.candidate,
            sdpMid: ev.candidate.sdpMid,
            sdpMLineIndex: ev.candidate.sdpMLineIndex,
            usernameFragment: ev.candidate.usernameFragment,
          },
        });
      } else {
        this.manager.sendSignal({
          toPeerId: this.peer.peerId,
          kind: "ice-candidate",
          candidate: null,
        });
      }
    };

    pc.onicegatheringstatechange = () => {
      if (this.pc !== pc) return;
      this.updateDiagnostics({ iceGatheringState: pc.iceGatheringState });
    };

    pc.oniceconnectionstatechange = () => {
      if (this.pc !== pc || this.destroyed) return;
      const state = pc.iceConnectionState;
      this.updateDiagnostics({ iceConnectionState: state });
      this.manager.logger.log("info", "webrtc", `ICE connection state -> ${state}`, {
        peerId: this.peer.peerId,
        stage: this.stage,
      });

      if (state === "connected" || state === "completed") {
        this.clearWatchdog();
        this.clearDisconnectGrace();
        this.stage = "connected";
        void this.refreshStats();
      } else if (state === "disconnected") {
        this.status = "Reconnecting";
        this.manager.emitAggregateState();
        this.clearDisconnectGrace();
        this.disconnectGraceTimer = setTimeout(() => {
          if (
            this.pc === pc &&
            (pc.iceConnectionState === "disconnected" ||
              pc.iceConnectionState === "failed")
          ) {
            void this.handleConnectivityFailure(
              "ICE disconnected past grace window"
            );
          }
        }, DISCONNECTED_GRACE_MS);
      } else if (state === "failed") {
        this.clearWatchdog();
        void this.handleConnectivityFailure("ICE connectivity checks failed");
      }
    };

    pc.onconnectionstatechange = () => {
      if (this.pc !== pc || this.destroyed) return;
      this.updateDiagnostics({ peerConnectionState: pc.connectionState });
      if (pc.connectionState === "failed") {
        void this.handleConnectivityFailure("PeerConnection failed");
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
      this.manager.logger.log("info", "webrtc", "Control DataChannel open", {
        peerId: this.peer.peerId,
      });
      this.updateDiagnostics({ controlChannelState: ch.readyState });
      this.maybeNotifyChannelsReady();
      this.startDcPing();
    };
    ch.onclose = () => {
      this.stopDcPing();
      this.updateDiagnostics({ controlChannelState: ch.readyState });
      this.manager.callbacks.onDataChannelsClosed(
        this.peer.peerId,
        "Control channel closed"
      );
    };
    ch.onerror = () => {
      this.manager.logger.log("warn", "webrtc", "Control DataChannel error", {
        peerId: this.peer.peerId,
      });
    };
    ch.onmessage = (ev) => {
      this.lastControlActivityAt = Date.now();
      if (typeof ev.data === "string") {
        this.manager.callbacks.onControlMessage(this.peer.peerId, ev.data);
      }
    };
  }

  private attachDataChannel(ch: RTCDataChannel): void {
    this.dataChannel = ch;
    ch.binaryType = "arraybuffer";
    ch.bufferedAmountLowThreshold = this.manager.getLowWaterThreshold();

    ch.onopen = () => {
      this.manager.logger.log("info", "webrtc", "Data DataChannel open", {
        peerId: this.peer.peerId,
        maxMessageSize: this.pc?.sctp?.maxMessageSize ?? null,
      });
      this.updateDiagnostics({
        dataChannelState: ch.readyState,
        sctpMaxMessageSize: this.pc?.sctp?.maxMessageSize ?? 262144,
      });
      this.maybeNotifyChannelsReady();
    };
    ch.onclose = () => {
      this.updateDiagnostics({ dataChannelState: ch.readyState });
      this.manager.callbacks.onDataChannelsClosed(
        this.peer.peerId,
        "Data channel closed"
      );
    };
    ch.onerror = () => {
      this.manager.logger.log("warn", "webrtc", "Data DataChannel error", {
        peerId: this.peer.peerId,
      });
    };
    ch.onbufferedamountlow = () => {
      this.manager.callbacks.onDataBufferedAmountLow(this.peer.peerId);
    };
    ch.onmessage = (ev) => {
      if (ev.data instanceof ArrayBuffer) {
        this.manager.callbacks.onBinaryData(this.peer.peerId, ev.data);
      } else if (ev.data instanceof Blob) {
        void ev.data
          .arrayBuffer()
          .then((buf) =>
            this.manager.callbacks.onBinaryData(this.peer.peerId, buf)
          );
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
        if (this.controlChannel && this.dataChannel && !this.destroyed) {
          this.status = this.diagnostics.turnActive
            ? "TURN relay active"
            : "Direct connection established";
          this.manager.emitAggregateState();
          this.manager.callbacks.onDataChannelsOpen(
            this.peer.peerId,
            this.peer.name,
            this.controlChannel,
            this.dataChannel,
            maxMsg
          );
        }
      });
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
      void this.handleConnectivityFailure(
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
    if (
      !pc ||
      this.destroyed ||
      !this.peerOnline ||
      this.stage === "failed" ||
      pc.connectionState === "failed" ||
      pc.connectionState === "closed" ||
      pc.iceConnectionState === "new"
    ) {
      this.startConnectionSequence(false);
      return;
    }

    this.stage = "ice-restart";
    this.status = "Reconnecting";
    this.updateDiagnostics({
      iceRestartCount: this.diagnostics.iceRestartCount + 1,
      reconnectAttempts: this.diagnostics.reconnectAttempts + 1,
    });
    this.manager.logger.log("info", "webrtc", `Triggering ICE restart: ${reason}`, {
      peerId: this.peer.peerId,
    });

    pc.restartIce();
    this.startWatchdog(ICE_RESTART_TIMEOUT_MS);
  }

  private async handleConnectivityFailure(reason: string): Promise<void> {
    if (this.destroyed || !this.peerOnline) return;
    this.manager.logger.log(
      "warn",
      "webrtc",
      `Connectivity failure in stage ${this.stage}`,
      {
        peerId: this.peer.peerId,
        reason,
        natTypeHint: this.diagnostics.natTypeHint,
      }
    );

    if (this.stage === "direct") {
      this.triggerIceRestart(reason);
      return;
    }

    if (
      this.stage === "ice-restart" &&
      this.manager.getAllowTurnFallback()
    ) {
      const hasTurn = await this.manager.ensureTurnCredentials();
      if (hasTurn && this.manager.getCachedTurnServers().length > 0) {
        this.manager.logger.log(
          "info",
          "webrtc",
          "Direct P2P failed; escalating to TURN relay fallback",
          { peerId: this.peer.peerId }
        );
        this.updateDiagnostics({
          reconnectAttempts: this.diagnostics.reconnectAttempts + 1,
        });
        this.manager.sendSignal({
          toPeerId: this.peer.peerId,
          kind: "ice-restart",
        });
        this.startConnectionSequence(true);
        return;
      }
    }

    this.stage = "failed";
    this.status = "Failed";
    const natHint =
      this.diagnostics.natTypeHint === "symmetric-suspected"
        ? "Symmetric NAT was detected, which blocks direct STUN hole-punching."
        : "Direct UDP/STUN packets could not traverse firewalls, Wi-Fi AP isolation, or router NAT loopback.";
    const turnNote = this.manager.getAllowTurnFallback()
      ? "No TURN relay server is configured on the backend."
      : "TURN fallback is currently disabled in settings.";

    const actionableError = `Direct P2P connection to ${this.peer.name} failed (${reason}). ${natHint} ${turnNote}`;
    this.updateDiagnostics({
      lastError: actionableError,
      pathExplanation: actionableError,
    });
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

      this.updateDiagnostics({
        iceConnectionState: pc.iceConnectionState,
        iceGatheringState: pc.iceGatheringState,
        peerConnectionState: pc.connectionState,
        controlChannelState: this.controlChannel?.readyState ?? "closed",
        dataChannelState: this.dataChannel?.readyState ?? "closed",
        dataChannelBufferedAmount: this.dataChannel?.bufferedAmount ?? 0,
        sctpMaxMessageSize:
          pc.sctp?.maxMessageSize ?? this.diagnostics.sctpMaxMessageSize,
        connectionType: snap.connectionType,
        selectedCandidatePair: snap.selectedCandidatePair,
        rttMs: snap.rttMs,
        turnActive: snap.turnActive,
        turnAvailable: this.manager.isTurnAvailable(),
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
  }
}

export class WebRTCConnectionManager {
  private readonly roomId: string;
  private readonly joinToken: string;
  private localRole: PeerRole;
  private localPeerId = "";
  private readonly signalling: SignallingClient;
  readonly logger: DiagnosticLogger;
  readonly callbacks: ConnectionManagerCallbacks;

  private readonly links = new Map<string, PeerLink>();
  private readonly earlySignals = new Map<
    string,
    Array<Extract<ServerSignallingMessage, { type: "signal" }>>
  >();

  private allowTurnFallback = true;
  private lowWaterThresholdBytes = 512 * 1024;
  private turnIceServers: RTCIceServer[] = [];
  private turnChecked = false;
  private turnAvailable = false;

  private signallingStatus: ConnectivityDiagnostics["signallingStatus"];
  private transferTelemetry: Partial<ConnectivityDiagnostics> = {};
  private lastEmittedStatus: DropLinkStatus | null = null;
  private unsubSignalling: (() => void) | null = null;
  private destroyed = false;

  constructor(params: {
    roomId: string;
    joinToken: string;
    role?: PeerRole;
    localPeerId?: string;
    signalling: SignallingClient;
    logger: DiagnosticLogger;
    callbacks: ConnectionManagerCallbacks;
    allowTurnFallback?: boolean;
    lowWaterThresholdBytes?: number;
  }) {
    this.roomId = params.roomId;
    this.joinToken = params.joinToken;
    this.localRole = params.role ?? "guest";
    this.localPeerId = params.localPeerId ?? "";
    this.signalling = params.signalling;
    this.logger = params.logger;
    this.callbacks = params.callbacks;
    this.allowTurnFallback = params.allowTurnFallback ?? true;
    this.lowWaterThresholdBytes =
      params.lowWaterThresholdBytes ?? 512 * 1024;
    this.signallingStatus = this.signalling.getStatus();

    this.unsubSignalling = this.signalling.onMessage((msg) => {
      this.handleSignallingEvent(msg);
    });
  }

  setLocalIdentity(peerId: string, role: PeerRole): void {
    this.localPeerId = peerId;
    this.localRole = role;
  }

  getSignallingStatus(): ConnectivityDiagnostics["signallingStatus"] {
    return this.signallingStatus;
  }

  getAllowTurnFallback(): boolean {
    return this.allowTurnFallback;
  }

  getLowWaterThreshold(): number {
    return this.lowWaterThresholdBytes;
  }

  getCachedTurnServers(): RTCIceServer[] {
    return this.turnIceServers;
  }

  isTurnAvailable(): boolean {
    return this.turnAvailable;
  }

  setAllowTurnFallback(allowed: boolean): void {
    this.allowTurnFallback = allowed;
  }

  setLowWaterThreshold(bytes: number): void {
    this.lowWaterThresholdBytes = bytes;
    for (const link of this.links.values()) {
      link.setLowWaterThreshold(bytes);
    }
  }

  updateTransferTelemetry(partial: Partial<ConnectivityDiagnostics>): void {
    this.transferTelemetry = { ...this.transferTelemetry, ...partial };
    this.emitAggregateState();
  }

  setSignallingStatus(status: ConnectivityDiagnostics["signallingStatus"]): void {
    this.signallingStatus = status;
    for (const link of this.links.values()) {
      link.setSignallingStatus(status);
    }
    this.emitAggregateState();
  }

  sendSignal(params: {
    toPeerId: string;
    kind: "offer" | "answer" | "ice-candidate" | "ice-restart" | "bye";
    sdp?: { type: RTCSdpType; sdp: string };
    candidate?: {
      candidate: string;
      sdpMid?: string | null;
      sdpMLineIndex?: number | null;
      usernameFragment?: string | null;
    } | null;
  }): void {
    this.signalling.sendSignal({
      roomId: this.roomId,
      toPeerId: params.toPeerId,
      kind: params.kind,
      sdp: params.sdp,
      candidate: params.candidate,
    });
  }

  private computeIsInitiator(remote: PeerDescriptor): boolean {
    if (this.localRole !== remote.role) {
      return this.localRole === "host";
    }
    if (!this.localPeerId) return false;
    return this.localPeerId < remote.peerId;
  }

  private ensurePeerLink(
    peer: PeerDescriptor,
    allowNameOverwrite = true
  ): PeerLink {
    let link = this.links.get(peer.peerId);
    if (!link) {
      const isInitiator = this.computeIsInitiator(peer);
      link = new PeerLink(this, peer, isInitiator);
      this.links.set(peer.peerId, link);
    } else if (allowNameOverwrite) {
      link.updateName(peer.name);
    }
    return link;
  }

  syncPeers(peers: PeerDescriptor[], isReconnection = false): void {
    if (this.destroyed) return;
    const activeIds = new Set(peers.map((p) => p.peerId));

    // Remove links no longer in the room
    for (const [peerId, link] of this.links.entries()) {
      if (!activeIds.has(peerId)) {
        link.destroy();
        this.links.delete(peerId);
        this.callbacks.onDataChannelsClosed(peerId, "Peer left the room");
      }
    }

    for (const peer of peers) {
      const link = this.ensurePeerLink(peer);
      link.onPeerPresent(peer.connected, isReconnection);
      const buffered = this.earlySignals.get(peer.peerId);
      if (buffered && buffered.length > 0) {
        this.earlySignals.delete(peer.peerId);
        for (const sig of buffered) {
          link.enqueueSignal(sig);
        }
      }
    }

    // Flush any remaining early signals from peers whose signal arrived before syncPeers
    for (const [peerId, buffered] of this.earlySignals.entries()) {
      if (buffered.length === 0) continue;
      const first = buffered[0]!;
      const link = this.ensurePeerLink({
        peerId,
        role: first.fromRole,
        name: first.fromRole === "host" ? "Sender" : "Participant",
        connected: true,
      });
      this.earlySignals.delete(peerId);
      for (const sig of buffered) {
        link.enqueueSignal(sig);
      }
    }

    this.emitAggregateState();
  }

  onPeerJoined(peer: PeerDescriptor, isReconnection = false): void {
    if (this.destroyed) return;
    const link = this.ensurePeerLink(peer);
    link.onPeerPresent(peer.connected, isReconnection);
    const buffered = this.earlySignals.get(peer.peerId);
    if (buffered && buffered.length > 0) {
      this.earlySignals.delete(peer.peerId);
      for (const sig of buffered) {
        link.enqueueSignal(sig);
      }
    }
    this.emitAggregateState();
  }

  onPeerDisconnected(peerId: string): void {
    const link = this.links.get(peerId);
    if (!link) return;
    link.onPeerPresent(false);
    this.emitAggregateState();
  }

  onPeerLeft(peerId: string): void {
    const link = this.links.get(peerId);
    if (!link) return;
    link.destroy();
    this.links.delete(peerId);
    this.earlySignals.delete(peerId);
    this.callbacks.onDataChannelsClosed(peerId, "Peer left the room");
    this.emitAggregateState();
  }

  onPeerUpdated(peerId: string | undefined, name: string): void {
    if (peerId) {
      this.links.get(peerId)?.updateName(name);
    } else if (this.links.size === 1) {
      const sole = this.links.values().next().value;
      sole?.updateName(name);
    }
    this.emitAggregateState();
  }

  triggerIceRestart(reason = "Manual ICE restart", targetPeerId?: string): void {
    if (targetPeerId) {
      this.links.get(targetPeerId)?.triggerIceRestart(reason);
      return;
    }
    for (const link of this.links.values()) {
      link.triggerIceRestart(reason);
    }
  }

  async ensureTurnCredentials(): Promise<boolean> {
    if (this.turnChecked) return this.turnAvailable;
    this.turnChecked = true;

    try {
      const fromWs = await this.signalling.requestTurnCredentials(this.roomId);
      if (fromWs.relayAvailable && fromWs.iceServers.length > 0) {
        this.turnIceServers = fromWs.iceServers;
        this.turnAvailable = true;
        this.emitAggregateState();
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
      this.emitAggregateState();
      return true;
    }

    this.turnAvailable = false;
    this.emitAggregateState();
    return false;
  }

  private handleSignallingEvent(msg: ServerSignallingMessage): void {
    if (this.destroyed) return;
    if (msg.type !== "signal" || msg.roomId !== this.roomId) return;

    if (!this.localPeerId) {
      const queue = this.earlySignals.get(msg.fromPeerId) ?? [];
      queue.push(msg);
      this.earlySignals.set(msg.fromPeerId, queue);
      return;
    }

    const link = this.ensurePeerLink(
      {
        peerId: msg.fromPeerId,
        role: msg.fromRole,
        name: msg.fromRole === "host" ? "Sender" : "Participant",
        connected: true,
      },
      false
    );
    link.enqueueSignal(msg);
  }

  getDiagnostics(): ConnectivityDiagnostics {
    const snapshots = Array.from(this.links.values()).map((l) =>
      l.getPeerSnapshot()
    );
    if (snapshots.length === 0) {
      return {
        ...createBaseDiagnostics(
          this.signallingStatus,
          "Waiting for participants to join room."
        ),
        turnAvailable: this.turnAvailable,
        ...this.transferTelemetry,
      };
    }

    const connected = snapshots.find((s) => s.channelsOpen);
    const active =
      connected ??
      snapshots.find((s) => s.status !== "Failed") ??
      snapshots[0]!;

    const anyTurn = snapshots.some((s) => s.diagnostics.turnActive);
    const rtts = snapshots
      .map((s) => s.diagnostics.dcPingRttMs ?? s.diagnostics.rttMs)
      .filter((v): v is number => v !== null);
    const minRtt = rtts.length > 0 ? Math.min(...rtts) : null;

    return {
      ...active.diagnostics,
      signallingStatus: this.signallingStatus,
      turnActive: anyTurn,
      turnAvailable: this.turnAvailable,
      turnBytesTransferred: snapshots.reduce(
        (acc, s) => acc + s.diagnostics.turnBytesTransferred,
        0
      ),
      rttMs: active.diagnostics.rttMs ?? minRtt,
      ...this.transferTelemetry,
      lastError:
        snapshots.find((s) => s.status === "Failed")?.diagnostics.lastError ??
        active.diagnostics.lastError,
    };
  }

  emitAggregateState(): void {
    if (this.destroyed) return;
    const snapshots = Array.from(this.links.values()).map((l) =>
      l.getPeerSnapshot()
    );
    this.callbacks.onPeersSnapshot?.(snapshots);

    let status: DropLinkStatus;
    if (snapshots.length === 0) {
      status =
        this.localRole === "host" ? "Waiting for recipient" : "Connecting";
    } else if (snapshots.some((s) => s.channelsOpen)) {
      status = snapshots.some((s) => s.diagnostics.turnActive)
        ? "TURN relay active"
        : "Direct connection established";
    } else if (snapshots.some((s) => s.status === "Establishing direct connection")) {
      status = "Establishing direct connection";
    } else if (snapshots.some((s) => s.status === "Connecting")) {
      status = "Connecting";
    } else if (snapshots.some((s) => s.status === "Reconnecting")) {
      status = "Reconnecting";
    } else {
      status = "Failed";
    }

    if (status !== this.lastEmittedStatus) {
      this.lastEmittedStatus = status;
      this.callbacks.onStatusChange(status);
    }
    this.callbacks.onDiagnosticsUpdate(this.getDiagnostics());
  }

  destroy(): void {
    this.destroyed = true;
    this.earlySignals.clear();
    for (const link of this.links.values()) {
      link.destroy();
    }
    this.links.clear();
    this.unsubSignalling?.();
    this.unsubSignalling = null;
  }
}
