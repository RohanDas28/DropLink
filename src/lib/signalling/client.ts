import type {
  PeerRole,
  SerializedIceCandidate,
  SerializedSdp,
  ServerSignallingMessage,
  SignalKind,
} from "../protocol/signalling-types";
import type { SignallingStatus } from "../types/droplink";
import type { DiagnosticLogger } from "../utils/logger";

let cachedRuntimeSignallingUrl: string | null = null;

function normalizeWsUrl(raw: string): string {
  const trimmed = raw.trim();
  if (/^https:\/\//i.test(trimmed)) {
    return trimmed.replace(/^https:\/\//i, "wss://");
  }
  if (/^http:\/\//i.test(trimmed)) {
    return trimmed.replace(/^http:\/\//i, "ws://");
  }
  return trimmed;
}

function isLocalHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "[::1]" ||
    host === "0.0.0.0" ||
    host.endsWith(".local")
  ) {
    return true;
  }
  if (
    /^192\.168\.\d+\.\d+$/.test(host) ||
    /^10\.\d+\.\d+\.\d+$/.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(host)
  ) {
    return true;
  }
  return false;
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "[::1]"
  );
}

function rewriteLoopbackForLanClient(rawUrl: string): string {
  const normalized = normalizeWsUrl(rawUrl);
  if (typeof window === "undefined") return normalized;
  const pageHost = window.location.hostname;
  if (!pageHost || isLoopbackHost(pageHost) || !isLocalHostname(pageHost)) {
    return normalized;
  }
  try {
    const parsed = new URL(normalized);
    if (isLoopbackHost(parsed.hostname)) {
      parsed.hostname = pageHost;
      return parsed.toString().replace(/\/$/, "");
    }
  } catch {
    // ignore invalid URL
  }
  return normalized;
}

export function getSignallingUrl(): string {
  const configured = process.env.NEXT_PUBLIC_SIGNALLING_URL?.trim();
  if (configured) return rewriteLoopbackForLanClient(configured);
  if (cachedRuntimeSignallingUrl) {
    return rewriteLoopbackForLanClient(cachedRuntimeSignallingUrl);
  }

  if (typeof window !== "undefined") {
    const host = window.location.hostname;
    if (host && isLocalHostname(host)) {
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      return `${protocol}//${host}:8080`;
    }
    return "";
  }

  return process.env.NODE_ENV !== "production" ? "ws://localhost:8080" : "";
}

async function resolveSignallingUrl(): Promise<string> {
  const configured = process.env.NEXT_PUBLIC_SIGNALLING_URL?.trim();
  if (configured) return rewriteLoopbackForLanClient(configured);
  if (cachedRuntimeSignallingUrl) {
    return rewriteLoopbackForLanClient(cachedRuntimeSignallingUrl);
  }

  if (typeof window !== "undefined") {
    try {
      const res = await fetch("/api/health", { cache: "no-store" });
      if (res.ok) {
        const data = (await res.json()) as { signallingUrl?: string | null };
        if (data.signallingUrl) {
          cachedRuntimeSignallingUrl = normalizeWsUrl(data.signallingUrl);
          return cachedRuntimeSignallingUrl;
        }
      }
    } catch {
      // ignore and fall back to local development resolution
    }
  }

  const fallback = getSignallingUrl();
  if (!fallback) {
    throw new Error(
      "Signalling server URL is not configured. Set NEXT_PUBLIC_SIGNALLING_URL to your production wss:// signalling endpoint."
    );
  }
  return fallback;
}

interface SessionCredentials {
  roomId: string;
  joinToken: string;
  reconnectToken?: string;
  peerName?: string;
  password?: string;
}

export class SignallingClient {
  private resolvedUrl: string;
  private readonly explicitUrl?: string;
  private readonly logger: DiagnosticLogger;
  private ws: WebSocket | null = null;
  private status: SignallingStatus = "disconnected";
  private destroyed = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectAttempt = 0;
  private activeSession: SessionCredentials | null = null;

  private messageListeners = new Set<(msg: ServerSignallingMessage) => void>();
  private statusListeners = new Set<(status: SignallingStatus) => void>();
  private openWaiters: Array<{
    resolve: () => void;
    reject: (err: Error) => void;
  }> = [];

  constructor(logger: DiagnosticLogger, url?: string) {
    this.logger = logger;
    this.explicitUrl = url;
    this.resolvedUrl = url || getSignallingUrl();
  }

  getStatus(): SignallingStatus {
    return this.status;
  }

  onMessage(listener: (msg: ServerSignallingMessage) => void): () => void {
    this.messageListeners.add(listener);
    return () => {
      this.messageListeners.delete(listener);
    };
  }

