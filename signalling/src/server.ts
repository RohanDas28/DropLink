import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import type { SignallingConfig } from "./config.js";
import { logEvent } from "./logger.js";
import {
  ClientMessageSchema,
  type PeerRole,
  type SignallingErrorCode,
} from "./protocol.js";
import {
  FailureBackoffTracker,
  SlidingWindowRateLimiter,
} from "./rate-limiter.js";
import { RoomManager, type PeerSlot } from "./room-manager.js";
import { generateEphemeralTurnCredentials } from "./turn.js";

interface ExtendedWebSocket extends WebSocket {
  isAlive?: boolean;
  clientIp?: string;
}

export interface SignallingServerInstance {
  httpServer: http.Server;
  wss: WebSocketServer;
  roomManager: RoomManager;
  start: () => Promise<{ port: number; host: string }>;
  stop: () => Promise<void>;
}

function getClientIp(req: IncomingMessage): string {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.length > 0) {
    return forwarded.split(",")[0]!.trim();
  }
  return req.socket.remoteAddress || "unknown";
}

function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, "").toLowerCase();
}

export function isOriginAllowed(
  originHeader: string | undefined,
  allowedOrigins: string[]
): boolean {
  if (allowedOrigins.length === 0) return true;
  if (!originHeader) return false;
  const normalizedIncoming = normalizeOrigin(originHeader);
  return allowedOrigins.some((pattern) => {
    const normalizedPattern = normalizeOrigin(pattern);
    if (!normalizedPattern) return false;
    if (normalizedPattern === "*") return true;
    if (!normalizedPattern.includes("*")) {
      return normalizedIncoming === normalizedPattern;
    }
    const escaped = normalizedPattern
      .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, "[^/]*");
    return new RegExp(`^${escaped}$`).test(normalizedIncoming);
  });
}

function sendJson(socket: WebSocket, payload: Record<string, unknown>): void {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(payload));
  }
}

function sendError(
  socket: WebSocket,
  code: SignallingErrorCode,
  message: string
): void {
  sendJson(socket, { type: "error", code, message });
}

function toPeerDescriptor(slot: PeerSlot) {
  return {
    peerId: slot.peerId,
    role: slot.role,
    name: slot.name,
    connected: slot.connected,
  };
}

