import { createHmac } from "node:crypto";
import type { WebSocket } from "ws";
import { describe, expect, it } from "vitest";
import type { SignallingConfig } from "../../signalling/src/config";
import {
  FailureBackoffTracker,
  SlidingWindowRateLimiter,
} from "../../signalling/src/rate-limiter";
import { RoomManager } from "../../signalling/src/room-manager";
import { generateEphemeralTurnCredentials } from "../../signalling/src/turn";

function makeTestConfig(overrides?: Partial<SignallingConfig>): SignallingConfig {
  return {
    port: 0,
    host: "127.0.0.1",
    allowedOrigins: [],
    maxRoomParticipants: 10,
    roomIdleTtlMs: 60_000,
    roomMaxTtlMs: 120_000,
    senderReconnectGraceMs: 30_000,
    heartbeatIntervalMs: 15_000,
    maxWsPayloadBytes: 65_536,
    rateLimitConnectionsPerMin: 60,
    rateLimitMessagesPer10s: 160,
    turnUrls: ["turn:turn.example.com:3478?transport=udp"],
    turnSharedSecret: "super-secret-coturn-key",
    turnCredentialTtlSeconds: 3600,
    turnStaticUsername: "",
    turnStaticCredential: "",
    ...overrides,
  };
}

function fakeSocket(id: string): WebSocket {
  return { id } as unknown as WebSocket;
}

describe("RoomManager", () => {
  it("enforces token validation, passwords, default 2-participant limit, and reconnection", () => {
    const mgr = new RoomManager(makeTestConfig());
    const hostWs = fakeSocket("host-1");
    const created = mgr.createRoom(hostWs, {
      peerName: "Airtel-Host",
      password: "secret-pass",
    });

    // Wrong token rejected
    const badInfo = mgr.getRoomInfo(
      created.room.roomId,
      "wrong-token-1234567890"
    );
    expect(badInfo.ok).toBe(false);
    if (!badInfo.ok) expect(badInfo.code).toBe("INVALID_TOKEN");

    // Password required
    const guestWs = fakeSocket("guest-1");
    const noPw = mgr.joinRoom(guestWs, {
      roomId: created.room.roomId,
      joinToken: created.joinToken,
    });
    expect(noPw.ok).toBe(false);
    if (!noPw.ok) expect(noPw.code).toBe("PASSWORD_REQUIRED");

    // Wrong password rejected
    const wrongPw = mgr.joinRoom(guestWs, {
      roomId: created.room.roomId,
      joinToken: created.joinToken,
      password: "wrong",
    });
    expect(wrongPw.ok).toBe(false);
    if (!wrongPw.ok) expect(wrongPw.code).toBe("INVALID_PASSWORD");

    // Correct password succeeds
    const joined = mgr.joinRoom(guestWs, {
      roomId: created.room.roomId,
      joinToken: created.joinToken,
      password: "secret-pass",
      peerName: "TataPlay-Guest",
    });
    expect(joined.ok).toBe(true);
    if (!joined.ok) return;
    expect(joined.role).toBe("guest");

    // 3rd participant rejected when room capacity is 2
    const thirdWs = fakeSocket("third-1");
    const full = mgr.joinRoom(thirdWs, {
      roomId: created.room.roomId,
      joinToken: created.joinToken,
      password: "secret-pass",
    });
    expect(full.ok).toBe(false);
    if (!full.ok) expect(full.code).toBe("ROOM_FULL");

    // Host expands capacity live from 2 -> 4 so 3rd participant can join
    const guestExpand = mgr.setRoomCapacity(guestWs, created.room.roomId, 4);
    expect(guestExpand.ok).toBe(false);
    if (!guestExpand.ok) expect(guestExpand.code).toBe("NOT_HOST");

    const hostExpand = mgr.setRoomCapacity(hostWs, created.room.roomId, 4);
    expect(hostExpand.ok).toBe(true);
    if (hostExpand.ok) expect(hostExpand.maxParticipants).toBe(4);

    const thirdJoined = mgr.joinRoom(thirdWs, {
      roomId: created.room.roomId,
      joinToken: created.joinToken,
      password: "secret-pass",
      peerName: "Third-PC",
    });
    expect(thirdJoined.ok).toBe(true);
    if (thirdJoined.ok) {
      expect(thirdJoined.otherPeers).toHaveLength(2);
    }

    // Host reconnects with new socket using reconnectToken
    const hostWs2 = fakeSocket("host-2");
    const reconnected = mgr.joinRoom(hostWs2, {
      roomId: created.room.roomId,
      joinToken: created.joinToken,
      reconnectToken: created.reconnectToken,
    });
    expect(reconnected.ok).toBe(true);
    if (reconnected.ok) {
      expect(reconnected.reconnected).toBe(true);
      expect(reconnected.role).toBe("host");
      expect(reconnected.replacedSocket).toBe(hostWs);
      expect(reconnected.otherPeers).toHaveLength(2);
    }
  });

  it("supports creating multi-peer rooms directly and targeted peer routing", () => {
    const mgr = new RoomManager(makeTestConfig({ maxRoomParticipants: 6 }));
    const hostWs = fakeSocket("host-1");
    const created = mgr.createRoom(hostWs, {
      peerName: "Host",
      maxParticipants: 4,
    });
    expect(created.maxParticipants).toBe(4);

    const g1 = fakeSocket("g1");
    const g2 = fakeSocket("g2");
    const g3 = fakeSocket("g3");
    const g4 = fakeSocket("g4");

    const j1 = mgr.joinRoom(g1, {
      roomId: created.room.roomId,
      joinToken: created.joinToken,
      peerName: "Peer-1",
    });
    const j2 = mgr.joinRoom(g2, {
      roomId: created.room.roomId,
      joinToken: created.joinToken,
      peerName: "Peer-2",
    });
    const j3 = mgr.joinRoom(g3, {
      roomId: created.room.roomId,
      joinToken: created.joinToken,
      peerName: "Peer-3",
    });
    expect(j1.ok && j2.ok && j3.ok).toBe(true);
    if (!j1.ok || !j2.ok) return;

    // 5th participant rejected at capacity 4
    const j4 = mgr.joinRoom(g4, {
      roomId: created.room.roomId,
      joinToken: created.joinToken,
    });
    expect(j4.ok).toBe(false);
    if (!j4.ok) expect(j4.code).toBe("ROOM_FULL");

    // Targeted signal routing
    const missingTarget = mgr.getTargetPeer(created.room, created.peerId);
    expect(missingTarget.ok).toBe(false);

    const targeted = mgr.getTargetPeer(
      created.room,
      created.peerId,
      j2.peerId
    );
    expect(targeted.ok).toBe(true);
    if (targeted.ok) expect(targeted.peer.peerId).toBe(j2.peerId);

    // Guest 1 leaves gracefully -> frees slot for g4
    const left = mgr.handleDisconnect(g1, true);
    expect(left?.roomDeleted).toBe(false);
    const j4Retry = mgr.joinRoom(g4, {
      roomId: created.room.roomId,
      joinToken: created.joinToken,
      peerName: "Peer-4",
    });
    expect(j4Retry.ok).toBe(true);
  });

  it("blocks new joins when sender disconnects and expires stale rooms", () => {
    const cfg = makeTestConfig({ senderReconnectGraceMs: 1000 });
    const mgr = new RoomManager(cfg);
    const hostWs = fakeSocket("host-1");
    const created = mgr.createRoom(hostWs, {});

    // Host drops unexpectedly before guest joins
    mgr.handleDisconnect(hostWs, false);

    // New visitor trying to join sees SENDER_OFFLINE
    const guestWs = fakeSocket("guest-1");
    const attempt = mgr.joinRoom(guestWs, {
      roomId: created.room.roomId,
      joinToken: created.joinToken,
    });
    expect(attempt.ok).toBe(false);
    if (!attempt.ok) expect(attempt.code).toBe("SENDER_OFFLINE");

    // Sweep after grace period expires
    const { expiredRooms } = mgr.sweepExpiredRooms(Date.now() + 5000);
    expect(expiredRooms.map((e) => e.roomId)).toContain(created.room.roomId);
    expect(mgr.size).toBe(0);
  });
});

