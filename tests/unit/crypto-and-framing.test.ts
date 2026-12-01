import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  crc32,
  IncrementalSha256,
  sha256Hex,
} from "@/lib/crypto/sha256";
import {
  decodeChunkFrame,
  encodeChunkFrame,
  splitChunkIntoFrames,
  uuidToBytes,
} from "@/lib/protocol/binary-frame";
import {
  decodeBitmapBase64,
  encodeBitmapBase64,
  hasChunkBit,
  setChunkBit,
  validateTransferMetadata,
} from "@/lib/protocol/control-messages";
import { ChunkReassembler, SendWindowTracker } from "@/lib/transfer/chunk-engine";
import { formatBytes, formatEta, formatSpeedMBps, sanitizeFileName } from "@/lib/utils/format";
import { NatAnalyzer } from "@/lib/webrtc/ice-config";

describe("IncrementalSha256 & CRC32", () => {
  it("matches Node crypto SHA-256 across empty and boundary byte lengths", () => {
    const lengths = [0, 1, 3, 55, 56, 63, 64, 65, 127, 128, 1024, 300_000];
    for (const len of lengths) {
      const data = new Uint8Array(len);
      for (let i = 0; i < len; i++) {
        data[i] = (i * 31 + 7) & 0xff;
      }
      const expected = createHash("sha256").update(data).digest("hex");
      expect(sha256Hex(data)).toBe(expected);

      // Also verify arbitrary chunked feeding
      const hasher = new IncrementalSha256();
      let offset = 0;
      let step = 17;
      while (offset < len) {
        const end = Math.min(offset + step, len);
        hasher.update(data.subarray(offset, end));
        offset = end;
        step = (step * 3) % 4096 || 61;
      }
      expect(hasher.digestHex()).toBe(expected);
    }
  });

  it("computes standard IEEE CRC32 test vector", () => {
    const bytes = new TextEncoder().encode("123456789");
    expect(crc32(bytes)).toBe(0xcbf43926);
  });
});

describe("Binary Chunk Framing (DLC1) & Reassembly", () => {
  it("encodes, decodes, and detects bit-flip corruption", () => {
    const transferId = "123e4567-e89b-42d3-a456-426614174000";
    const idBytes = uuidToBytes(transferId);
    const payload = new Uint8Array(1024).fill(0x5a);
    payload[500] = 0xab;

    const frame = encodeChunkFrame({
      transferIdBytes: idBytes,
      chunkIndex: 42,
      subOffset: 0,
      chunkTotalLength: 1024,
      payload,
      isRetransmit: true,
    });

    const decoded = decodeChunkFrame(frame);
    expect(decoded.transferId).toBe(transferId);
    expect(decoded.chunkIndex).toBe(42);
    expect(decoded.crcValid).toBe(true);
    expect(decoded.isRetransmit).toBe(true);
    expect(decoded.payload).toEqual(payload);

    // Corrupt a payload byte
    const corrupted = new Uint8Array(frame);
    corrupted[corrupted.length - 10] ^= 0xff;
    const decodedBad = decodeChunkFrame(corrupted);
    expect(decodedBad.crcValid).toBe(false);
  });

  it("splits 256 KB logical chunks cleanly for 64 KB SCTP maxMessageSize and reassembles", () => {
    const transferId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const idBytes = uuidToBytes(transferId);
    const chunkData = new Uint8Array(256 * 1024);
    for (let i = 0; i < chunkData.length; i++) {
      chunkData[i] = i & 0xff;
    }

    const frames = splitChunkIntoFrames({
      transferIdBytes: idBytes,
      chunkIndex: 3,
      chunkData,
      maxWireMessageSize: 65536,
    });

    expect(frames.length).toBeGreaterThan(1);
    for (const f of frames) {
      expect(f.length).toBeLessThanOrEqual(65536);
    }

    const reassembler = new ChunkReassembler();
    let completeData: Uint8Array | undefined;
    for (const f of frames) {
      const dec = decodeChunkFrame(f);
      expect(dec.crcValid).toBe(true);
      const res = reassembler.addFrame({
        chunkIndex: dec.chunkIndex,
        subOffset: dec.subOffset,
        chunkTotalLength: dec.chunkTotalLength,
        payload: dec.payload,
        isLastSubframe: dec.isLastSubframe,
        chunkSha256: dec.chunkSha256,
      });
      if (res.complete) {
        completeData = res.data;
      }
    }

    expect(completeData).toBeDefined();
    expect(completeData!.length).toBe(chunkData.length);
    expect(crc32(completeData!)).toBe(crc32(chunkData));
  });
});

