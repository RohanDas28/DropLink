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
let cachedWebTurnConfigured: boolean | null = null;
let inFlightWebTurnPromise: Promise<boolean> | null = null;
let lastServerAwakeAt = 0;
let lastSignallingTurnConfigured = false;
let inFlightWakePromise: Promise<SignallingHealthResult> | null = null;
let lastWakeProgress: WakeServerProgress | null = null;
const wakeProgressSubscribers = new Set<(p: WakeServerProgress) => void>();

const SERVER_AWAKE_CACHE_MS = 30_000;
const WAKING_BANNER_DELAY_MS = 1_800;

export interface SignallingHealthResult {
  ok: boolean;
  turnConfigured: boolean;
  wokeUp: boolean;
  elapsedMs: number;
  isRemoteHost: boolean;
  originBlocked?: boolean;
  error?: string;
}

export interface WakeServerProgress {
  phase: "checking" | "waking" | "ready" | "error";
  attempt: number;
  elapsedMs: number;
  isRemoteHost: boolean;
}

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
        const data = (await res.json()) as {
          signallingUrl?: string | null;
          turnConfigured?: boolean;
        };
        if (typeof data.turnConfigured === "boolean") {
          cachedWebTurnConfigured = data.turnConfigured;
        }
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

export function wsUrlToHealthUrl(wsUrl: string): string | null {
  try {
    const normalized = normalizeWsUrl(wsUrl);
    const parsed = new URL(normalized);
    parsed.protocol = parsed.protocol === "wss:" ? "https:" : "http:";
    parsed.pathname = "/health";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return null;
  }
}

export function isRemoteSignallingUrl(wsUrl: string): boolean {
  try {
    const parsed = new URL(normalizeWsUrl(wsUrl));
    return !isLocalHostname(parsed.hostname);
  } catch {
    return false;
  }
}

export async function checkWebAppTurnConfigured(
  forceRefresh = false
): Promise<boolean> {
  if (!forceRefresh && cachedWebTurnConfigured !== null) {
    return cachedWebTurnConfigured;
  }
  if (typeof window === "undefined") return false;
  if (!forceRefresh && inFlightWebTurnPromise) {
    return inFlightWebTurnPromise;
  }

  const req = (async () => {
    try {
      const res = await fetch("/api/health", { cache: "no-store" });
      if (res.ok) {
        const data = (await res.json()) as { turnConfigured?: boolean };
        if (typeof data.turnConfigured === "boolean") {
          cachedWebTurnConfigured = data.turnConfigured;
          return data.turnConfigured;
        }
      }
    } catch {
      // ignore
    }
    return cachedWebTurnConfigured ?? false;
  })().finally(() => {
    if (inFlightWebTurnPromise === req) {
      inFlightWebTurnPromise = null;
    }
  });

  inFlightWebTurnPromise = req;
  return req;
}

export function getLastKnownTurnConfigured(): boolean {
  return Boolean(lastSignallingTurnConfigured || cachedWebTurnConfigured);
}

