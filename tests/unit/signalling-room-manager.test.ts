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
  it("enforces token validation, passwords, max 2 participants, and reconnection", () => {
    const mgr = new RoomManager(makeTestConfig());
    const hostWs = fakeSocket("host-1");
    const created = mgr.createRoom(hostWs, {
      peerName: "Airtel-Host",
      password: "secret-pass",
    });

    // Wrong token rejected
    const badInfo = mgr.getRoomInfo(created.room.roomId, "wrong-token-1234567890");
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

    // 3rd participant rejected
    const thirdWs = fakeSocket("third-1");
    const full = mgr.joinRoom(thirdWs, {
      roomId: created.room.roomId,
      joinToken: created.joinToken,
      password: "secret-pass",
    });
    expect(full.ok).toBe(false);
    if (!full.ok) expect(full.code).toBe("ROOM_FULL");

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
    }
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
    const expired = mgr.sweepExpiredRooms(Date.now() + 5000);
    expect(expired.map((e) => e.roomId)).toContain(created.room.roomId);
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
