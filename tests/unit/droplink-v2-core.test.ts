import { afterEach, describe, expect, it, vi } from "vitest";
import QRCode from "qrcode";
import {
  decodeBitmapBase64,
  encodeBitmapBase64,
  hasChunkBit,
  setChunkBit,
  validateTransferMetadata,
} from "@/lib/protocol/control-messages";
import {
  isRemoteSignallingUrl,
  wakeSignallingServer,
  wsUrlToHealthUrl,
} from "@/lib/signalling/client";
import { ChunkReassembler, SendWindowTracker } from "@/lib/transfer/chunk-engine";

describe("Large 20+ GB Transfer Support & Reliability", () => {
  it("validates 25 GB metadata and handles huge bitmaps without stack overflow", () => {
    const size25Gb = 25 * 1024 ** 3;
    const chunkSize = 256 * 1024;
    const totalChunks = Math.ceil(size25Gb / chunkSize); // 102,400 chunks

    expect(
      validateTransferMetadata({
        transferId: "123e4567-e89b-42d3-a456-426614174000",
        fileName: "studio-master-25gb.mkv",
        fileSize: size25Gb,
        mimeType: "video/x-matroska",
        lastModified: 1700000000000,
        chunkSize,
        totalChunks,
        quickFingerprint: "deadbeef",
        perChunkSha256: false,
        createdAt: Date.now(),
      })
    ).toBeNull();

    // 100 GB equivalent bitmap (51,200 bytes) must encode/decode cleanly
    const bitmap100Gb = new Uint8Array(51_200);
    setChunkBit(bitmap100Gb, 0);
    setChunkBit(bitmap100Gb, 102_399);
    setChunkBit(bitmap100Gb, 409_599);

    const b64 = encodeBitmapBase64(bitmap100Gb);
    const decoded = decodeBitmapBase64(b64);
    expect(decoded.length).toBe(51_200);
    expect(hasChunkBit(decoded, 0)).toBe(true);
    expect(hasChunkBit(decoded, 102_399)).toBe(true);
    expect(hasChunkBit(decoded, 409_599)).toBe(true);
    expect(hasChunkBit(decoded, 100)).toBe(false);

    const tracker = new SendWindowTracker(totalChunks, chunkSize, size25Gb);
    expect(tracker.totalChunks).toBe(102_400);
    expect(tracker.getChunkLength(102_399)).toBe(chunkSize);
  });

  it("resets partial chunk reassembly safely on retransmit starting at subOffset 0", () => {
    const reassembler = new ChunkReassembler();
    const partA = new Uint8Array(1024).fill(0xaa);
    const partB = new Uint8Array(1024).fill(0xbb);

    // First attempt receives first subframe only
    const first = reassembler.addFrame({
      chunkIndex: 7,
      subOffset: 0,
      chunkTotalLength: 2048,
      payload: partA,
      isLastSubframe: false,
      chunkSha256: null,
    });
    expect(first.complete).toBe(false);

    // Retransmit starts again at subOffset 0
    const retry1 = reassembler.addFrame({
      chunkIndex: 7,
      subOffset: 0,
      chunkTotalLength: 2048,
      payload: partA,
      isLastSubframe: false,
      chunkSha256: null,
    });
    expect(retry1.complete).toBe(false);

    const retry2 = reassembler.addFrame({
      chunkIndex: 7,
      subOffset: 1024,
      chunkTotalLength: 2048,
      payload: partB,
      isLastSubframe: true,
      chunkSha256: null,
    });
    expect(retry2.complete).toBe(true);
    expect(retry2.data?.length).toBe(2048);
    expect(retry2.data?.[0]).toBe(0xaa);
    expect(retry2.data?.[1024]).toBe(0xbb);
  });
});

describe("QR Code Generation & Signalling Server Wake-Up", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("generates a scannable QR matrix locally for DropLink session URLs", () => {
    const url =
      "https://usedroplink.vercel.app/room/AbCdEf1234567890#t=SecretJoinToken9876543210";
    const qr = QRCode.create(url, { errorCorrectionLevel: "M" });
    expect(qr.modules.size).toBeGreaterThanOrEqual(29);
    expect(qr.modules.data.length).toBe(qr.modules.size * qr.modules.size);
  });

  it("derives health URLs and detects remote vs local signalling hosts", () => {
    expect(wsUrlToHealthUrl("wss://droplink-signal.onrender.com")).toBe(
      "https://droplink-signal.onrender.com/health"
    );
    expect(wsUrlToHealthUrl("ws://127.0.0.1:8080")).toBe(
      "http://127.0.0.1:8080/health"
    );
    expect(isRemoteSignallingUrl("wss://droplink-signal.onrender.com")).toBe(
      true
    );
    expect(isRemoteSignallingUrl("ws://localhost:8080")).toBe(false);
    expect(isRemoteSignallingUrl("ws://192.168.1.25:8080")).toBe(false);
  });

  it("retries sleeping remote signalling server until /health responds 200 OK", async () => {
    let calls = 0;
    const phases: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        calls++;
        if (calls === 1) {
          return new Response("Waking up", { status: 503 });
        }
        return new Response(
          JSON.stringify({ status: "ok", turnConfigured: true }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }
        );
      })
    );

    const result = await wakeSignallingServer({
      wsUrl: "wss://droplink-signal.onrender.com",
      forceCheck: true,
      onProgress: (p) => phases.push(p.phase),
    });

    expect(result.ok).toBe(true);
    expect(result.turnConfigured).toBe(true);
    expect(result.isRemoteHost).toBe(true);
    expect(calls).toBe(2);
    expect(phases[0]).toBe("checking");
    expect(phases).toContain("waking");
    expect(phases[phases.length - 1]).toBe("ready");
  });

  it("does not emit waking phase when an already-awake remote server responds immediately", async () => {
    const phases: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({ status: "ok", turnConfigured: false, originAllowed: true }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }
        )
      )
    );

    const result = await wakeSignallingServer({
      wsUrl: "wss://droplink-signal.onrender.com",
      forceCheck: true,
      onProgress: (p) => phases.push(p.phase),
    });

    expect(result.ok).toBe(true);
    expect(result.wokeUp).toBe(false);
    expect(phases).toEqual(["checking", "ready"]);
  });

  it("fails fast without retrying 85s when originAllowed is false or health returns 404", async () => {
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        calls++;
        return new Response(
          JSON.stringify({
            status: "ok",
            turnConfigured: false,
            originAllowed: false,
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }
        );
      })
    );

    const originBlocked = await wakeSignallingServer({
      wsUrl: "wss://droplink-signal.onrender.com",
      forceCheck: true,
    });
    expect(originBlocked.ok).toBe(false);
    expect(originBlocked.originBlocked).toBe(true);
    expect(calls).toBe(1);

    calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        calls++;
        return new Response("Not found", { status: 404 });
      })
    );

    const notFound = await wakeSignallingServer({
      wsUrl: "wss://droplink-signal.onrender.com",
      forceCheck: true,
    });
    expect(notFound.ok).toBe(false);
    expect(calls).toBe(1);
  });
});