  onStatusChange(listener: (status: SignallingStatus) => void): () => void {
    this.statusListeners.add(listener);
    listener(this.status);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  private setStatus(status: SignallingStatus): void {
    this.status = status;
    for (const listener of this.statusListeners) {
      listener(status);
    }
  }

  setSessionCredentials(creds: SessionCredentials | null): void {
    this.activeSession = creds;
  }

  async connect(): Promise<void> {
    if (this.destroyed) {
      throw new Error("SignallingClient has been destroyed");
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      return;
    }

    if (this.ws && this.ws.readyState === WebSocket.CONNECTING) {
      return new Promise<void>((resolve, reject) => {
        this.openWaiters.push({ resolve, reject });
      });
    }

    this.setStatus(this.reconnectAttempt > 0 ? "reconnecting" : "connecting");

    if (!this.explicitUrl) {
      try {
        this.resolvedUrl = await resolveSignallingUrl();
      } catch (err) {
        this.setStatus("error");
        throw err instanceof Error
          ? err
          : new Error("Signalling server URL is not configured.");
      }
    }

    return new Promise<void>((resolve, reject) => {
      this.openWaiters.push({ resolve, reject });

      let socket: WebSocket;
      try {
        socket = new WebSocket(this.resolvedUrl);
      } catch (err) {
        this.setStatus("error");
        const error =
          err instanceof Error ? err : new Error("WebSocket creation failed");
        this.flushOpenWaiters(error);
        return;
      }

      this.ws = socket;

      socket.onopen = () => {
        this.reconnectAttempt = 0;
        this.setStatus("connected");
        this.logger.log("info", "signalling", "Connected to signalling server", {
          url: this.resolvedUrl,
        });
        this.startHeartbeat();
        this.flushOpenWaiters();

        if (this.activeSession?.reconnectToken) {
          this.sendRaw({
            type: "join-room",
            roomId: this.activeSession.roomId,
            joinToken: this.activeSession.joinToken,
            reconnectToken: this.activeSession.reconnectToken,
            peerName: this.activeSession.peerName,
            password: this.activeSession.password,
          });
        }
      };

      socket.onmessage = (event) => {
        if (typeof event.data !== "string") return;
        let msg: ServerSignallingMessage;
        try {
          msg = JSON.parse(event.data) as ServerSignallingMessage;
        } catch {
          return;
        }
        if (msg.type === "room-created" || msg.type === "room-joined") {
          if (this.activeSession) {
            this.activeSession.reconnectToken = msg.reconnectToken;
          }
        }
        for (const listener of this.messageListeners) {
          listener(msg);
        }
      };

      socket.onerror = () => {
        this.logger.log("warn", "signalling", "WebSocket signalling error");
      };

      socket.onclose = (ev) => {
        this.stopHeartbeat();
        if (this.ws === socket) {
          this.ws = null;
        }

        const pendingError = new Error(
          `Signalling connection closed (${ev.code})`
        );
        this.flushOpenWaiters(pendingError);

        if (this.destroyed) {
          this.setStatus("disconnected");
          return;
        }

        if (this.activeSession && ev.code !== 1000) {
          this.scheduleReconnect();
        } else {
          this.setStatus("disconnected");
        }
      };
    });
  }

  private flushOpenWaiters(err?: Error): void {
    const waiters = this.openWaiters.splice(0, this.openWaiters.length);
    for (const w of waiters) {
      if (err) w.reject(err);
      else w.resolve();
    }
  }

  private scheduleReconnect(): void {
    if (this.destroyed || this.reconnectTimer) return;
    this.reconnectAttempt++;
    const delay = Math.min(15_000, 750 * 2 ** Math.min(5, this.reconnectAttempt - 1));
    this.setStatus("reconnecting");
    this.logger.log(
      "info",
      "signalling",
      `Scheduling signalling reconnect in ${delay}ms (attempt ${this.reconnectAttempt})`
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.destroyed) {
        void this.connect().catch(() => {
          // onclose handles retry
        });
      }
    }, delay);
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.pingTimer = setInterval(() => {
      this.sendRaw({ type: "ping", ts: Date.now() });
    }, 20_000);
  }

  private stopHeartbeat(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  sendRaw(payload: Record<string, unknown>): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    this.ws.send(JSON.stringify(payload));
    return true;
  }

  async createRoom(options?: {
    peerName?: string;
    password?: string;
    maxParticipants?: number;
  }): Promise<{
    roomId: string;
    joinToken: string;
    peerId: string;
    role: PeerRole;
    reconnectToken: string;
    expiresAt: number;
    requiresPassword: boolean;
    maxParticipants: number;
    maxAllowedParticipants: number;
  }> {
    await this.connect();
    return this.awaitResponse(
      () =>
        this.sendRaw({
          type: "create-room",
          peerName: options?.peerName,
          password: options?.password || undefined,
          ...(options?.maxParticipants !== undefined
            ? { maxParticipants: options.maxParticipants }
            : {}),
        }),
      (m) => (m.type === "room-created" ? m : null),
      10_000
    ).then((res) => {
      this.activeSession = {
        roomId: res.roomId,
        joinToken: res.joinToken,
        reconnectToken: res.reconnectToken,
        peerName: options?.peerName,
        password: options?.password,
      };
      return res;
    });
  }

  async setRoomCapacity(
    roomId: string,
    maxParticipants: number
  ): Promise<Extract<ServerSignallingMessage, { type: "room-updated" }>> {
    await this.connect();
    return this.awaitResponse(
      () =>
        this.sendRaw({
          type: "set-room-capacity",
          roomId,
          maxParticipants,
        }),
      (m) => (m.type === "room-updated" && m.roomId === roomId ? m : null),
      10_000
    );
  }

  async getRoomInfo(
    roomId: string,
    joinToken: string
  ): Promise<Extract<ServerSignallingMessage, { type: "room-info" }>> {
    await this.connect();
    return this.awaitResponse(
      () => this.sendRaw({ type: "room-info", roomId, joinToken }),
      (m) => (m.type === "room-info" && m.roomId === roomId ? m : null),
      10_000
    );
  }

  async joinRoom(params: {
    roomId: string;
    joinToken: string;
    password?: string;
    peerName?: string;
    reconnectToken?: string;
  }): Promise<Extract<ServerSignallingMessage, { type: "room-joined" }>> {
    await this.connect();
    return this.awaitResponse(
      () =>
        this.sendRaw({
          type: "join-room",
          roomId: params.roomId,
          joinToken: params.joinToken,
          password: params.password || undefined,
          peerName: params.peerName,
          reconnectToken: params.reconnectToken,
        }),
      (m) => (m.type === "room-joined" && m.roomId === params.roomId ? m : null),
      12_000
    ).then((res) => {
      this.activeSession = {
        roomId: params.roomId,
        joinToken: params.joinToken,
        reconnectToken: res.reconnectToken,
        peerName: params.peerName,
        password: params.password,
      };
      return res;
    });
  }

  async requestTurnCredentials(
    roomId: string
  ): Promise<Extract<ServerSignallingMessage, { type: "turn-credentials" }>> {
    await this.connect();
    return this.awaitResponse(
      () => this.sendRaw({ type: "request-turn", roomId }),
      (m) =>
        m.type === "turn-credentials" && m.roomId === roomId ? m : null,
      8_000
    );
  }

  sendSignal(params: {
    roomId: string;
    toPeerId?: string;
    kind: SignalKind;
    sdp?: SerializedSdp;
    candidate?: SerializedIceCandidate | null;
  }): boolean {
    return this.sendRaw({
      type: "signal",
      roomId: params.roomId,
      ...(params.toPeerId ? { toPeerId: params.toPeerId } : {}),
      kind: params.kind,
      ...(params.sdp !== undefined ? { sdp: params.sdp } : {}),
      ...(params.candidate !== undefined ? { candidate: params.candidate } : {}),
    });
  }

  updatePeerName(roomId: string, peerName: string): void {
    if (this.activeSession) {
      this.activeSession.peerName = peerName;
    }
    this.sendRaw({ type: "update-peer", roomId, peerName });
  }

  closeRoom(roomId: string): void {
    this.activeSession = null;
    this.sendRaw({ type: "close-room", roomId });
  }

  leaveRoom(roomId: string): void {
    this.activeSession = null;
    this.sendRaw({ type: "leave-room", roomId });
  }

  private awaitResponse<T>(
    sendFn: () => boolean,
    matcher: (msg: ServerSignallingMessage) => T | null,
    timeoutMs: number
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        unsub();
        reject(new Error("Signalling request timed out."));
      }, timeoutMs);

      const unsub = this.onMessage((msg) => {
        if (msg.type === "error") {
          clearTimeout(timer);
          unsub();
          const err = new Error(msg.message);
          (err as Error & { code?: string }).code = msg.code;
          reject(err);
          return;
        }
        const matched = matcher(msg);
        if (matched !== null) {
          clearTimeout(timer);
          unsub();
          resolve(matched);
        }
      });

      if (!sendFn()) {
        clearTimeout(timer);
        unsub();
        reject(new Error("Signalling socket is not open."));
      }
    });
  }

  destroy(): void {
    this.destroyed = true;
    this.activeSession = null;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.stopHeartbeat();
    if (this.ws) {
      this.ws.close(1000, "Client destroyed");
      this.ws = null;
    }
    this.setStatus("disconnected");
  }
}
