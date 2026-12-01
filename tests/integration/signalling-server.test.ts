import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import type { SignallingConfig } from "../../signalling/src/config";
import {
  createSignallingServer,
  isOriginAllowed,
  type SignallingServerInstance,
} from "../../signalling/src/server";

interface JsonSocket {
  ws: WebSocket;
  nextMessage: () => Promise<Record<string, unknown>>;
  sendJson: (obj: Record<string, unknown>) => void;
  close: () => void;
}

function connectClient(url: string): Promise<JsonSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const queue: Record<string, unknown>[] = [];
    const waiters: Array<(msg: Record<string, unknown>) => void> = [];

    ws.on("message", (data) => {
      const parsed = JSON.parse(data.toString("utf8")) as Record<string, unknown>;
      const w = waiters.shift();
      if (w) w(parsed);
      else queue.push(parsed);
    });

    ws.on("open", () => {
      resolve({
        ws,
        nextMessage: () => {
          const queued = queue.shift();
          if (queued) return Promise.resolve(queued);
          return new Promise((res) => waiters.push(res));
        },
        sendJson: (obj) => ws.send(JSON.stringify(obj)),
        close: () => ws.close(),
      });
    });

    ws.on("error", reject);
  });
}

describe("Signalling WebSocket Server Integration", () => {
  let server: SignallingServerInstance;
  let baseUrl: string;
  let wsUrl: string;

  beforeAll(async () => {
    const cfg: SignallingConfig = {
      port: 0,
      host: "127.0.0.1",
      allowedOrigins: [],
      maxRoomParticipants: 10,
      roomIdleTtlMs: 60_000,
      roomMaxTtlMs: 120_000,
      senderReconnectGraceMs: 30_000,
      heartbeatIntervalMs: 15_000,
      maxWsPayloadBytes: 65_536,
      rateLimitConnectionsPerMin: 120,
      rateLimitMessagesPer10s: 200,
      turnUrls: ["turn:turn.example.com:3478?transport=udp"],
      turnSharedSecret: "integration-secret",
      turnCredentialTtlSeconds: 3600,
      turnStaticUsername: "",
      turnStaticCredential: "",
    };
    server = createSignallingServer(cfg);
    const { port } = await server.start();
    baseUrl = `http://127.0.0.1:${port}`;
    wsUrl = `ws://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await server.stop();
  });

  it("serves /health without exposing secrets", async () => {
    const res = await fetch(`${baseUrl}/health`);
    expect(res.status).toBe(200);
    const json = (await res.json()) as Record<string, unknown>;
    expect(json.status).toBe("ok");
    expect(json.turnConfigured).toBe(true);
    expect(JSON.stringify(json)).not.toContain("integration-secret");
  });

  it("handles HEAD /health and origin matching for production deployments", async () => {
    const headRes = await fetch(`${baseUrl}/health`, { method: "HEAD" });
    expect(headRes.status).toBe(200);

    expect(
      isOriginAllowed("https://droplink.vercel.app", [
        "https://droplink.vercel.app/",
      ])
    ).toBe(true);
    expect(
      isOriginAllowed("https://droplink-git-main.vercel.app", [
        "https://droplink-*.vercel.app",
      ])
    ).toBe(true);
    expect(
      isOriginAllowed("https://evil.example.com", [
        "https://droplink-*.vercel.app",
      ])
    ).toBe(false);
    expect(isOriginAllowed(undefined, ["https://droplink.vercel.app"])).toBe(
      false
    );
  });

  it("reports originAllowed on /health with CORS while still rejecting disallowed WS upgrades", async () => {
    const restricted = createSignallingServer({
      port: 0,
      host: "127.0.0.1",
      allowedOrigins: ["https://usedroplink.vercel.app"],
      maxRoomParticipants: 10,
      roomIdleTtlMs: 60_000,
      roomMaxTtlMs: 120_000,
      senderReconnectGraceMs: 30_000,
      heartbeatIntervalMs: 15_000,
      maxWsPayloadBytes: 65_536,
      rateLimitConnectionsPerMin: 120,
      rateLimitMessagesPer10s: 200,
      turnUrls: [],
      turnSharedSecret: "",
      turnCredentialTtlSeconds: 3600,
      turnStaticUsername: "",
      turnStaticCredential: "",
    });
    const { port } = await restricted.start();
    try {
      const disallowedHealth = await fetch(`http://127.0.0.1:${port}/health`, {
        headers: { Origin: "https://other.example.com" },
      });
      expect(disallowedHealth.status).toBe(200);
      expect(disallowedHealth.headers.get("access-control-allow-origin")).toBe(
        "https://other.example.com"
      );
      const disallowedJson = (await disallowedHealth.json()) as {
        originAllowed?: boolean;
      };
      expect(disallowedJson.originAllowed).toBe(false);

      const allowedHealth = await fetch(`http://127.0.0.1:${port}/health`, {
        headers: { Origin: "https://usedroplink.vercel.app" },
      });
      const allowedJson = (await allowedHealth.json()) as {
        originAllowed?: boolean;
      };
      expect(allowedJson.originAllowed).toBe(true);

      await expect(
        new Promise((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
            origin: "https://other.example.com",
          });
          ws.on("open", () => resolve("opened"));
          ws.on("error", reject);
        })
      ).rejects.toThrow();
    } finally {
      await restricted.stop();
    }
  });

  it("handles room lifecycle, multi-peer capacity expansion, targeted signalling relay, TURN issuance, and rejects binary data", async () => {
    const host = await connectClient(wsUrl);
    const guest = await connectClient(wsUrl);
    const peer3 = await connectClient(wsUrl);

    host.sendJson({ type: "create-room", peerName: "Airtel-PC" });
    const created = await host.nextMessage();
    expect(created.type).toBe("room-created");
    expect(created.maxParticipants).toBe(2);
    const roomId = created.roomId as string;
    const joinToken = created.joinToken as string;

    // Guest joins
    guest.sendJson({
      type: "join-room",
      roomId,
      joinToken,
      peerName: "TataPlay-PC",
    });
    const guestJoined = await guest.nextMessage();
    const hostNotified = await host.nextMessage();
    expect(guestJoined.type).toBe("room-joined");
    expect(hostNotified.type).toBe("peer-joined");
    const guestPeerId = guestJoined.peerId as string;

    // 3rd participant rejected at default limit 2
    peer3.sendJson({ type: "join-room", roomId, joinToken, peerName: "PC-3" });
    const fullErr = await peer3.nextMessage();
    expect(fullErr.type).toBe("error");
    expect(fullErr.code).toBe("ROOM_FULL");

    // Host expands capacity to 3 -> both host & guest notified -> peer3 joins!
    host.sendJson({
      type: "set-room-capacity",
      roomId,
      maxParticipants: 3,
    });
    const hostRoomUpdated = await host.nextMessage();
    const guestRoomUpdated = await guest.nextMessage();
    expect(hostRoomUpdated.type).toBe("room-updated");
    expect(hostRoomUpdated.maxParticipants).toBe(3);
    expect(guestRoomUpdated.type).toBe("room-updated");

    peer3.sendJson({ type: "join-room", roomId, joinToken, peerName: "PC-3" });
    const peer3Joined = await peer3.nextMessage();
    const hostNotified3 = await host.nextMessage();
    const guestNotified3 = await guest.nextMessage();
    expect(peer3Joined.type).toBe("room-joined");
    expect((peer3Joined.peers as unknown[]).length).toBe(2);
    expect(hostNotified3.type).toBe("peer-joined");
    expect(guestNotified3.type).toBe("peer-joined");
    const peer3Id = peer3Joined.peerId as string;

    // Targeted SDP relay from host -> peer3 only
    host.sendJson({
      type: "signal",
      roomId,
      toPeerId: peer3Id,
      kind: "offer",
      sdp: { type: "offer", sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n" },
    });
    const relayedOffer = await peer3.nextMessage();
    expect(relayedOffer.type).toBe("signal");
    expect(relayedOffer.kind).toBe("offer");
    expect(relayedOffer.toPeerId).toBe(peer3Id);

    // Targeted SDP relay from guest -> peer3
    guest.sendJson({
      type: "signal",
      roomId,
      toPeerId: peer3Id,
      kind: "ice-candidate",
      candidate: null,
    });
    const relayedCand = await peer3.nextMessage();
    expect(relayedCand.type).toBe("signal");
    expect(relayedCand.fromPeerId).toBe(guestPeerId);

    // Authenticated TURN request
    guest.sendJson({ type: "request-turn", roomId });
    const turnMsg = await guest.nextMessage();
    expect(turnMsg.type).toBe("turn-credentials");
    expect(turnMsg.relayAvailable).toBe(true);
    expect(turnMsg.ephemeral).toBe(true);

    // Binary payload rejected by signalling server
    const intruder = await connectClient(wsUrl);
    const closedPromise = new Promise<number>((res) =>
      intruder.ws.once("close", (code) => res(code))
    );
    intruder.ws.send(Buffer.from([1, 2, 3, 4]));
    const errBinary = await intruder.nextMessage();
    expect(errBinary.type).toBe("error");
    expect(await closedPromise).toBe(1003);

    // Guest leaves gracefully -> host & peer3 notified without closing room
    guest.sendJson({ type: "leave-room", roomId });
    const hostPeerLeft = await host.nextMessage();
    const peer3Left = await peer3.nextMessage();
    expect(hostPeerLeft.type).toBe("peer-left");
    expect(peer3Left.type).toBe("peer-left");

    // Host closes room -> peer3 notified
    host.sendJson({ type: "close-room", roomId });
    const peer3Closed = await peer3.nextMessage();
    expect(peer3Closed.type).toBe("room-closed");

    host.close();
    guest.close();
    peer3.close();
  });
});
