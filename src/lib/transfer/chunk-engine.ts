import {
  hasChunkBit,
  setChunkBit,
  countSetBits,
} from "../protocol/control-messages";

export class SpeedSampler {
  private readonly windowMs: number;
  private samples: Array<{ ts: number; bytes: number }> = [];
  private startedAt: number | null = null;
  private totalBytesSinceStart = 0;
  private peakSpeedBps = 0;

  constructor(windowMs = 3000) {
    this.windowMs = windowMs;
  }

  reset(alreadyTransferredBytes = 0): void {
    this.samples = [];
    this.startedAt = Date.now();
    this.totalBytesSinceStart = 0;
    this.peakSpeedBps = 0;
    void alreadyTransferredBytes;
  }

  record(bytes: number, now = Date.now()): void {
    if (this.startedAt === null) {
      this.startedAt = now;
    }
    this.totalBytesSinceStart += bytes;
    this.samples.push({ ts: now, bytes });
    const cutoff = now - this.windowMs;
    while (this.samples.length > 0 && this.samples[0]!.ts < cutoff) {
      this.samples.shift();
    }
    const current = this.getCurrentSpeedBps(now);
    if (current > this.peakSpeedBps) {
      this.peakSpeedBps = current;
    }
  }

  getCurrentSpeedBps(now = Date.now()): number {
    const cutoff = now - this.windowMs;
    while (this.samples.length > 0 && this.samples[0]!.ts < cutoff) {
      this.samples.shift();
    }
    if (this.samples.length === 0) return 0;
    let sum = 0;
    for (const s of this.samples) sum += s.bytes;
    const elapsedSec = Math.max(
      0.25,
      (now - Math.min(this.samples[0]!.ts, now - 250)) / 1000
    );
    return sum / elapsedSec;
  }

  getAverageSpeedBps(now = Date.now()): number {
    if (this.startedAt === null || this.totalBytesSinceStart === 0) return 0;
    const elapsedSec = Math.max(0.25, (now - this.startedAt) / 1000);
    return this.totalBytesSinceStart / elapsedSec;
  }

  getPeakSpeedBps(): number {
    return this.peakSpeedBps;
  }

  getEtaSeconds(remainingBytes: number, now = Date.now()): number | null {
    if (remainingBytes <= 0) return 0;
    const speed = this.getCurrentSpeedBps(now) || this.getAverageSpeedBps(now);
    if (speed <= 0) return null;
    return remainingBytes / speed;
  }
}

interface PendingSubframes {
  totalLength: number;
  receivedBytes: number;
  buffer: Uint8Array;
  expectedSha256: Uint8Array | null;
}

export class ChunkReassembler {
  private readonly partials = new Map<number, PendingSubframes>();

  addFrame(params: {
    chunkIndex: number;
    subOffset: number;
    chunkTotalLength: number;
    payload: Uint8Array;
    isLastSubframe: boolean;
    chunkSha256: Uint8Array | null;
  }): { complete: boolean; data?: Uint8Array; expectedSha256?: Uint8Array | null } {
    // Fast path: single-frame chunk
    if (
      params.subOffset === 0 &&
      params.payload.length === params.chunkTotalLength
    ) {
      return {
        complete: true,
        data: params.payload,
        expectedSha256: params.chunkSha256,
      };
    }

    let entry = this.partials.get(params.chunkIndex);
    if (
      !entry ||
      entry.totalLength !== params.chunkTotalLength ||
      params.subOffset === 0
    ) {
      entry = {
        totalLength: params.chunkTotalLength,
        receivedBytes: 0,
        buffer: new Uint8Array(params.chunkTotalLength),
        expectedSha256: null,
      };
      this.partials.set(params.chunkIndex, entry);
    }

    if (params.subOffset + params.payload.length > entry.totalLength) {
      this.partials.delete(params.chunkIndex);
      throw new Error("Chunk subframe offset exceeds chunkTotalLength");
    }

    entry.buffer.set(params.payload, params.subOffset);
    entry.receivedBytes += params.payload.length;
    if (params.chunkSha256) {
      entry.expectedSha256 = params.chunkSha256;
    }

    if (entry.receivedBytes >= entry.totalLength && params.isLastSubframe) {
      this.partials.delete(params.chunkIndex);
      return {
        complete: true,
        data: entry.buffer,
        expectedSha256: entry.expectedSha256,
      };
    }

    return { complete: false };
  }

  clear(): void {
    this.partials.clear();
  }
}

export class SendWindowTracker {
  readonly totalChunks: number;
  readonly chunkSize: number;
  readonly fileSize: number;
  readonly ackedBitmap: Uint8Array;
  readonly inFlight = new Map<number, { size: number; sentAt: number }>();
  readonly retransmitQueue: number[] = [];

