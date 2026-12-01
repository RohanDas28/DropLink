import {
  createHash,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import type { WebSocket } from "ws";
import type { SignallingConfig } from "./config.js";
import type { PeerRole, SignallingErrorCode } from "./protocol.js";

export interface PeerSlot {
  peerId: string;
  role: PeerRole;
  name: string;
  reconnectTokenHash: string;
  socket: WebSocket | null;
  connected: boolean;
  disconnectedAt: number | null;
}

export interface RoomRecord {
  roomId: string;
  joinTokenHash: string;
  passwordSalt: string | null;
  passwordHash: string | null;
  createdAt: number;
  lastActivityAt: number;
  expiresAt: number;
  maxParticipants: number;
  hostPeerId: string;
  peers: Map<string, PeerSlot>;
}

export interface RoomCreationResult {
  room: RoomRecord;
  joinToken: string;
  peerId: string;
  reconnectToken: string;
  expiresAt: number;
  maxParticipants: number;
  maxAllowedParticipants: number;
}

export type JoinRoomOutcome =
  | {
      ok: true;
      room: RoomRecord;
      role: PeerRole;
      peerId: string;
      peerName: string;
      reconnectToken: string;
      reconnected: boolean;
      replacedSocket: WebSocket | null;
      otherPeer: PeerSlot | null;
      otherPeers: PeerSlot[];
      maxParticipants: number;
      maxAllowedParticipants: number;
    }
  | {
      ok: false;
      code: SignallingErrorCode;
      message: string;
    };

export type RoomInfoOutcome =
  | {
      ok: true;
      roomId: string;
      requiresPassword: boolean;
      senderOnline: boolean;
      hostName: string;
      guestConnected: boolean;
      participantCount: number;
      maxParticipants: number;
      maxAllowedParticipants: number;
      isFull: boolean;
      expiresAt: number;
    }
  | {
      ok: false;
      code: SignallingErrorCode;
      message: string;
    };

export type SetRoomCapacityOutcome =
  | {
      ok: true;
      room: RoomRecord;
      maxParticipants: number;
      maxAllowedParticipants: number;
      notifySockets: WebSocket[];
    }
  | {
      ok: false;
      code: SignallingErrorCode;
      message: string;
    };

export type TargetPeerOutcome =
  | { ok: true; peer: PeerSlot }
  | { ok: false; code: SignallingErrorCode; message: string };

export type CloseRoomOutcome =
  | { ok: true; otherPeers: PeerSlot[] }
  | { ok: false; code: SignallingErrorCode; message: string };

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function hashPassword(password: string, saltHex: string): string {
  return scryptSync(password, saltHex, 32).toString("hex");
}

function constantTimeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  const bufA = Buffer.from(a, "hex");
  const bufB = Buffer.from(b, "hex");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function generateId(bytes = 16): string {
  return randomBytes(bytes).toString("base64url");
}

export class RoomManager {
  private readonly rooms = new Map<string, RoomRecord>();
  private readonly socketToSession = new WeakMap<
    WebSocket,
    { roomId: string; role: PeerRole; peerId: string }
  >();
  private readonly config: SignallingConfig;

  constructor(config: SignallingConfig) {
    this.config = config;
  }

  get size(): number {
    return this.rooms.size;
  }

  private getMaxAllowedParticipants(): number {
    return Math.min(50, Math.max(2, this.config.maxRoomParticipants || 10));
  }

  private getHost(room: RoomRecord): PeerSlot {
    return room.peers.get(room.hostPeerId)!;
  }

  createRoom(
    socket: WebSocket,
    options?: {
      peerName?: string;
      password?: string;
      maxParticipants?: number;
    }
  ): RoomCreationResult {
    const now = Date.now();
    const roomId = generateId(16);
    const joinToken = generateId(24);
    const reconnectToken = generateId(24);
    const peerId = `host-${generateId(8)}`;
    const maxAllowed = this.getMaxAllowedParticipants();
    const requestedMax = options?.maxParticipants ?? 2;
    const maxParticipants = Math.min(
      maxAllowed,
      Math.max(2, Math.trunc(requestedMax))
    );

    let passwordSalt: string | null = null;
    let passwordHash: string | null = null;
    if (options?.password) {
      passwordSalt = randomBytes(16).toString("hex");
      passwordHash = hashPassword(options.password, passwordSalt);
    }

    const hostSlot: PeerSlot = {
      peerId,
      role: "host",
      name: options?.peerName?.trim() || "Sender",
      reconnectTokenHash: sha256Hex(reconnectToken),
      socket,
      connected: true,
      disconnectedAt: null,
    };

    const peers = new Map<string, PeerSlot>([[peerId, hostSlot]]);

    const room: RoomRecord = {
      roomId,
      joinTokenHash: sha256Hex(joinToken),
      passwordSalt,
      passwordHash,
      createdAt: now,
      lastActivityAt: now,
      expiresAt: now + this.config.roomIdleTtlMs,
      maxParticipants,
      hostPeerId: peerId,
      peers,
    };

    this.rooms.set(roomId, room);
    this.socketToSession.set(socket, { roomId, role: "host", peerId });

    return {
      room,
      joinToken,
      peerId,
      reconnectToken,
      expiresAt: room.expiresAt,
      maxParticipants,
      maxAllowedParticipants: maxAllowed,
    };
  }

  getRoomInfo(roomId: string, joinToken: string): RoomInfoOutcome {
    const room = this.rooms.get(roomId);
    if (!room) {
      return {
        ok: false,
        code: "ROOM_NOT_FOUND",
        message: "Transfer session not found or has expired.",
      };
    }

    if (!constantTimeHexEqual(sha256Hex(joinToken), room.joinTokenHash)) {
      return {
        ok: false,
        code: "INVALID_TOKEN",
        message: "Invalid room access token.",
      };
    }

    const host = this.getHost(room);
    const connectedPeers = Array.from(room.peers.values()).filter(
      (p) => p.connected
    );
    const otherConnected = connectedPeers.filter(
      (p) => p.peerId !== room.hostPeerId
    );

    return {
      ok: true,
      roomId: room.roomId,
      requiresPassword: Boolean(room.passwordHash),
      senderOnline: host.connected,
      hostName: host.name,
      guestConnected: otherConnected.length > 0,
      participantCount: connectedPeers.length,
      maxParticipants: room.maxParticipants,
      maxAllowedParticipants: this.getMaxAllowedParticipants(),
      isFull: connectedPeers.length >= room.maxParticipants,
      expiresAt: room.expiresAt,
    };
  }

  joinRoom(
    socket: WebSocket,
    params: {
      roomId: string;
      joinToken: string;
      password?: string;
      peerName?: string;
      reconnectToken?: string;
    }
  ): JoinRoomOutcome {
    const now = Date.now();
    const room = this.rooms.get(params.roomId);
    if (!room) {
      return {
        ok: false,
        code: "ROOM_NOT_FOUND",
        message: "Transfer room does not exist or has expired.",
      };
    }

    if (
      !constantTimeHexEqual(sha256Hex(params.joinToken), room.joinTokenHash)
    ) {
      return {
        ok: false,
        code: "INVALID_TOKEN",
        message: "Invalid room access token.",
      };
    }

    const maxAllowed = this.getMaxAllowedParticipants();

    // Reconnection path first: check if reconnectToken matches any peer slot in this room
    if (params.reconnectToken) {
      const providedHash = sha256Hex(params.reconnectToken);
      for (const slot of room.peers.values()) {
        if (constantTimeHexEqual(providedHash, slot.reconnectTokenHash)) {
          const replacedSocket =
            slot.socket && slot.socket !== socket ? slot.socket : null;
          if (replacedSocket) {
            this.socketToSession.delete(replacedSocket);
          }
          slot.socket = socket;
          slot.connected = true;
          slot.disconnectedAt = null;
          if (params.peerName?.trim()) {
            slot.name = params.peerName.trim();
          }
          this.touchRoom(room, now);
          this.socketToSession.set(socket, {
            roomId: room.roomId,
            role: slot.role,
            peerId: slot.peerId,
          });
          const otherPeers = this.getOtherPeers(room, slot.peerId);
          return {
            ok: true,
            room,
            role: slot.role,
            peerId: slot.peerId,
            peerName: slot.name,
            reconnectToken: params.reconnectToken,
            reconnected: true,
            replacedSocket,
            otherPeer:
              otherPeers.find((p) => p.connected) ?? otherPeers[0] ?? null,
            otherPeers,
            maxParticipants: room.maxParticipants,
            maxAllowedParticipants: maxAllowed,
          };
        }
      }
    }

    // New guest join path: verify password if configured
    if (room.passwordHash && room.passwordSalt) {
      if (!params.password) {
        return {
          ok: false,
          code: "PASSWORD_REQUIRED",
          message: "This transfer session requires a password.",
        };
      }
      const suppliedHash = hashPassword(params.password, room.passwordSalt);
      if (!constantTimeHexEqual(suppliedHash, room.passwordHash)) {
        return {
          ok: false,
          code: "INVALID_PASSWORD",
          message: "Incorrect session password.",
        };
      }
    }

    const host = this.getHost(room);
    const connectedPeers = Array.from(room.peers.values()).filter(
      (p) => p.connected
    );

    // Enforce sender availability for new joins when room has no active peers
    if (!host.connected && connectedPeers.length === 0) {
      return {
        ok: false,
        code: "SENDER_OFFLINE",
        message: "The sender is currently offline or closed this session.",
      };
    }

    // Enforce configurable participant limit per room
    if (connectedPeers.length >= room.maxParticipants) {
      return {
        ok: false,
        code: "ROOM_FULL",
        message: `This room has reached its limit of ${room.maxParticipants} participants. Ask the host to allow more people.`,
      };
    }

    const reconnectToken = generateId(24);
    const peerId = `guest-${generateId(8)}`;
    const defaultGuestName =
      room.maxParticipants <= 2 && connectedPeers.length <= 1
        ? "Recipient"
        : `Peer ${connectedPeers.length + 1}`;
    const guestSlot: PeerSlot = {
      peerId,
      role: "guest",
      name: params.peerName?.trim() || defaultGuestName,
      reconnectTokenHash: sha256Hex(reconnectToken),
      socket,
      connected: true,
      disconnectedAt: null,
    };

    room.peers.set(peerId, guestSlot);
    this.touchRoom(room, now);
    this.socketToSession.set(socket, {
      roomId: room.roomId,
      role: "guest",
      peerId,
    });

    const otherPeers = this.getOtherPeers(room, peerId);
    return {
      ok: true,
      room,
      role: "guest",
      peerId,
      peerName: guestSlot.name,
      reconnectToken,
      reconnected: false,
      replacedSocket: null,
      otherPeer: otherPeers.find((p) => p.connected) ?? otherPeers[0] ?? null,
      otherPeers,
      maxParticipants: room.maxParticipants,
      maxAllowedParticipants: maxAllowed,
    };
  }

  getSocketSession(
    socket: WebSocket
  ): { room: RoomRecord; role: PeerRole; peerId: string } | null {
    const binding = this.socketToSession.get(socket);
    if (!binding) return null;
    const room = this.rooms.get(binding.roomId);
    if (!room) {
      this.socketToSession.delete(socket);
      return null;
    }
    return { room, role: binding.role, peerId: binding.peerId };
  }

  getOtherPeers(room: RoomRecord, excludePeerId: string): PeerSlot[] {
    const result: PeerSlot[] = [];
    for (const slot of room.peers.values()) {
      if (slot.peerId !== excludePeerId) {
        result.push(slot);
      }
    }
    return result;
  }

  getOtherConnectedPeers(room: RoomRecord, excludePeerId: string): PeerSlot[] {
    return this.getOtherPeers(room, excludePeerId).filter(
      (p) => p.connected && p.socket !== null
    );
  }

  getTargetPeer(
    room: RoomRecord,
    senderPeerId: string,
    toPeerId?: string
  ): TargetPeerOutcome {
    if (toPeerId) {
      if (toPeerId === senderPeerId) {
        return {
          ok: false,
          code: "INVALID_MESSAGE",
          message: "Cannot send signalling payload to self.",
        };
      }
      const target = room.peers.get(toPeerId);
      if (!target || !target.connected || !target.socket) {
        return {
          ok: false,
          code: "PEER_UNAVAILABLE",
          message: "Target peer is not currently connected to receive signalling.",
        };
      }
      return { ok: true, peer: target };
    }

    const otherConnected = this.getOtherConnectedPeers(room, senderPeerId);
    if (otherConnected.length === 0) {
      return {
        ok: false,
        code: "PEER_UNAVAILABLE",
        message: "Peer is not currently connected to receive signalling.",
      };
    }
    if (otherConnected.length > 1) {
      return {
        ok: false,
        code: "INVALID_MESSAGE",
        message: "Target peerId (toPeerId) is required in multi-peer rooms.",
      };
    }
    return { ok: true, peer: otherConnected[0]! };
  }

  setRoomCapacity(
    socket: WebSocket,
    roomId: string,
    requestedMax: number
  ): SetRoomCapacityOutcome {
    const session = this.getSocketSession(socket);
    if (!session || session.room.roomId !== roomId) {
      return {
        ok: false,
        code: "NOT_IN_ROOM",
        message: "You are not an active participant in this room.",
      };
    }
    if (session.role !== "host") {
      return {
        ok: false,
        code: "NOT_HOST",
        message: "Only the room host can change the participant limit.",
      };
    }

    const room = session.room;
    const connectedCount = Array.from(room.peers.values()).filter(
      (p) => p.connected
    ).length;
    const maxAllowed = this.getMaxAllowedParticipants();
    const nextMax = Math.min(
      maxAllowed,
      Math.max(2, connectedCount, Math.trunc(requestedMax))
    );

    room.maxParticipants = nextMax;
    this.touchRoom(room);

    const notifySockets: WebSocket[] = [];
    for (const slot of room.peers.values()) {
      if (slot.connected && slot.socket) {
        notifySockets.push(slot.socket);
      }
    }

    return {
      ok: true,
      room,
      maxParticipants: nextMax,
      maxAllowedParticipants: maxAllowed,
      notifySockets,
    };
  }

  updatePeerName(
    socket: WebSocket,
    roomId: string,
    peerName: string
  ): {
    room: RoomRecord;
    role: PeerRole;
    peerId: string;
    otherPeers: PeerSlot[];
  } | null {
    const session = this.getSocketSession(socket);
    if (!session || session.room.roomId !== roomId) return null;
    const slot = session.room.peers.get(session.peerId);
    if (!slot) return null;
    slot.name = peerName.trim();
    this.touchRoom(session.room);
    return {
      room: session.room,
      role: session.role,
      peerId: session.peerId,
      otherPeers: this.getOtherConnectedPeers(session.room, session.peerId),
    };
  }

  touchRoom(room: RoomRecord, now = Date.now()): void {
    room.lastActivityAt = now;
    const maxAllowedExpiry = room.createdAt + this.config.roomMaxTtlMs;
    room.expiresAt = Math.min(
      now + this.config.roomIdleTtlMs,
      maxAllowedExpiry
    );
  }

  handleDisconnect(
    socket: WebSocket,
    gracefulLeave = false
  ): {
    roomId: string;
    role: PeerRole;
    peerId: string;
    otherPeer: PeerSlot | null;
    otherPeers: PeerSlot[];
    roomDeleted: boolean;
  } | null {
    const session = this.getSocketSession(socket);
    if (!session) return null;

    const { room, role, peerId } = session;
    const slot = room.peers.get(peerId);
    if (!slot || slot.socket !== socket) return null;

    this.socketToSession.delete(socket);
    const now = Date.now();

    slot.socket = null;
    slot.connected = false;
    slot.disconnectedAt = now;

    if (gracefulLeave && role === "guest") {
      room.peers.delete(peerId);
    }

    const otherPeers = this.getOtherConnectedPeers(room, peerId);

    if (gracefulLeave && otherPeers.length === 0) {
      this.rooms.delete(room.roomId);
      return {
        roomId: room.roomId,
        role,
        peerId,
        otherPeer: null,
        otherPeers: [],
        roomDeleted: true,
      };
    }

    return {
      roomId: room.roomId,
      role,
      peerId,
      otherPeer: otherPeers[0] ?? null,
      otherPeers,
      roomDeleted: false,
    };
  }

  closeRoom(socket: WebSocket, roomId: string): CloseRoomOutcome {
    const session = this.getSocketSession(socket);
    if (!session || session.room.roomId !== roomId) {
      return {
        ok: false,
        code: "NOT_IN_ROOM",
        message: "You are not an active participant in this room.",
      };
    }
    if (session.role !== "host") {
      return {
        ok: false,
        code: "NOT_HOST",
        message: "Only the room host can end the room for everyone.",
      };
    }

    const { room, peerId } = session;
    const otherPeers = this.getOtherPeers(room, peerId);

    for (const slot of room.peers.values()) {
      if (slot.socket) {
        this.socketToSession.delete(slot.socket);
      }
    }
    this.rooms.delete(room.roomId);

    return { ok: true, otherPeers };
  }

  sweepExpiredRooms(now = Date.now()): {
    expiredRooms: Array<{
      roomId: string;
      reason: string;
      notifySockets: WebSocket[];
    }>;
    evictedPeers: Array<{
      roomId: string;
      peerId: string;
      role: PeerRole;
      notifySockets: WebSocket[];
    }>;
  } {
    const expiredRooms: Array<{
      roomId: string;
      reason: string;
      notifySockets: WebSocket[];
    }> = [];
    const evictedPeers: Array<{
      roomId: string;
      peerId: string;
      role: PeerRole;
      notifySockets: WebSocket[];
    }> = [];

    for (const [roomId, room] of this.rooms.entries()) {
      const host = this.getHost(room);
      const connectedPeers = Array.from(room.peers.values()).filter(
        (p) => p.connected
      );

      let reason: string | null = null;
      if (
        now >= room.expiresAt ||
        now >= room.createdAt + this.config.roomMaxTtlMs
      ) {
        reason = "session-expired";
      } else if (connectedPeers.length === 0) {
        let minDownFor = Infinity;
        for (const p of room.peers.values()) {
          if (p.disconnectedAt !== null) {
            minDownFor = Math.min(minDownFor, now - p.disconnectedAt);
          }
        }
        if (minDownFor >= this.config.senderReconnectGraceMs) {
          reason = "all-peers-disconnected";
        }
      } else if (
        !host.connected &&
        host.disconnectedAt !== null &&
        now - host.disconnectedAt >= this.config.senderReconnectGraceMs
      ) {
        reason = "sender-offline-timeout";
      }

      if (reason) {
        const notifySockets: WebSocket[] = [];
        for (const slot of room.peers.values()) {
          if (slot.socket) {
            notifySockets.push(slot.socket);
            this.socketToSession.delete(slot.socket);
          }
        }
        this.rooms.delete(roomId);
        expiredRooms.push({ roomId, reason, notifySockets });
        continue;
      }

      // Prune stale disconnected guest slots whose reconnect grace window expired
      for (const [peerId, slot] of room.peers.entries()) {
        if (
          slot.role === "guest" &&
          !slot.connected &&
          slot.disconnectedAt !== null &&
          now - slot.disconnectedAt >= this.config.senderReconnectGraceMs
        ) {
          room.peers.delete(peerId);
          const notifySockets = this.getOtherConnectedPeers(room, peerId)
            .map((p) => p.socket!)
            .filter(Boolean);
          if (notifySockets.length > 0) {
            evictedPeers.push({
              roomId,
              peerId,
              role: slot.role,
              notifySockets,
            });
          }
        }
      }
    }

    return { expiredRooms, evictedPeers };
  }
}