describe("Rate Limiter & Ephemeral TURN Credentials", () => {
  it("enforces sliding window rate limits and auth backoff", () => {
    const limiter = new SlidingWindowRateLimiter(1000, 3);
    expect(limiter.allow("ip1", 100)).toBe(true);
    expect(limiter.allow("ip1", 200)).toBe(true);
    expect(limiter.allow("ip1", 300)).toBe(true);
    expect(limiter.allow("ip1", 400)).toBe(false);
    expect(limiter.allow("ip1", 1200)).toBe(true);

    const backoff = new FailureBackoffTracker(2, 5000);
    expect(backoff.isBlocked("k", 100)).toBe(false);
    backoff.recordFailure("k", 100);
    expect(backoff.isBlocked("k", 100)).toBe(false);
    backoff.recordFailure("k", 200);
    expect(backoff.isBlocked("k", 300)).toBe(true);
    backoff.recordSuccess("k");
    expect(backoff.isBlocked("k", 300)).toBe(false);
  });

  it("generates RFC-compliant HMAC-SHA1 Coturn ephemeral credentials", () => {
    const cfg = makeTestConfig();
    const creds = generateEphemeralTurnCredentials(cfg);
    expect(creds.relayAvailable).toBe(true);
    expect(creds.ephemeral).toBe(true);
    expect(creds.iceServers).toHaveLength(1);
    const server = creds.iceServers[0]!;
    expect(server.username).toMatch(/^\d+:[0-9a-f]+$/);

    const expectedCred = createHmac("sha1", cfg.turnSharedSecret)
      .update(server.username!)
      .digest("base64");
    expect(server.credential).toBe(expectedCred);
  });
});
