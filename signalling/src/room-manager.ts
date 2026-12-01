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
  host: PeerSlot;
  guest: PeerSlot | null;
}

export interface RoomCreationResult {
  room: RoomRecord;
  joinToken: string;
  peerId: string;
  reconnectToken: string;
  expiresAt: number;
}

export type JoinRoomOutcome =
  | {
      ok: true;
      room: RoomRecord;
      role: PeerRole;
      peerId: string;
      reconnectToken: string;
      reconnected: boolean;
      replacedSocket: WebSocket | null;
      otherPeer: PeerSlot | null;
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
      isFull: boolean;
      expiresAt: number;
    }
  | {
      ok: false;
      code: SignallingErrorCode;
      message: string;
    };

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

  createRoom(
    socket: WebSocket,
    options?: { peerName?: string; password?: string }
  ): RoomCreationResult {
    const now = Date.now();
    const roomId = generateId(16);
    const joinToken = generateId(24);
    const reconnectToken = generateId(24);
    const peerId = `host-${generateId(8)}`;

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

    const room: RoomRecord = {
      roomId,
      joinTokenHash: sha256Hex(joinToken),
      passwordSalt,
      passwordHash,
      createdAt: now,
      lastActivityAt: now,
      expiresAt: now + this.config.roomIdleTtlMs,
      host: hostSlot,
      guest: null,
    };

    this.rooms.set(roomId, room);
    this.socketToSession.set(socket, { roomId, role: "host", peerId });

    return {
      room,
      joinToken,
      peerId,
      reconnectToken,
      expiresAt: room.expiresAt,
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

    return {
      ok: true,
      roomId: room.roomId,
      requiresPassword: Boolean(room.passwordHash),
      senderOnline: room.host.connected,
      hostName: room.host.name,
      guestConnected: Boolean(room.guest?.connected),
      isFull: Boolean(room.host.connected && room.guest?.connected),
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

    // Reconnection path first: check if reconnectToken matches host or guest slot
    if (params.reconnectToken) {
      const providedHash = sha256Hex(params.reconnectToken);
      if (constantTimeHexEqual(providedHash, room.host.reconnectTokenHash)) {
        const replacedSocket =
          room.host.socket && room.host.socket !== socket
            ? room.host.socket
            : null;
        if (replacedSocket) {
          this.socketToSession.delete(replacedSocket);
        }
        room.host.socket = socket;
        room.host.connected = true;
        room.host.disconnectedAt = null;
        if (params.peerName?.trim()) {
          room.host.name = params.peerName.trim();
        }
        this.touchRoom(room, now);
        this.socketToSession.set(socket, {
          roomId: room.roomId,
          role: "host",
          peerId: room.host.peerId,
        });
        return {
          ok: true,
          room,
          role: "host",
          peerId: room.host.peerId,
          reconnectToken: params.reconnectToken,
          reconnected: true,
          replacedSocket,
          otherPeer: room.guest,
        };
      }

      if (
        room.guest &&
        constantTimeHexEqual(providedHash, room.guest.reconnectTokenHash)
      ) {
        const replacedSocket =
          room.guest.socket && room.guest.socket !== socket
            ? room.guest.socket
            : null;
        if (replacedSocket) {
          this.socketToSession.delete(replacedSocket);
        }
        room.guest.socket = socket;
        room.guest.connected = true;
        room.guest.disconnectedAt = null;
        if (params.peerName?.trim()) {
          room.guest.name = params.peerName.trim();
        }
        this.touchRoom(room, now);
        this.socketToSession.set(socket, {
          roomId: room.roomId,
          role: "guest",
          peerId: room.guest.peerId,
        });
        return {
          ok: true,
          room,
          role: "guest",
          peerId: room.guest.peerId,
          reconnectToken: params.reconnectToken,
          reconnected: true,
          replacedSocket,
          otherPeer: room.host,
        };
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

    // Enforce sender availability for new joins (closing sender app makes sharing unavailable)
    if (!room.host.connected && !room.guest) {
      return {
        ok: false,
        code: "SENDER_OFFLINE",
        message: "The sender is currently offline or closed this session.",
      };
    }

    // Enforce maximum 2 participants per room
    if (room.guest && room.guest.connected) {
      return {
        ok: false,
        code: "ROOM_FULL",
        message: "This room already has the maximum of 2 participants.",
      };
    }

    // Allow filling guest slot if previously left or never joined
    const reconnectToken = generateId(24);
    const peerId = `guest-${generateId(8)}`;
    const guestSlot: PeerSlot = {
      peerId,
      role: "guest",
      name: params.peerName?.trim() || "Recipient",
      reconnectTokenHash: sha256Hex(reconnectToken),
      socket,
      connected: true,
      disconnectedAt: null,
    };

    room.guest = guestSlot;
    this.touchRoom(room, now);
    this.socketToSession.set(socket, {
      roomId: room.roomId,
      role: "guest",
      peerId,
    });

    return {
      ok: true,
      room,
      role: "guest",
      peerId,
      reconnectToken,
      reconnected: false,
      replacedSocket: null,
      otherPeer: room.host,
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

  getOtherPeer(room: RoomRecord, role: PeerRole): PeerSlot | null {
    return role === "host" ? room.guest : room.host;
  }

  updatePeerName(
    socket: WebSocket,
    roomId: string,
    peerName: string
  ): { room: RoomRecord; role: PeerRole; otherPeer: PeerSlot | null } | null {
    const session = this.getSocketSession(socket);
    if (!session || session.room.roomId !== roomId) return null;
    const slot =
      session.role === "host" ? session.room.host : session.room.guest;
    if (!slot) return null;
    slot.name = peerName.trim();
    this.touchRoom(session.room);
    return {
      room: session.room,
      role: session.role,
      otherPeer: this.getOtherPeer(session.room, session.role),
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
    roomDeleted: boolean;
  } | null {
    const session = this.getSocketSession(socket);
    if (!session) return null;

    const { room, role, peerId } = session;
    this.socketToSession.delete(socket);
    const now = Date.now();

    if (role === "host") {
      if (room.host.socket !== socket) return null;
      room.host.socket = null;
      room.host.connected = false;
      room.host.disconnectedAt = now;

      // If guest already left or never joined and host explicitly left, delete immediately
      if (gracefulLeave && (!room.guest || !room.guest.connected)) {
        this.rooms.delete(room.roomId);
        return {
          roomId: room.roomId,
          role,
          peerId,
          otherPeer: null,
          roomDeleted: true,
        };
      }

      // If both participants are disconnected, delete immediately
      if (!room.guest || !room.guest.connected) {
        // Keep short grace window if accidental disconnect so refresh can recover,
        // unless gracefulLeave was sent
        if (gracefulLeave) {
          this.rooms.delete(room.roomId);
          return {
            roomId: room.roomId,
            role,
            peerId,
            otherPeer: null,
            roomDeleted: true,
          };
        }
      }

      return {
        roomId: room.roomId,
        role,
        peerId,
        otherPeer: room.guest?.connected ? room.guest : null,
        roomDeleted: false,
      };
    }

    // Guest disconnected
    if (!room.guest || room.guest.socket !== socket) return null;
    room.guest.socket = null;
    room.guest.connected = false;
    room.guest.disconnectedAt = now;

    if (gracefulLeave) {
      // Allow a new guest to join if host is still active
      room.guest = null;
    }

    if (!room.host.connected && !room.guest?.connected && gracefulLeave) {
      this.rooms.delete(room.roomId);
      return {
        roomId: room.roomId,
        role,
        peerId,
        otherPeer: null,
        roomDeleted: true,
      };
    }

    return {
      roomId: room.roomId,
      role,
      peerId,
      otherPeer: room.host.connected ? room.host : null,
      roomDeleted: false,
    };
  }

  closeRoom(socket: WebSocket, roomId: string): PeerSlot | null {
    const session = this.getSocketSession(socket);
    if (!session || session.room.roomId !== roomId) return null;
    const { room, role } = session;
    const otherPeer = this.getOtherPeer(room, role);

    if (room.host.socket) this.socketToSession.delete(room.host.socket);
    if (room.guest?.socket) this.socketToSession.delete(room.guest.socket);
    this.rooms.delete(room.roomId);

    return otherPeer;
  }

  sweepExpiredRooms(now = Date.now()): Array<{
    roomId: string;
    reason: string;
    notifySockets: WebSocket[];
  }> {
    const expired: Array<{
      roomId: string;
      reason: string;
      notifySockets: WebSocket[];
    }> = [];

    for (const [roomId, room] of this.rooms.entries()) {
      let reason: string | null = null;

      if (now >= room.expiresAt || now >= room.createdAt + this.config.roomMaxTtlMs) {
        reason = "session-expired";
      } else if (!room.host.connected && !room.guest?.connected) {
        const hostDownFor = room.host.disconnectedAt
          ? now - room.host.disconnectedAt
          : 0;
        const guestDownFor = room.guest?.disconnectedAt
          ? now - room.guest.disconnectedAt
          : Infinity;
        if (
          Math.min(hostDownFor, guestDownFor) >=
          this.config.senderReconnectGraceMs
        ) {
          reason = "all-peers-disconnected";
        }
      } else if (
        !room.host.connected &&
        room.host.disconnectedAt &&
        now - room.host.disconnectedAt >= this.config.senderReconnectGraceMs
      ) {
        reason = "sender-offline-timeout";
      }

      if (reason) {
        const notifySockets: WebSocket[] = [];
        if (room.host.socket) {
          notifySockets.push(room.host.socket);
          this.socketToSession.delete(room.host.socket);
        }
        if (room.guest?.socket) {
          notifySockets.push(room.guest.socket);
          this.socketToSession.delete(room.guest.socket);
        }
        this.rooms.delete(roomId);
        expired.push({ roomId, reason, notifySockets });
      }
    }

    return expired;
  }
}