  private nextCursor = 0;
  private inFlightBytesValue = 0;
  private ackedCountValue = 0;

  constructor(
    totalChunks: number,
    chunkSize: number,
    fileSize: number,
    initialBitmap?: Uint8Array | null
  ) {
    this.totalChunks = totalChunks;
    this.chunkSize = chunkSize;
    this.fileSize = fileSize;
    const neededBytes = Math.ceil(totalChunks / 8);
    this.ackedBitmap = new Uint8Array(neededBytes);
    if (initialBitmap) {
      this.ackedBitmap.set(
        initialBitmap.subarray(0, Math.min(initialBitmap.length, neededBytes))
      );
      this.ackedCountValue = countSetBits(this.ackedBitmap, totalChunks);
    }
  }

  get inFlightBytes(): number {
    return this.inFlightBytesValue;
  }

  get ackedCount(): number {
    return this.ackedCountValue;
  }

  get bytesAcked(): number {
    if (this.totalChunks === 0) return 0;
    if (this.ackedCountValue >= this.totalChunks) return this.fileSize;
    let total = this.ackedCountValue * this.chunkSize;
    if (hasChunkBit(this.ackedBitmap, this.totalChunks - 1)) {
      const lastSize = this.getChunkLength(this.totalChunks - 1);
      total -= this.chunkSize - lastSize;
    }
    return Math.min(this.fileSize, total);
  }

  getChunkLength(index: number): number {
    const start = index * this.chunkSize;
    return Math.min(this.chunkSize, Math.max(0, this.fileSize - start));
  }

  isComplete(): boolean {
    return this.ackedCountValue >= this.totalChunks && this.inFlight.size === 0;
  }

  hasPendingToSend(): boolean {
    if (this.retransmitQueue.length > 0) return true;
    while (this.nextCursor < this.totalChunks) {
      if (
        !hasChunkBit(this.ackedBitmap, this.nextCursor) &&
        !this.inFlight.has(this.nextCursor)
      ) {
        return true;
      }
      this.nextCursor++;
    }
    return false;
  }

  pickNextChunk(): { index: number; isRetransmit: boolean } | null {
    while (this.retransmitQueue.length > 0) {
      const idx = this.retransmitQueue.shift()!;
      if (
        idx >= 0 &&
        idx < this.totalChunks &&
        !hasChunkBit(this.ackedBitmap, idx) &&
        !this.inFlight.has(idx)
      ) {
        return { index: idx, isRetransmit: true };
      }
    }

    while (this.nextCursor < this.totalChunks) {
      const idx = this.nextCursor++;
      if (!hasChunkBit(this.ackedBitmap, idx) && !this.inFlight.has(idx)) {
        return { index: idx, isRetransmit: false };
      }
    }

    return null;
  }

  markSent(chunkIndex: number, size: number): void {
    const prev = this.inFlight.get(chunkIndex);
    if (prev) {
      this.inFlightBytesValue -= prev.size;
    }
    this.inFlight.set(chunkIndex, { size, sentAt: Date.now() });
    this.inFlightBytesValue += size;
  }

  applyAck(ackedChunks: number[]): number {
    let newlyAckedBytes = 0;
    for (const idx of ackedChunks) {
      if (idx < 0 || idx >= this.totalChunks) continue;
      const inflight = this.inFlight.get(idx);
      if (inflight) {
        this.inFlight.delete(idx);
        this.inFlightBytesValue = Math.max(
          0,
          this.inFlightBytesValue - inflight.size
        );
      }
      if (!hasChunkBit(this.ackedBitmap, idx)) {
        setChunkBit(this.ackedBitmap, idx);
        this.ackedCountValue++;
        newlyAckedBytes += this.getChunkLength(idx);
      }
    }
    return newlyAckedBytes;
  }

  queueNack(chunkIndex: number): void {
    const inflight = this.inFlight.get(chunkIndex);
    if (inflight) {
      this.inFlight.delete(chunkIndex);
      this.inFlightBytesValue = Math.max(
        0,
        this.inFlightBytesValue - inflight.size
      );
    }
    if (
      !hasChunkBit(this.ackedBitmap, chunkIndex) &&
      !this.retransmitQueue.includes(chunkIndex)
    ) {
      this.retransmitQueue.push(chunkIndex);
    }
  }

  mergeRemoteHaveBitmap(haveBitmap: Uint8Array | null): void {
    if (haveBitmap) {
      for (let i = 0; i < this.totalChunks; i++) {
        if (hasChunkBit(haveBitmap, i) && !hasChunkBit(this.ackedBitmap, i)) {
          setChunkBit(this.ackedBitmap, i);
          this.ackedCountValue++;
        }
      }
    }
    this.inFlight.clear();
    this.inFlightBytesValue = 0;
    this.retransmitQueue.length = 0;
    this.nextCursor = 0;
  }
}
