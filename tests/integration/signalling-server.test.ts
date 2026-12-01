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

  it("handles room lifecycle, signalling relay, TURN issuance, and rejects binary data", async () => {
    const host = await connectClient(wsUrl);
    const guest = await connectClient(wsUrl);
    const intruder = await connectClient(wsUrl);

    host.sendJson({ type: "create-room", peerName: "Airtel-PC" });
    const created = await host.nextMessage();
    expect(created.type).toBe("room-created");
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

    // 3rd participant rejected
    intruder.sendJson({ type: "join-room", roomId, joinToken });
    const fullErr = await intruder.nextMessage();
    expect(fullErr.type).toBe("error");
    expect(fullErr.code).toBe("ROOM_FULL");

    // SDP relay from host -> guest
    host.sendJson({
      type: "signal",
      roomId,
      kind: "offer",
      sdp: { type: "offer", sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n" },
    });
    const relayedOffer = await guest.nextMessage();
    expect(relayedOffer.type).toBe("signal");
    expect(relayedOffer.kind).toBe("offer");

    // Authenticated TURN request
    guest.sendJson({ type: "request-turn", roomId });
    const turnMsg = await guest.nextMessage();
    expect(turnMsg.type).toBe("turn-credentials");
    expect(turnMsg.relayAvailable).toBe(true);
    expect(turnMsg.ephemeral).toBe(true);

    // Binary payload rejected by signalling server
    const closedPromise = new Promise<number>((res) =>
      intruder.ws.once("close", (code) => res(code))
    );
    intruder.ws.send(Buffer.from([1, 2, 3, 4]));
    const errBinary = await intruder.nextMessage();
    expect(errBinary.type).toBe("error");
    expect(await closedPromise).toBe(1003);

    // Host closes room -> guest notified
    host.sendJson({ type: "close-room", roomId });
    const guestClosed = await guest.nextMessage();
    expect(guestClosed.type).toBe("room-closed");

    host.close();
    guest.close();
  });
});