export async function wakeSignallingServer(options?: {
  wsUrl?: string;
  onProgress?: (progress: WakeServerProgress) => void;
  signal?: AbortSignal;
  forceCheck?: boolean;
}): Promise<SignallingHealthResult> {
  if (options?.signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }

  let wsUrl = options?.wsUrl?.trim() || "";
  if (!wsUrl) {
    wsUrl = await resolveSignallingUrl();
  }
  const isRemoteHost = isRemoteSignallingUrl(wsUrl);

  if (
    !options?.forceCheck &&
    lastServerAwakeAt > 0 &&
    Date.now() - lastServerAwakeAt < SERVER_AWAKE_CACHE_MS
  ) {
    const res: SignallingHealthResult = {
      ok: true,
      turnConfigured:
        lastSignallingTurnConfigured || Boolean(cachedWebTurnConfigured),
      wokeUp: false,
      elapsedMs: 0,
      isRemoteHost,
    };
    options?.onProgress?.({
      phase: "ready",
      attempt: 1,
      elapsedMs: 0,
      isRemoteHost,
    });
    return res;
  }

  const healthUrl = wsUrlToHealthUrl(wsUrl);
  if (!healthUrl) {
    return {
      ok: false,
      turnConfigured: false,
      wokeUp: false,
      elapsedMs: 0,
      isRemoteHost,
      error: "Invalid server address.",
    };
  }

  const wrapWithCallerAbort = (
    basePromise: Promise<SignallingHealthResult>,
    progressCb?: (progress: WakeServerProgress) => void
  ): Promise<SignallingHealthResult> => {
    const signal = options?.signal;
    if (!signal) {
      return progressCb
        ? basePromise.finally(() => {
            wakeProgressSubscribers.delete(progressCb);
          })
        : basePromise;
    }

    return new Promise<SignallingHealthResult>((resolve, reject) => {
      if (signal.aborted) {
        if (progressCb) wakeProgressSubscribers.delete(progressCb);
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }

      const onAbort = () => {
        if (progressCb) wakeProgressSubscribers.delete(progressCb);
        reject(new DOMException("Aborted", "AbortError"));
      };
      signal.addEventListener("abort", onAbort, { once: true });

      basePromise.then(
        (val) => {
          signal.removeEventListener("abort", onAbort);
          if (progressCb) wakeProgressSubscribers.delete(progressCb);
          resolve(val);
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          if (progressCb) wakeProgressSubscribers.delete(progressCb);
          reject(err);
        }
      );
    });
  };

  if (inFlightWakePromise && !options?.forceCheck) {
    let cb: ((progress: WakeServerProgress) => void) | undefined;
    if (options?.onProgress) {
      cb = options.onProgress;
      wakeProgressSubscribers.add(cb);
      if (lastWakeProgress) cb(lastWakeProgress);
    }
    return wrapWithCallerAbort(inFlightWakePromise, cb);
  }

  let primaryCb: ((progress: WakeServerProgress) => void) | undefined;
  if (options?.onProgress) {
    primaryCb = options.onProgress;
    wakeProgressSubscribers.add(primaryCb);
  }

  const emitProgress = (progress: WakeServerProgress) => {
    lastWakeProgress = progress;
    for (const sub of wakeProgressSubscribers) {
      sub(progress);
    }
  };

  const runWake = async (): Promise<SignallingHealthResult> => {
    const startedAt = Date.now();
    const maxWaitMs = isRemoteHost ? 90_000 : 4_000;
    let attempt = 0;
    let wokeUpEmitted = false;

    emitProgress({
      phase: "checking",
      attempt: 1,
      elapsedMs: 0,
      isRemoteHost,
    });

    const tickTimer = setInterval(() => {
      const elapsedMs = Date.now() - startedAt;
      if (elapsedMs >= WAKING_BANNER_DELAY_MS) {
        wokeUpEmitted = true;
        emitProgress({
          phase: "waking",
          attempt: Math.max(1, attempt),
          elapsedMs,
          isRemoteHost,
        });
      }
    }, 500);

    try {
      while (Date.now() - startedAt < maxWaitMs) {
        attempt++;

        const remainingMs = Math.max(1_000, maxWaitMs - (Date.now() - startedAt));
        const probeTimeoutMs = Math.min(
          remainingMs,
          isRemoteHost ? 30_000 : 2_000
        );
        const probeController = new AbortController();
        const probeTimeout = setTimeout(
          () => probeController.abort(),
          probeTimeoutMs
        );

        try {
          const res = await fetch(healthUrl, {
            method: "GET",
            cache: "no-store",
            signal: probeController.signal,
          });
          clearTimeout(probeTimeout);

          if (res.ok) {
            let sigTurn = false;
            let originAllowed = true;
            try {
              const json = (await res.json()) as {
                turnConfigured?: boolean;
                originAllowed?: boolean;
              };
              sigTurn = Boolean(json.turnConfigured);
              if (json.originAllowed === false) {
                originAllowed = false;
              }
            } catch {
              // ignore malformed JSON
            }

            const elapsedMs = Date.now() - startedAt;
            if (!originAllowed) {
              lastServerAwakeAt = 0;
              emitProgress({
                phase: "error",
                attempt,
                elapsedMs,
                isRemoteHost,
              });
              return {
                ok: false,
                turnConfigured: sigTurn || Boolean(cachedWebTurnConfigured),
                wokeUp: wokeUpEmitted,
                elapsedMs,
                isRemoteHost,
                originBlocked: true,
                error:
                  "This app origin is not allowed by the signalling server (ALLOWED_ORIGINS).",
              };
            }

            lastServerAwakeAt = Date.now();
            lastSignallingTurnConfigured = sigTurn;
            emitProgress({
              phase: "ready",
              attempt,
              elapsedMs,
              isRemoteHost,
            });
            return {
              ok: true,
              turnConfigured: sigTurn || Boolean(cachedWebTurnConfigured),
              wokeUp: wokeUpEmitted || elapsedMs >= WAKING_BANNER_DELAY_MS,
              elapsedMs,
              isRemoteHost,
            };
          }

          if (res.status === 401 || res.status === 403 || res.status === 404) {
            const elapsedMs = Date.now() - startedAt;
            emitProgress({
              phase: "error",
              attempt,
              elapsedMs,
              isRemoteHost,
            });
            return {
              ok: false,
              turnConfigured: Boolean(cachedWebTurnConfigured),
              wokeUp: wokeUpEmitted,
              elapsedMs,
              isRemoteHost,
              error: `Signalling server health endpoint returned HTTP ${res.status}.`,
            };
          }
        } catch {
          clearTimeout(probeTimeout);
        }

        if (Date.now() - startedAt >= maxWaitMs) {
          break;
        }
        if (attempt >= 1 || Date.now() - startedAt >= WAKING_BANNER_DELAY_MS) {
          wokeUpEmitted = true;
          emitProgress({
            phase: "waking",
            attempt,
            elapsedMs: Date.now() - startedAt,
            isRemoteHost,
          });
        }
        await new Promise((r) => setTimeout(r, isRemoteHost ? 1_200 : 750));
      }

      const elapsedMs = Date.now() - startedAt;
      emitProgress({
        phase: "error",
        attempt,
        elapsedMs,
        isRemoteHost,
      });
      return {
        ok: false,
        turnConfigured: Boolean(cachedWebTurnConfigured),
        wokeUp: wokeUpEmitted,
        elapsedMs,
        isRemoteHost,
        error: isRemoteHost
          ? "The transfer server is taking longer than expected to wake up. Please try again."
          : "Transfer server is not reachable right now.",
      };
    } finally {
      clearInterval(tickTimer);
      lastWakeProgress = null;
    }
  };

  const promise = runWake().finally(() => {
    if (inFlightWakePromise === promise) {
      inFlightWakePromise = null;
    }
  });
  inFlightWakePromise = promise;
  return wrapWithCallerAbort(promise, primaryCb);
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

  async connect(options?: {
    onWakeProgress?: (progress: WakeServerProgress) => void;
    signal?: AbortSignal;
  }): Promise<void> {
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

      if (typeof window !== "undefined") {
        const wakeRes = await wakeSignallingServer({
          wsUrl: this.resolvedUrl,
          onProgress: options?.onWakeProgress,
          signal: options?.signal,
        });
        if (!wakeRes.ok) {
          this.setStatus("error");
          throw new Error(
            wakeRes.error || "Unable to reach the transfer server."
          );
        }
      }
    }

    if (this.destroyed) {
      throw new Error("SignallingClient has been destroyed");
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
      let opened = false;

      socket.onopen = () => {
        opened = true;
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
        if (!opened) {
          lastServerAwakeAt = 0;
        }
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
    onWakeProgress?: (progress: WakeServerProgress) => void;
    signal?: AbortSignal;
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
    await this.connect({
      onWakeProgress: options?.onWakeProgress,
      signal: options?.signal,
    });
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
      15_000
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
    joinToken: string,
    options?: {
      onWakeProgress?: (progress: WakeServerProgress) => void;
      signal?: AbortSignal;
    }
  ): Promise<Extract<ServerSignallingMessage, { type: "room-info" }>> {
    await this.connect({
      onWakeProgress: options?.onWakeProgress,
      signal: options?.signal,
    });
    return this.awaitResponse(
      () => this.sendRaw({ type: "room-info", roomId, joinToken }),
      (m) => (m.type === "room-info" && m.roomId === roomId ? m : null),
      15_000
    );
  }

  async joinRoom(params: {
    roomId: string;
    joinToken: string;
    password?: string;
    peerName?: string;
    reconnectToken?: string;
    onWakeProgress?: (progress: WakeServerProgress) => void;
    signal?: AbortSignal;
  }): Promise<Extract<ServerSignallingMessage, { type: "room-joined" }>> {
    await this.connect({
      onWakeProgress: params.onWakeProgress,
      signal: params.signal,
    });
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
      15_000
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