export function createSignallingServer(
  config: SignallingConfig
): SignallingServerInstance {
  const roomManager = new RoomManager(config);
  const connectionLimiter = new SlidingWindowRateLimiter(
    60_000,
    config.rateLimitConnectionsPerMin
  );
  const socketLimiters = new WeakMap<WebSocket, SlidingWindowRateLimiter>();
  const authFailures = new FailureBackoffTracker(6, 60_000);

  if (
    process.env.NODE_ENV === "production" &&
    config.allowedOrigins.length === 0
  ) {
    logEvent("warn", "allowed_origins_unconfigured", {
      message:
        "ALLOWED_ORIGINS is empty in production; configure it with your Vercel origin (e.g. https://your-app.vercel.app).",
    });
  }

  const httpServer = http.createServer(
    (req: IncomingMessage, res: ServerResponse) => {
      const origin = req.headers.origin;
      const originAllowed = isOriginAllowed(origin, config.allowedOrigins);
      const reqPath = req.url?.split("?")[0];

      if (reqPath === "/health") {
        // /health exposes no secrets or room data; allow CORS from any origin
        // so browser diagnostics never stall in an opaque CORS retry loop while
        // reporting `originAllowed` for WebSocket upgrade readiness.
        res.setHeader("Access-Control-Allow-Origin", origin || "*");
        if (origin) {
          res.setHeader("Vary", "Origin");
        }
      } else if (origin && originAllowed) {
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Vary", "Origin");
      }

      if (
        req.method === "OPTIONS" &&
        (reqPath === "/health" || (origin && originAllowed))
      ) {
        res.writeHead(204, {
          "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Cache-Control, Pragma",
        });
        res.end();
        return;
      }

      if (
        reqPath === "/health" &&
        (req.method === "GET" || req.method === "HEAD")
      ) {
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        });
        if (req.method === "HEAD") {
          res.end();
          return;
        }
        res.end(
          JSON.stringify({
            status: "ok",
            service: "droplink-signalling",
            activeRooms: roomManager.size,
            turnConfigured:
              config.turnUrls.length > 0 &&
              (Boolean(config.turnSharedSecret) ||
                Boolean(config.turnStaticUsername)),
            originAllowed: origin ? originAllowed : true,
            uptimeSec: Math.floor(process.uptime()),
          })
        );
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
    }
  );

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: config.maxWsPayloadBytes,
  });

  httpServer.on("upgrade", (req, socket, head) => {
    const ip = getClientIp(req);
    const origin = req.headers.origin;

    if (!isOriginAllowed(origin, config.allowedOrigins)) {
      logEvent("warn", "ws_origin_rejected", { ip, origin });
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }

    if (!connectionLimiter.allow(ip)) {
      logEvent("warn", "ws_connection_rate_limited", { ip });
      socket.write("HTTP/1.1 429 Too Many Requests\r\n\r\n");
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      const extWs = ws as ExtendedWebSocket;
      extWs.isAlive = true;
      extWs.clientIp = ip;
      wss.emit("connection", extWs, req);
    });
  });

  wss.on("connection", (ws: ExtendedWebSocket) => {
    const ip = ws.clientIp || "unknown";
    socketLimiters.set(
      ws,
      new SlidingWindowRateLimiter(10_000, config.rateLimitMessagesPer10s)
    );

    ws.on("pong", () => {
      ws.isAlive = true;
    });

    ws.on("message", (rawData, isBinary) => {
      // Strictly reject binary messages on signalling server: file chunks never pass here!
      if (isBinary) {
        sendError(
          ws,
          "INVALID_MESSAGE",
          "Binary payloads are not permitted on the signalling server."
        );
        ws.close(1003, "Binary signalling not allowed");
        return;
      }

      const limiter = socketLimiters.get(ws);
      if (limiter && !limiter.allow("msg")) {
        logEvent("warn", "ws_message_rate_limited", { ip });
        sendError(
          ws,
          "RATE_LIMITED",
          "Too many signalling messages. Please slow down."
        );
        return;
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawData.toString("utf8"));
      } catch {
        sendError(ws, "INVALID_MESSAGE", "Malformed JSON message.");
        return;
      }

      const validation = ClientMessageSchema.safeParse(parsedJson);
      if (!validation.success) {
        sendError(ws, "INVALID_MESSAGE", "Invalid signalling message schema.");
        return;
      }

      const msg = validation.data;

      switch (msg.type) {
        case "ping": {
          sendJson(ws, {
            type: "pong",
            ts: msg.ts ?? Date.now(),
            serverTs: Date.now(),
          });
          return;
        }

        case "create-room": {
          // If socket was already in a room, leave previous gracefully
          const prev = roomManager.handleDisconnect(ws, true);
          if (prev) {
            for (const other of prev.otherPeers) {
              if (other.socket) {
                sendJson(other.socket, {
                  type: "peer-left",
                  roomId: prev.roomId,
                  role: prev.role,
                  peerId: prev.peerId,
                });
              }
            }
          }

          const created = roomManager.createRoom(ws, {
            peerName: msg.peerName,
            password: msg.password,
            maxParticipants: msg.maxParticipants,
          });
          logEvent("info", "room_created", {
            roomId: created.room.roomId,
            hasPassword: Boolean(msg.password),
            maxParticipants: created.maxParticipants,
          });
          sendJson(ws, {
            type: "room-created",
            roomId: created.room.roomId,
            joinToken: created.joinToken,
            peerId: created.peerId,
            role: "host" satisfies PeerRole,
            reconnectToken: created.reconnectToken,
            expiresAt: created.expiresAt,
            requiresPassword: Boolean(msg.password),
            maxParticipants: created.maxParticipants,
            maxAllowedParticipants: created.maxAllowedParticipants,
          });
          return;
        }

        case "room-info": {
          const authKey = `${ip}:${msg.roomId}`;
          if (authFailures.isBlocked(authKey)) {
            sendError(
              ws,
              "AUTH_LOCKED",
              "Too many invalid attempts. Please wait before retrying."
            );
            return;
          }

          const info = roomManager.getRoomInfo(msg.roomId, msg.joinToken);
          if (!info.ok) {
            if (info.code === "INVALID_TOKEN") {
              authFailures.recordFailure(authKey);
            }
            sendError(ws, info.code, info.message);
            return;
          }

          sendJson(ws, {
            type: "room-info",
            ...info,
          });
          return;
        }

        case "join-room": {
          const authKey = `${ip}:${msg.roomId}`;
          if (authFailures.isBlocked(authKey)) {
            sendError(
              ws,
              "AUTH_LOCKED",
              "Too many failed authentication attempts. Please wait."
            );
            return;
          }

          const outcome = roomManager.joinRoom(ws, {
            roomId: msg.roomId,
            joinToken: msg.joinToken,
            password: msg.password,
            peerName: msg.peerName,
            reconnectToken: msg.reconnectToken,
          });

          if (!outcome.ok) {
            if (
              outcome.code === "INVALID_TOKEN" ||
              outcome.code === "INVALID_PASSWORD"
            ) {
              authFailures.recordFailure(authKey);
              logEvent("warn", "room_auth_failed", {
                roomId: msg.roomId,
                code: outcome.code,
                ip,
              });
            }
            sendError(ws, outcome.code, outcome.message);
            return;
          }

          authFailures.recordSuccess(authKey);

          if (outcome.replacedSocket) {
            sendJson(outcome.replacedSocket, {
              type: "session-replaced",
              roomId: outcome.room.roomId,
            });
            outcome.replacedSocket.close(1000, "Session reconnected elsewhere");
          }

          logEvent("info", "peer_joined", {
            roomId: outcome.room.roomId,
            role: outcome.role,
            reconnected: outcome.reconnected,
            participantCount:
              outcome.otherPeers.filter((p) => p.connected).length + 1,
            maxParticipants: outcome.maxParticipants,
          });

          sendJson(ws, {
            type: "room-joined",
            roomId: outcome.room.roomId,
            role: outcome.role,
            peerId: outcome.peerId,
            reconnectToken: outcome.reconnectToken,
            reconnected: outcome.reconnected,
            expiresAt: outcome.room.expiresAt,
            maxParticipants: outcome.maxParticipants,
            maxAllowedParticipants: outcome.maxAllowedParticipants,
            peer: outcome.otherPeer ? toPeerDescriptor(outcome.otherPeer) : null,
            peers: outcome.otherPeers.map(toPeerDescriptor),
          });

          const selfDescriptor = {
            peerId: outcome.peerId,
            role: outcome.role,
            name: outcome.peerName,
            connected: true,
          };

          for (const other of outcome.otherPeers) {
            if (other.socket && other.connected) {
              sendJson(other.socket, {
                type: outcome.reconnected ? "peer-reconnected" : "peer-joined",
                roomId: outcome.room.roomId,
                peer: selfDescriptor,
              });
            }
          }
          return;
        }

        case "set-room-capacity": {
          const updated = roomManager.setRoomCapacity(
            ws,
            msg.roomId,
            msg.maxParticipants
          );
          if (!updated.ok) {
            sendError(ws, updated.code, updated.message);
            return;
          }
          logEvent("info", "room_capacity_updated", {
            roomId: updated.room.roomId,
            maxParticipants: updated.maxParticipants,
          });
          for (const sock of updated.notifySockets) {
            sendJson(sock, {
              type: "room-updated",
              roomId: updated.room.roomId,
              maxParticipants: updated.maxParticipants,
              maxAllowedParticipants: updated.maxAllowedParticipants,
            });
          }
          return;
        }

        case "signal": {
          const session = roomManager.getSocketSession(ws);
          if (!session || session.room.roomId !== msg.roomId) {
            sendError(
              ws,
              "NOT_IN_ROOM",
              "You are not an active participant in this room."
            );
            return;
          }

          roomManager.touchRoom(session.room);
          const targetOutcome = roomManager.getTargetPeer(
            session.room,
            session.peerId,
            msg.toPeerId
          );
          if (!targetOutcome.ok) {
            sendError(ws, targetOutcome.code, targetOutcome.message);
            return;
          }

          sendJson(targetOutcome.peer.socket!, {
            type: "signal",
            roomId: session.room.roomId,
            fromPeerId: session.peerId,
            fromRole: session.role,
            toPeerId: targetOutcome.peer.peerId,
            kind: msg.kind,
            ...(msg.sdp !== undefined ? { sdp: msg.sdp } : {}),
            ...(msg.candidate !== undefined
              ? { candidate: msg.candidate }
              : {}),
          });
          return;
        }

        case "request-turn": {
          const session = roomManager.getSocketSession(ws);
          if (!session || session.room.roomId !== msg.roomId) {
            sendError(
              ws,
              "NOT_IN_ROOM",
              "Valid room membership is required for TURN credentials."
            );
            return;
          }
          roomManager.touchRoom(session.room);
          const turn = generateEphemeralTurnCredentials(config);
          logEvent("info", "turn_credentials_issued", {
            roomId: session.room.roomId,
            role: session.role,
            relayAvailable: turn.relayAvailable,
            ephemeral: turn.ephemeral,
          });
          sendJson(ws, {
            type: "turn-credentials",
            roomId: session.room.roomId,
            ...turn,
          });
          return;
        }

        case "update-peer": {
          const updated = roomManager.updatePeerName(
            ws,
            msg.roomId,
            msg.peerName
          );
          if (!updated) {
            sendError(ws, "NOT_IN_ROOM", "Not in this room.");
            return;
          }
          for (const other of updated.otherPeers) {
            if (other.socket && other.connected) {
              sendJson(other.socket, {
                type: "peer-updated",
                roomId: updated.room.roomId,
                peerId: updated.peerId,
                role: updated.role,
                name: msg.peerName,
              });
            }
          }
          return;
        }

        case "leave-room": {
          const outcome = roomManager.handleDisconnect(ws, true);
          if (!outcome) return;
          for (const other of outcome.otherPeers) {
            if (other.socket) {
              sendJson(other.socket, {
                type: "peer-left",
                roomId: outcome.roomId,
                role: outcome.role,
                peerId: outcome.peerId,
              });
            }
          }
          return;
        }

        case "close-room": {
          const closed = roomManager.closeRoom(ws, msg.roomId);
          if (!closed.ok) {
            sendError(ws, closed.code, closed.message);
            return;
          }
          logEvent("info", "room_closed", { roomId: msg.roomId });
          for (const other of closed.otherPeers) {
            if (other.socket) {
              sendJson(other.socket, {
                type: "room-closed",
                roomId: msg.roomId,
                reason: "closed-by-peer",
              });
            }
          }
          sendJson(ws, {
            type: "room-closed",
            roomId: msg.roomId,
            reason: "closed-by-self",
          });
          return;
        }
      }
    });

    ws.on("close", () => {
      const outcome = roomManager.handleDisconnect(ws, false);
      if (outcome) {
        for (const other of outcome.otherPeers) {
          if (other.socket) {
            sendJson(other.socket, {
              type: "peer-disconnected",
              roomId: outcome.roomId,
              role: outcome.role,
              peerId: outcome.peerId,
              reconnectGraceMs: config.senderReconnectGraceMs,
            });
          }
        }
      }
    });

    ws.on("error", (err) => {
      logEvent("warn", "ws_socket_error", {
        ip,
        message: err.message,
      });
    });
  });

  const heartbeatTimer = setInterval(() => {
    for (const client of wss.clients) {
      const ext = client as ExtendedWebSocket;
      if (ext.isAlive === false) {
        ext.terminate();
        continue;
      }
      ext.isAlive = false;
      ext.ping();
    }
  }, config.heartbeatIntervalMs);

  const sweepTimer = setInterval(() => {
    const { expiredRooms, evictedPeers } = roomManager.sweepExpiredRooms();
    for (const entry of expiredRooms) {
      logEvent("info", "room_expired", {
        roomId: entry.roomId,
        reason: entry.reason,
      });
      for (const sock of entry.notifySockets) {
        sendJson(sock, {
          type: "room-closed",
          roomId: entry.roomId,
          reason: entry.reason,
        });
      }
    }
    for (const evicted of evictedPeers) {
      for (const sock of evicted.notifySockets) {
        sendJson(sock, {
          type: "peer-left",
          roomId: evicted.roomId,
          role: evicted.role,
          peerId: evicted.peerId,
        });
      }
    }
    connectionLimiter.prune();
    authFailures.prune();
  }, 15_000);

  return {
    httpServer,
    wss,
    roomManager,
    start: () =>
      new Promise((resolve) => {
        httpServer.listen(config.port, config.host, () => {
          const addr = httpServer.address();
          const actualPort =
            typeof addr === "object" && addr ? addr.port : config.port;
          logEvent("info", "server_started", {
            host: config.host,
            port: actualPort,
          });
          resolve({ port: actualPort, host: config.host });
        });
      }),
    stop: () =>
      new Promise((resolve) => {
        clearInterval(heartbeatTimer);
        clearInterval(sweepTimer);
        for (const client of wss.clients) {
          client.close(1001, "Server shutting down");
          client.terminate();
        }
        wss.close(() => {
          httpServer.closeAllConnections?.();
          httpServer.close(() => {
            logEvent("info", "server_stopped");
            resolve();
          });
        });
      }),
  };
}