describe("SendWindowTracker & Resume Bitmap", () => {
  it("tracks ACKs, prioritizes NACK retransmits, and skips resumed chunks", () => {
    const initialBitmap = new Uint8Array(2);
    setChunkBit(initialBitmap, 0);
    setChunkBit(initialBitmap, 1);

    const tracker = new SendWindowTracker(5, 256 * 1024, 5 * 256 * 1024 - 100, initialBitmap);
    expect(tracker.ackedCount).toBe(2);

    const p1 = tracker.pickNextChunk();
    expect(p1).toEqual({ index: 2, isRetransmit: false });
    tracker.markSent(2, 256 * 1024);

    const p2 = tracker.pickNextChunk();
    expect(p2).toEqual({ index: 3, isRetransmit: false });
    tracker.markSent(3, 256 * 1024);

    // NACK chunk 2 -> must come out before chunk 4
    tracker.queueNack(2);
    const p3 = tracker.pickNextChunk();
    expect(p3).toEqual({ index: 2, isRetransmit: true });
    tracker.markSent(2, 256 * 1024);

    tracker.applyAck([2, 3]);
    expect(tracker.ackedCount).toBe(4);
    expect(tracker.inFlightBytes).toBe(0);

    const p4 = tracker.pickNextChunk();
    expect(p4).toEqual({ index: 4, isRetransmit: false });
    tracker.markSent(4, tracker.getChunkLength(4));
    tracker.applyAck([4]);
    expect(tracker.isComplete()).toBe(true);
    expect(tracker.bytesAcked).toBe(5 * 256 * 1024 - 100);
  });

  it("roundtrips bitmaps in base64 and validates transfer metadata", () => {
    const bm = new Uint8Array(4);
    setChunkBit(bm, 0);
    setChunkBit(bm, 15);
    setChunkBit(bm, 30);
    const decoded = decodeBitmapBase64(encodeBitmapBase64(bm));
    expect(hasChunkBit(decoded, 0)).toBe(true);
    expect(hasChunkBit(decoded, 15)).toBe(true);
    expect(hasChunkBit(decoded, 30)).toBe(true);
    expect(hasChunkBit(decoded, 14)).toBe(false);

    expect(
      validateTransferMetadata({
        transferId: "123e4567-e89b-42d3-a456-426614174000",
        fileName: "video.mp4",
        fileSize: 1024 * 1024,
        mimeType: "video/mp4",
        lastModified: 1000,
        chunkSize: 256 * 1024,
        totalChunks: 4,
        quickFingerprint: "abc",
        perChunkSha256: false,
        createdAt: 1000,
      })
    ).toBeNull();

    expect(
      validateTransferMetadata({
        transferId: "123e4567-e89b-42d3-a456-426614174000",
        fileName: "video.mp4",
        fileSize: 1024 * 1024,
        mimeType: "video/mp4",
        lastModified: 1000,
        chunkSize: 256 * 1024,
        totalChunks: 99,
        quickFingerprint: "abc",
        perChunkSha256: false,
        createdAt: 1000,
      })
    ).toMatch(/Invalid totalChunks/);
  });
});

describe("NatAnalyzer & Format Helpers", () => {
  it("detects symmetric NAT when srflx port varies across STUN servers", () => {
    const analyzer = new NatAnalyzer();
    analyzer.observeCandidate(
      "candidate:1 1 udp 2122260223 192.168.1.10 51000 typ host"
    );
    analyzer.observeCandidate(
      "candidate:2 1 udp 1686052607 49.36.120.5 41001 typ srflx raddr 192.168.1.10 rport 51000"
    );
    expect(analyzer.getSummary().natTypeHint).toBe("cone-or-direct");

    // Second STUN maps a different external port for the same local base socket
    analyzer.observeCandidate(
      "candidate:3 1 udp 1686052607 49.36.120.5 41999 typ srflx raddr 192.168.1.10 rport 51000"
    );
    expect(analyzer.getSummary().natTypeHint).toBe("symmetric-suspected");
  });

  it("sanitizes filenames and formats bytes/speeds cleanly", () => {
    expect(sanitizeFileName("../../etc/passwd")).toBe("passwd");
    expect(sanitizeFileName("my:bad*file?.mp4")).toBe("my_bad_file_.mp4");
    expect(formatBytes(20 * 1024 ** 3)).toBe("20.00 GB");
    expect(formatSpeedMBps(37.5 * 1024 * 1024)).toBe("37.5 MB/s");
    expect(formatEta(125)).toBe("2m 05s");
  });
});
