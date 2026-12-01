import {
  computeQuickFileFingerprint,
  sha256Bytes,
} from "../crypto/sha256";
import {
  decodeChunkFrame,
  splitChunkIntoFrames,
  uuidToBytes,
} from "../protocol/binary-frame";
import {
  clearChunkBit,
  countSetBits,
  decodeBitmapBase64,
  encodeBitmapBase64,
  hasChunkBit,
  setChunkBit,
  validateTransferMetadata,
  type ControlMessage,
} from "../protocol/control-messages";
import {
  detectBrowserCapabilities,
  selectReceiverStorageMode,
} from "../storage/capabilities";
import {
  BoundedMemoryDiskWriter,
  FileSystemAccessDiskWriter,
  hashFileWithWorker,
  OpfsWorkerDiskWriter,
  type ReceiverDiskWriter,
} from "../storage/receiver-writer";
import {
  findMatchingIncompleteReceiveTransfer,
  getTransferRecord,
  listTransferRecords,
  saveTransferRecord,
} from "../storage/transfer-db";
import {
  DEFAULT_TUNING_CONFIG,
  type TransferItem,
  type TransferMetadata,
  type TransferTuningConfig,
} from "../types/droplink";
import { sanitizeFileName } from "../utils/format";
import type { DiagnosticLogger } from "../utils/logger";
import {
  ChunkReassembler,
  SendWindowTracker,
  SpeedSampler,
} from "./chunk-engine";

interface SendSession {
  transferId: string;
  transferIdBytes: Uint8Array;
  file: File | null;
  tracker: SendWindowTracker;
  sampler: SpeedSampler;
  hashAbort: AbortController | null;
  computedSha256: string | null;
  hashProgressBytes: number;
  completeSent: boolean;
  retransmittedChunks: number;
}

interface ReceiveSession {
  transferId: string;
  metadata: TransferMetadata;
  bitmap: Uint8Array;
  chunksCompleted: number;
  bytesTransferred: number;
  contiguousUpTo: number;
  writer: ReceiverDiskWriter | null;
  reassembler: ChunkReassembler;
  sampler: SpeedSampler;
  pendingAckChunks: number[];
  ackFlushTimer: ReturnType<typeof setTimeout> | null;
  lastDbSaveAt: number;
  writeQueue: Promise<void>;
  expectedSha256: string | null;
  corruptedChunks: number;
  verifyingStarted: boolean;
  hashProgressBytes: number;
}

export interface TransferManagerCallbacks {
  onTransfersUpdated: (items: TransferItem[]) => void;
  onPingRtt: (rttMs: number) => void;
  onDiagnosticsDelta: (delta: {
    currentSpeedBps?: number;
    averageSpeedBps?: number;
    peakSpeedBps?: number;
    etaSeconds?: number | null;
    corruptedChunksDetected?: number;
    retransmittedChunks?: number;
  }) => void;
  onStatusHint: (
    status:
      | "Preparing transfer"
      | "Transferring"
      | "Paused"
      | "Reconnecting"
      | "Verifying file"
      | "Completed"
      | "Failed"
  ) => void;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export class TransferManager {
  private readonly logger: DiagnosticLogger;
  private readonly callbacks: TransferManagerCallbacks;
  private tuning: TransferTuningConfig = { ...DEFAULT_TUNING_CONFIG };

  private controlChannel: RTCDataChannel | null = null;
  private dataChannel: RTCDataChannel | null = null;
  private maxWireMessageSize = 262144;

  private items = new Map<string, TransferItem>();
  private sendSessions = new Map<string, SendSession>();
  private receiveSessions = new Map<string, ReceiveSession>();
  private pendingOutgoingOffers: ControlMessage[] = [];

  private sendLoopRunning = false;
  private bufferLowResolvers: Array<() => void> = [];
  private ackWakeResolvers: Array<() => void> = [];
  private telemetryTimer: ReturnType<typeof setInterval> | null = null;
  private adaptiveTimer: ReturnType<typeof setInterval> | null = null;
  private destroyed = false;

  private totalCorruptedDetected = 0;
  private totalRetransmitted = 0;

  constructor(
    logger: DiagnosticLogger,
    callbacks: TransferManagerCallbacks,
    initialTuning?: Partial<TransferTuningConfig>
  ) {
    this.logger = logger;
    this.callbacks = callbacks;
    if (initialTuning) {
      this.tuning = { ...this.tuning, ...initialTuning };
    }
    this.startTelemetryTicker();
  }

  getTuning(): TransferTuningConfig {
    return this.tuning;
  }

  updateTuning(partial: Partial<TransferTuningConfig>): void {
    this.tuning = { ...this.tuning, ...partial };
    if (this.dataChannel) {
      this.dataChannel.bufferedAmountLowThreshold =
        this.tuning.lowWaterThresholdBytes;
    }
  }

  getItems(): TransferItem[] {
    return Array.from(this.items.values()).sort(
      (a, b) => b.metadata.createdAt - a.metadata.createdAt
    );
  }

  private emitItems(): void {
    this.callbacks.onTransfersUpdated(this.getItems());
  }

  async loadPersistedTransfers(): Promise<void> {
    const records = await listTransferRecords();
    let changed = false;
    for (const rec of records) {
      if (this.items.has(rec.transferId)) continue;
      const isIncomplete =
        rec.state !== "completed" && rec.state !== "cancelled";
      if (!isIncomplete) continue;

      const item: TransferItem = {
        transferId: rec.transferId,
        direction: rec.direction,
        metadata: rec.metadata,
        state: "paused",
        bytesTransferred: rec.bytesTransferred,
        chunksCompleted: rec.chunksCompleted,
        currentSpeedBps: 0,
        averageSpeedBps: 0,
        peakSpeedBps: 0,
        etaSeconds: null,
        corruptedChunks: 0,
        retransmittedChunks: 0,
        expectedSha256: rec.expectedSha256,
        verifiedSha256: rec.verifiedSha256,
        hashProgressBytes: 0,
        storageMode: rec.storageMode,
        savedFileReady: false,
        canResume: true,
        needsFileReselect: rec.direction === "send",
        needsPermissionGrant:
          rec.direction === "receive" &&
          rec.storageMode === "file-system-access",
        error: rec.error,
        startedAt: null,
        completedAt: null,
        updatedAt: rec.updatedAt,
      };
      this.items.set(rec.transferId, item);
      changed = true;
    }
    if (changed) this.emitItems();
  }

  onDataChannelsOpen(
    control: RTCDataChannel,
    data: RTCDataChannel,
    sctpMaxMessageSize: number
  ): void {
    this.controlChannel = control;
    this.dataChannel = data;
    this.maxWireMessageSize = Math.min(sctpMaxMessageSize || 262144, 262144);
    data.bufferedAmountLowThreshold = this.tuning.lowWaterThresholdBytes;

    // Flush any queued transfer offers
    const flushedIds = new Set<string>();
    const queued = this.pendingOutgoingOffers.splice(
      0,
      this.pendingOutgoingOffers.length
    );
    for (const msg of queued) {
      if (msg.type === "transfer-offer") {
        flushedIds.add(msg.metadata.transferId);
      }
      this.sendControl(msg);
    }

    // Re-send unaccepted offers or sync reconnecting outgoing transfers
    for (const [transferId, item] of this.items.entries()) {
      if (item.direction !== "send") continue;
      if (
        item.state === "pending-acceptance" &&
        !flushedIds.has(transferId)
      ) {
        this.sendControl({ type: "transfer-offer", metadata: item.metadata });
      } else if (
        item.state === "reconnecting" ||
        item.state === "preparing"
      ) {
        const session = this.sendSessions.get(transferId);
        if (session?.file) {
          this.sendControl({
            type: "resume-sync-request",
            transferId,
            fileName: item.metadata.fileName,
            fileSize: item.metadata.fileSize,
            lastModified: item.metadata.lastModified,
            quickFingerprint: item.metadata.quickFingerprint,
            chunkSize: item.metadata.chunkSize,
            totalChunks: item.metadata.totalChunks,
          });
        }
      }
    }
  }

  onDataChannelsClosed(): void {
    this.controlChannel = null;
    this.dataChannel = null;
    this.wakeAllWaiters();

    for (const [transferId, item] of this.items.entries()) {
      if (item.state === "transferring" || item.state === "preparing") {
        item.state = "reconnecting";
        item.currentSpeedBps = 0;
        item.updatedAt = Date.now();

        if (item.direction === "send") {
          const s = this.sendSessions.get(transferId);
          s?.tracker.mergeRemoteHaveBitmap(null);
        } else {
          const r = this.receiveSessions.get(transferId);
          if (r) {
            void r.writer?.commitCheckpoint();
            void this.persistReceiveState(r, "paused");
          }
        }
      }
    }
    this.emitItems();
  }

  onBufferedAmountLow(): void {
    const list = this.bufferLowResolvers.splice(
      0,
      this.bufferLowResolvers.length
    );
    for (const resolve of list) resolve();
  }

  private wakeAckWaiters(): void {
    const list = this.ackWakeResolvers.splice(0, this.ackWakeResolvers.length);
    for (const resolve of list) resolve();
  }

  private wakeAllWaiters(): void {
    this.onBufferedAmountLow();
    this.wakeAckWaiters();
  }

  private sendControl(msg: ControlMessage): boolean {
    if (!this.controlChannel || this.controlChannel.readyState !== "open") {
      return false;
    }
    this.controlChannel.send(JSON.stringify(msg));
    return true;
  }

  async queueSendFiles(files: File[]): Promise<TransferItem[]> {
    const created: TransferItem[] = [];
    for (const file of files) {
      const transferId = crypto.randomUUID();
      const chunkSize = this.tuning.chunkSize;
      const totalChunks =
        file.size === 0 ? 0 : Math.ceil(file.size / chunkSize);

      const quickFingerprint = await computeQuickFileFingerprint(file);
      const metadata: TransferMetadata = {
        transferId,
        fileName: file.name,
        fileSize: file.size,
        mimeType: file.type || "application/octet-stream",
        lastModified: file.lastModified,
        chunkSize,
        totalChunks,
        quickFingerprint,
        perChunkSha256: this.tuning.perChunkSha256,
        createdAt: Date.now(),
      };

      const tracker = new SendWindowTracker(totalChunks, chunkSize, file.size);
      const session: SendSession = {
        transferId,
        transferIdBytes: uuidToBytes(transferId),
        file,
        tracker,
        sampler: new SpeedSampler(),
        hashAbort: null,
        computedSha256: null,
        hashProgressBytes: 0,
        completeSent: false,
        retransmittedChunks: 0,
      };
      this.sendSessions.set(transferId, session);

      const item: TransferItem = {
        transferId,
        direction: "send",
        metadata,
        state: "pending-acceptance",
        bytesTransferred: 0,
        chunksCompleted: 0,
        currentSpeedBps: 0,
        averageSpeedBps: 0,
        peakSpeedBps: 0,
        etaSeconds: null,
        corruptedChunks: 0,
        retransmittedChunks: 0,
        expectedSha256: null,
        verifiedSha256: null,
        hashProgressBytes: 0,
        storageMode: null,
        savedFileReady: false,
        canResume: true,
        needsFileReselect: false,
        needsPermissionGrant: false,
        error: null,
        startedAt: null,
        completedAt: null,
        updatedAt: Date.now(),
      };
      this.items.set(transferId, item);
      created.push(item);

      await saveTransferRecord({
        transferId,
        direction: "send",
        metadata,
        state: "pending-acceptance",
        storageMode: null,
        opfsFileName: null,
        fsHandle: null,
        chunkBitmap: tracker.ackedBitmap,
        chunksCompleted: 0,
        bytesTransferred: 0,
        expectedSha256: null,
        verifiedSha256: null,
        error: null,
        createdAt: metadata.createdAt,
        updatedAt: Date.now(),
      });

      const offerMsg: ControlMessage = { type: "transfer-offer", metadata };
      if (!this.sendControl(offerMsg)) {
        this.pendingOutgoingOffers.push(offerMsg);
      }
    }

    this.emitItems();
    return created;
  }

  async reselectFileForResume(transferId: string, file: File): Promise<void> {
    const item = this.items.get(transferId);
    if (!item || item.direction !== "send") {
      throw new Error("Outgoing transfer record not found.");
    }

    if (
      file.name !== item.metadata.fileName ||
      file.size !== item.metadata.fileSize ||
      file.lastModified !== item.metadata.lastModified
    ) {
      throw new Error(
        `Selected file does not match original transfer (expected "${item.metadata.fileName}", ${item.metadata.fileSize} bytes).`
      );
    }

    const fingerprint = await computeQuickFileFingerprint(file);
    if (fingerprint !== item.metadata.quickFingerprint) {
      throw new Error(
        "File contents do not match original transfer fingerprint. Resume blocked to prevent file corruption."
      );
    }

    const record = await getTransferRecord(transferId);
    const tracker = new SendWindowTracker(
      item.metadata.totalChunks,
      item.metadata.chunkSize,
      item.metadata.fileSize,
      record?.chunkBitmap ?? null
    );

    this.sendSessions.set(transferId, {
      transferId,
      transferIdBytes: uuidToBytes(transferId),
      file,
      tracker,
      sampler: new SpeedSampler(),
      hashAbort: null,
      computedSha256: item.expectedSha256,
      hashProgressBytes: 0,
      completeSent: false,
      retransmittedChunks: 0,
    });

    item.needsFileReselect = false;
    item.error = null;
    item.state = "preparing";
    this.emitItems();

    this.sendControl({
      type: "resume-sync-request",
      transferId,
      fileName: item.metadata.fileName,
      fileSize: item.metadata.fileSize,
      lastModified: item.metadata.lastModified,
      quickFingerprint: item.metadata.quickFingerprint,
      chunkSize: item.metadata.chunkSize,
      totalChunks: item.metadata.totalChunks,
    });
  }

  async acceptIncomingTransfer(transferId: string): Promise<void> {
    const item = this.items.get(transferId);
    if (!item || item.direction !== "receive") return;

    const meta = item.metadata;
    const caps = await detectBrowserCapabilities();
    const storagePlan = selectReceiverStorageMode(caps, meta.fileSize);

    if (storagePlan.mode === "unsupported") {
      item.state = "failed";
      item.error = storagePlan.error;
      this.sendControl({
        type: "transfer-reject",
        transferId,
        reason: storagePlan.error || "Unsupported storage environment",
      });
      this.emitItems();
      return;
    }

    item.state = "preparing";
    item.error = storagePlan.warning;
    item.storageMode = storagePlan.mode;
    this.emitItems();

    let session = this.receiveSessions.get(transferId);
    if (!session) {
      const existingRec = await findMatchingIncompleteReceiveTransfer(meta);
      const bitmapBytes = Math.ceil(meta.totalChunks / 8);
      const bitmap = new Uint8Array(bitmapBytes);
      if (existingRec?.chunkBitmap) {
        bitmap.set(
          existingRec.chunkBitmap.subarray(
            0,
            Math.min(bitmapBytes, existingRec.chunkBitmap.length)
          )
        );
      }

      session = {
        transferId,
        metadata: meta,
        bitmap,
        chunksCompleted: existingRec?.chunksCompleted ?? 0,
        bytesTransferred: existingRec?.bytesTransferred ?? 0,
        contiguousUpTo: 0,
        writer: null,
        reassembler: new ChunkReassembler(),
        sampler: new SpeedSampler(),
        pendingAckChunks: [],
        ackFlushTimer: null,
        lastDbSaveAt: 0,
        writeQueue: Promise.resolve(),
        expectedSha256: existingRec?.expectedSha256 ?? null,
        corruptedChunks: 0,
        verifyingStarted: false,
        hashProgressBytes: 0,
      };
      this.receiveSessions.set(transferId, session);
    }

    try {
      const existingRec = await findMatchingIncompleteReceiveTransfer(meta);
      let writer: ReceiverDiskWriter;
      let isResuming = false;

      if (storagePlan.mode === "file-system-access") {
        if (existingRec?.fsHandle) {
          writer = new FileSystemAccessDiskWriter(existingRec.fsHandle);
          isResuming = true;
        } else {
          try {
            const picker = (
              window as unknown as {
                showSaveFilePicker: (opts?: {
                  suggestedName?: string;
                }) => Promise<FileSystemFileHandle>;
              }
            ).showSaveFilePicker;
            const handle = await picker({
              suggestedName: sanitizeFileName(meta.fileName),
            });
            writer = new FileSystemAccessDiskWriter(handle);
          } catch (pickerErr) {
            // If user explicitly cancelled the save picker, abort acceptance cleanly.
            if (
              pickerErr instanceof DOMException &&
              pickerErr.name === "AbortError"
            ) {
              throw pickerErr;
            }
            // In headless / restricted frames where showSaveFilePicker throws SecurityError,
            // fall back transparently to crash-safe OPFS disk staging if supported.
            if (!caps.opfsSupported) {
              throw pickerErr;
            }
            const opfsName = `${transferId}-${sanitizeFileName(meta.fileName)}`;
            writer = new OpfsWorkerDiskWriter(opfsName, meta.fileSize);
            storagePlan.mode = "opfs-worker";
            item.storageMode = "opfs-worker";
          }
        }
      } else if (storagePlan.mode === "opfs-worker") {
        const opfsName =
          existingRec?.opfsFileName ||
          `${transferId}-${sanitizeFileName(meta.fileName)}`;
        writer = new OpfsWorkerDiskWriter(opfsName, meta.fileSize);
        isResuming = Boolean(existingRec?.opfsFileName);
      } else {
        writer = new BoundedMemoryDiskWriter(meta.fileSize);
      }

      session.writer = writer;
      if (isResuming) {
        const { committedBytes } = await writer.initResume();
        this.reconcileBitmapWithDiskSize(session, committedBytes);
      } else {
        await writer.initNew();
      }
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : "Failed to initialize disk storage";
      item.state = "pending-acceptance";
      item.error = msg;
      this.emitItems();
      return;
    }

    item.needsPermissionGrant = false;
    item.chunksCompleted = session.chunksCompleted;
    item.bytesTransferred = session.bytesTransferred;
    item.startedAt = item.startedAt ?? Date.now();
    session.sampler.reset(session.bytesTransferred);

    // Handle 0-byte empty file immediately
    if (meta.totalChunks === 0) {
      await session.writer.commitCheckpoint();
      item.state = "verifying";
      this.sendControl({
        type: "transfer-accept",
        transferId,
        haveBitmapBase64: null,
        haveChunksCount: 0,
        storageMode: storagePlan.mode,
      });
      this.emitItems();
      return;
    }

    item.state = "transferring";
    this.callbacks.onStatusHint("Transferring");
    await this.persistReceiveState(session, "transferring");

    const haveBitmapBase64 =
      session.chunksCompleted > 0 ? encodeBitmapBase64(session.bitmap) : null;

    this.sendControl({
      type: "transfer-accept",
      transferId,
      haveBitmapBase64,
      haveChunksCount: session.chunksCompleted,
      storageMode: storagePlan.mode,
    });
    this.emitItems();
  }

  rejectIncomingTransfer(transferId: string, reason = "Declined by recipient"): void {
    const item = this.items.get(transferId);
    if (!item || item.direction !== "receive") return;
    item.state = "cancelled";
    item.error = reason;
    this.sendControl({ type: "transfer-reject", transferId, reason });
    this.emitItems();
  }

  pauseTransfer(transferId: string): void {
    const item = this.items.get(transferId);
    if (!item) return;
    if (item.state !== "transferring" && item.state !== "preparing") return;
    item.state = "paused";
    item.currentSpeedBps = 0;
    item.updatedAt = Date.now();

    if (item.direction === "receive") {
      const r = this.receiveSessions.get(transferId);
      if (r) {
        void r.writer?.commitCheckpoint().then(() =>
          this.persistReceiveState(r, "paused")
        );
      }
    } else {
      const s = this.sendSessions.get(transferId);
      if (s) {
        void this.persistSendState(s, item, "paused");
      }
    }

    this.sendControl({ type: "transfer-pause", transferId });
    this.emitItems();
  }

  async resumeTransfer(transferId: string): Promise<void> {
    const item = this.items.get(transferId);
    if (!item) return;

    if (item.direction === "receive") {
      await this.acceptIncomingTransfer(transferId);
      const r = this.receiveSessions.get(transferId);
      if (r) {
        this.sendControl({
          type: "transfer-resume",
          transferId,
          haveBitmapBase64:
            r.chunksCompleted > 0 ? encodeBitmapBase64(r.bitmap) : null,
          haveChunksCount: r.chunksCompleted,
        });
      }
      return;
    }

    const s = this.sendSessions.get(transferId);
    if (!s?.file) {
      item.needsFileReselect = true;
      item.error = "Please reselect the original file to resume sending.";
      this.emitItems();
      return;
    }

    item.state = "preparing";
    this.emitItems();
    this.sendControl({
      type: "resume-sync-request",
      transferId,
      fileName: item.metadata.fileName,
      fileSize: item.metadata.fileSize,
      lastModified: item.metadata.lastModified,
      quickFingerprint: item.metadata.quickFingerprint,
      chunkSize: item.metadata.chunkSize,
      totalChunks: item.metadata.totalChunks,
    });
  }

  async cancelTransfer(transferId: string): Promise<void> {
    const item = this.items.get(transferId);
    if (!item) return;
    item.state = "cancelled";
    item.currentSpeedBps = 0;
    item.updatedAt = Date.now();

    this.sendControl({
      type: "transfer-cancel",
      transferId,
      reason: "Cancelled by user",
    });

    const s = this.sendSessions.get(transferId);
    if (s) {
      s.hashAbort?.abort();
      this.sendSessions.delete(transferId);
    }

    const r = this.receiveSessions.get(transferId);
    if (r) {
      if (r.ackFlushTimer) clearTimeout(r.ackFlushTimer);
      await r.writer?.cleanupPartial();
      r.reassembler.clear();
      this.receiveSessions.delete(transferId);
    }

    const rec = await getTransferRecord(transferId);
    if (rec) {
      await saveTransferRecord({ ...rec, state: "cancelled" });
    }
    this.emitItems();
  }

  async exportCompletedOpfsFile(transferId: string): Promise<void> {
    const r = this.receiveSessions.get(transferId);
    const item = this.items.get(transferId);
    if (r?.writer && item) {
      await r.writer.exportIfNeeded(sanitizeFileName(item.metadata.fileName));
    }
  }

  async handleControlMessage(raw: string): Promise<void> {
    let msg: ControlMessage;
    try {
      msg = JSON.parse(raw) as ControlMessage;
    } catch {
      return;
    }

    switch (msg.type) {
      case "ping": {
        this.sendControl({ type: "pong", id: msg.id, sentAt: msg.sentAt });
        return;
      }

      case "pong": {
        const rtt = Math.max(0, Math.round(performance.now() - msg.sentAt));
        this.callbacks.onPingRtt(rtt);
        return;
      }

      case "transfer-offer": {
        const err = validateTransferMetadata(msg.metadata);
        if (err) {
          this.logger.log("warn", "transfer", "Rejected invalid transfer offer", {
            err,
          });
          return;
        }
        const meta = msg.metadata;
        const existing = await findMatchingIncompleteReceiveTransfer(meta);

        const item: TransferItem = {
          transferId: meta.transferId,
          direction: "receive",
          metadata: meta,
          state: "pending-acceptance",
          bytesTransferred: existing?.bytesTransferred ?? 0,
          chunksCompleted: existing?.chunksCompleted ?? 0,
          currentSpeedBps: 0,
          averageSpeedBps: 0,
          peakSpeedBps: 0,
          etaSeconds: null,
          corruptedChunks: 0,
          retransmittedChunks: 0,
          expectedSha256: existing?.expectedSha256 ?? null,
          verifiedSha256: null,
          hashProgressBytes: 0,
          storageMode: existing?.storageMode ?? null,
          savedFileReady: false,
          canResume: Boolean(existing && existing.chunksCompleted > 0),
          needsFileReselect: false,
          needsPermissionGrant: Boolean(
            existing?.storageMode === "file-system-access"
          ),
          error: null,
          startedAt: null,
          completedAt: null,
          updatedAt: Date.now(),
        };
        this.items.set(meta.transferId, item);
        this.emitItems();
        return;
      }

      case "transfer-accept":
      case "transfer-resume": {
        const s = this.sendSessions.get(msg.transferId);
        const item = this.items.get(msg.transferId);
        if (!s || !item) return;

        const remoteBitmap = msg.haveBitmapBase64
          ? decodeBitmapBase64(msg.haveBitmapBase64)
          : null;
        s.tracker.mergeRemoteHaveBitmap(remoteBitmap);
        item.chunksCompleted = s.tracker.ackedCount;
        item.bytesTransferred = s.tracker.bytesAcked;
        item.state = "transferring";
        item.startedAt = item.startedAt ?? Date.now();
        s.sampler.reset(item.bytesTransferred);
        this.callbacks.onStatusHint("Transferring");

        this.ensureSenderHashStarted(s, item);
        this.emitItems();
        void this.maybeCompleteSender(s, item);
        this.ensureSendLoopRunning();
        return;
      }

      case "transfer-reject": {
        const item = this.items.get(msg.transferId);
        if (!item) return;
        item.state = "cancelled";
        item.error = msg.reason;
        this.sendSessions.get(msg.transferId)?.hashAbort?.abort();
        this.emitItems();
        return;
      }

      case "transfer-pause": {
        const item = this.items.get(msg.transferId);
        if (!item) return;
        item.state = "paused";
        item.currentSpeedBps = 0;
        if (item.direction === "receive") {
          const r = this.receiveSessions.get(msg.transferId);
          if (r) {
            void r.writer?.commitCheckpoint().then(() =>
              this.persistReceiveState(r, "paused")
            );
          }
        }
        this.emitItems();
        return;
      }

      case "transfer-cancel": {
        const item = this.items.get(msg.transferId);
        if (!item) return;
        item.state = "cancelled";
        item.currentSpeedBps = 0;
        item.error = msg.reason || "Cancelled by peer";
        const r = this.receiveSessions.get(msg.transferId);
        if (r) {
          await r.writer?.cleanupPartial();
          this.receiveSessions.delete(msg.transferId);
        }
        this.sendSessions.get(msg.transferId)?.hashAbort?.abort();
        this.sendSessions.delete(msg.transferId);
        this.emitItems();
        return;
      }

      case "chunk-ack": {
        const s = this.sendSessions.get(msg.transferId);
        const item = this.items.get(msg.transferId);
        if (!s || !item) return;
        const newlyAcked = s.tracker.applyAck(msg.ackedChunks);
        if (newlyAcked > 0) {
          s.sampler.record(newlyAcked);
          item.chunksCompleted = s.tracker.ackedCount;
          item.bytesTransferred = s.tracker.bytesAcked;
          item.updatedAt = Date.now();
          if (item.chunksCompleted % 32 === 0) {
            void this.persistSendState(s, item, item.state);
          }
        }
        this.wakeAckWaiters();
        void this.maybeCompleteSender(s, item);
        return;
      }

      case "chunk-nack": {
        const s = this.sendSessions.get(msg.transferId);
        const item = this.items.get(msg.transferId);
        if (!s || !item) return;
        this.logger.log("warn", "transfer", "Chunk NACK received; queueing retransmit", {
          transferId: msg.transferId,
          chunkIndex: msg.chunkIndex,
          reason: msg.reason,
        });
        s.tracker.queueNack(msg.chunkIndex);
        s.retransmittedChunks++;
        item.retransmittedChunks = s.retransmittedChunks;
        this.totalRetransmitted++;
        this.callbacks.onDiagnosticsDelta({
          retransmittedChunks: this.totalRetransmitted,
        });
        this.ensureSendLoopRunning();
        return;
      }

      case "transfer-complete": {
        const r = this.receiveSessions.get(msg.transferId);
        const item = this.items.get(msg.transferId);
        if (!r || !item) return;
        r.expectedSha256 = msg.sha256;
        item.expectedSha256 = msg.sha256;
        void this.maybeVerifyReceiver(r, item);
        return;
      }

      case "transfer-verified": {
        const item = this.items.get(msg.transferId);
        if (!item) return;
        if (msg.ok) {
          item.state = "completed";
          item.verifiedSha256 = msg.sha256 ?? item.expectedSha256;
          item.completedAt = Date.now();
          item.currentSpeedBps = 0;
          item.etaSeconds = 0;
          const s = this.sendSessions.get(msg.transferId);
          if (s) {
            void this.persistSendState(s, item, "completed");
          }
          this.callbacks.onStatusHint("Completed");
        } else {
          item.state = "failed";
          item.error =
            msg.error || "Receiver integrity verification failed (SHA-256 mismatch)";
          this.callbacks.onStatusHint("Failed");
        }
        this.emitItems();
        return;
      }

      case "transfer-error": {
        const item = this.items.get(msg.transferId);
        if (!item) return;
        item.state = "failed";
        item.error = msg.message;
        item.currentSpeedBps = 0;
        this.emitItems();
        return;
      }

      case "resume-sync-request": {
        // Receiver receives resume sync check from reconnected sender
        let r = this.receiveSessions.get(msg.transferId);
        let item = this.items.get(msg.transferId);

        if (!r) {
          const rec = await findMatchingIncompleteReceiveTransfer({
            transferId: msg.transferId,
            fileName: msg.fileName,
            fileSize: msg.fileSize,
            mimeType: "application/octet-stream",
            lastModified: msg.lastModified,
            chunkSize: msg.chunkSize,
            totalChunks: msg.totalChunks,
            quickFingerprint: msg.quickFingerprint,
            perChunkSha256: false,
            createdAt: Date.now(),
          });

          if (!rec) {
            this.sendControl({
              type: "resume-sync-response",
              transferId: msg.transferId,
              matched: false,
              haveBitmapBase64: null,
              haveChunksCount: 0,
              reason: "No matching partial transfer found on receiver.",
            });
            return;
          }

          // Rehydrate receive session if handle/OPFS exists
          const bitmap = new Uint8Array(Math.ceil(rec.metadata.totalChunks / 8));
          bitmap.set(
            rec.chunkBitmap.subarray(
              0,
              Math.min(bitmap.length, rec.chunkBitmap.length)
            )
          );

          r = {
            transferId: msg.transferId,
            metadata: rec.metadata,
            bitmap,
            chunksCompleted: rec.chunksCompleted,
            bytesTransferred: rec.bytesTransferred,
            contiguousUpTo: 0,
            writer: null,
            reassembler: new ChunkReassembler(),
            sampler: new SpeedSampler(),
            pendingAckChunks: [],
            ackFlushTimer: null,
            lastDbSaveAt: 0,
            writeQueue: Promise.resolve(),
            expectedSha256: rec.expectedSha256,
            corruptedChunks: 0,
            verifyingStarted: false,
            hashProgressBytes: 0,
          };
          this.receiveSessions.set(msg.transferId, r);

          if (rec.storageMode === "opfs-worker" && rec.opfsFileName) {
            r.writer = new OpfsWorkerDiskWriter(
              rec.opfsFileName,
              rec.metadata.fileSize
            );
            const { committedBytes } = await r.writer.initResume();
            this.reconcileBitmapWithDiskSize(r, committedBytes);
          } else if (rec.storageMode === "file-system-access" && rec.fsHandle) {
            try {
              const handleWithPerm = rec.fsHandle as FileSystemFileHandle & {
                queryPermission?: (d: { mode: string }) => Promise<PermissionState>;
              };
              const perm = handleWithPerm.queryPermission
                ? await handleWithPerm.queryPermission({ mode: "readwrite" })
                : "prompt";
              if (perm === "granted") {
                r.writer = new FileSystemAccessDiskWriter(rec.fsHandle);
                const { committedBytes } = await r.writer.initResume();
                this.reconcileBitmapWithDiskSize(r, committedBytes);
              } else {
                // Needs user gesture click to grant permission
                if (!item) {
                  item = {
                    transferId: msg.transferId,
                    direction: "receive",
                    metadata: rec.metadata,
                    state: "paused",
                    bytesTransferred: rec.bytesTransferred,
                    chunksCompleted: rec.chunksCompleted,
                    currentSpeedBps: 0,
                    averageSpeedBps: 0,
                    peakSpeedBps: 0,
                    etaSeconds: null,
                    corruptedChunks: 0,
                    retransmittedChunks: 0,
                    expectedSha256: rec.expectedSha256,
                    verifiedSha256: null,
                    hashProgressBytes: 0,
                    storageMode: rec.storageMode,
                    savedFileReady: false,
                    canResume: true,
                    needsFileReselect: false,
                    needsPermissionGrant: true,
                    error: "Click Resume to grant disk write permission.",
                    startedAt: null,
                    completedAt: null,
                    updatedAt: Date.now(),
                  };
                  this.items.set(msg.transferId, item);
                  this.emitItems();
                }
                return;
              }
            } catch {
              return;
            }
          }
        }

        if (r.writer) {
          const { committedBytes } = await r.writer.initResume();
          this.reconcileBitmapWithDiskSize(r, committedBytes);
        }

        if (!item) {
          item = {
            transferId: msg.transferId,
            direction: "receive",
            metadata: r.metadata,
            state: "transferring",
            bytesTransferred: r.bytesTransferred,
            chunksCompleted: r.chunksCompleted,
            currentSpeedBps: 0,
            averageSpeedBps: 0,
            peakSpeedBps: 0,
            etaSeconds: null,
            corruptedChunks: 0,
            retransmittedChunks: 0,
            expectedSha256: r.expectedSha256,
            verifiedSha256: null,
            hashProgressBytes: 0,
            storageMode: r.writer?.mode ?? null,
            savedFileReady: false,
            canResume: true,
            needsFileReselect: false,
            needsPermissionGrant: false,
            error: null,
            startedAt: Date.now(),
            completedAt: null,
            updatedAt: Date.now(),
          };
          this.items.set(msg.transferId, item);
        } else {
          item.state = "transferring";
          item.chunksCompleted = r.chunksCompleted;
          item.bytesTransferred = r.bytesTransferred;
        }
        r.sampler.reset(r.bytesTransferred);
        this.emitItems();

        this.sendControl({
          type: "resume-sync-response",
          transferId: msg.transferId,
          matched: true,
          haveBitmapBase64:
            r.chunksCompleted > 0 ? encodeBitmapBase64(r.bitmap) : null,
          haveChunksCount: r.chunksCompleted,
        });
        return;
      }

      case "resume-sync-response": {
        const s = this.sendSessions.get(msg.transferId);
        const item = this.items.get(msg.transferId);
        if (!s || !item) return;

        if (!msg.matched) {
          // Receiver lost partial file — re-offer cleanly from scratch!
          this.sendControl({
            type: "transfer-offer",
            metadata: item.metadata,
          });
          return;
        }

        const remoteBitmap = msg.haveBitmapBase64
          ? decodeBitmapBase64(msg.haveBitmapBase64)
          : null;
        s.tracker.mergeRemoteHaveBitmap(remoteBitmap);
        item.chunksCompleted = s.tracker.ackedCount;
        item.bytesTransferred = s.tracker.bytesAcked;
        item.state = "transferring";
        s.sampler.reset(item.bytesTransferred);
        this.ensureSenderHashStarted(s, item);
        this.emitItems();
        void this.maybeCompleteSender(s, item);
        this.ensureSendLoopRunning();
        return;
      }
    }
  }

  handleBinaryData(buffer: ArrayBuffer): void {
    let frame;
    try {
      frame = decodeChunkFrame(buffer);
    } catch (err) {
      this.logger.log("warn", "transfer", "Malformed binary frame dropped", {
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const r = this.receiveSessions.get(frame.transferId);
    const item = this.items.get(frame.transferId);
    if (!r || !item || item.state === "cancelled" || item.state === "failed") {
      return;
    }

    if (!frame.crcValid) {
      r.corruptedChunks++;
      item.corruptedChunks = r.corruptedChunks;
      this.totalCorruptedDetected++;
      this.callbacks.onDiagnosticsDelta({
        corruptedChunksDetected: this.totalCorruptedDetected,
      });
      this.sendControl({
        type: "chunk-nack",
        transferId: frame.transferId,
        chunkIndex: frame.chunkIndex,
        reason: "crc32-mismatch",
      });
      return;
    }

    let assembled;
    try {
      assembled = r.reassembler.addFrame({
        chunkIndex: frame.chunkIndex,
        subOffset: frame.subOffset,
        chunkTotalLength: frame.chunkTotalLength,
        payload: frame.payload,
        isLastSubframe: frame.isLastSubframe,
        chunkSha256: frame.chunkSha256,
      });
    } catch {
      this.sendControl({
        type: "chunk-nack",
        transferId: frame.transferId,
        chunkIndex: frame.chunkIndex,
        reason: "reassembly-error",
      });
      return;
    }

    if (!assembled.complete || !assembled.data) return;

    if (assembled.expectedSha256) {
      const actualSha = sha256Bytes(assembled.data);
      if (!bytesEqual(actualSha, assembled.expectedSha256)) {
        r.corruptedChunks++;
        item.corruptedChunks = r.corruptedChunks;
        this.totalCorruptedDetected++;
        this.callbacks.onDiagnosticsDelta({
          corruptedChunksDetected: this.totalCorruptedDetected,
        });
        this.sendControl({
          type: "chunk-nack",
          transferId: frame.transferId,
          chunkIndex: frame.chunkIndex,
          reason: "chunk-sha256-mismatch",
        });
        return;
      }
    }

    const chunkIndex = frame.chunkIndex;
    const chunkData = assembled.data;
    const byteOffset = chunkIndex * r.metadata.chunkSize;

    // Serialize disk writes onto receive session queue (bounded by sender inFlight window!)
    r.writeQueue = r.writeQueue.then(async () => {
      if (!r.writer || item.state === "cancelled" || item.state === "failed") {
        return;
      }
      try {
        await r.writer.writeChunk(byteOffset, chunkData);
      } catch (err) {
        const message =
          err instanceof Error && err.name === "QuotaExceededError"
            ? "Insufficient disk or browser storage space for this file."
            : err instanceof Error
              ? `Disk write failed: ${err.message}`
              : "Disk write failed.";
        item.state = "failed";
        item.error = message;
        item.currentSpeedBps = 0;
        this.sendControl({
          type: "transfer-error",
          transferId: r.transferId,
          message,
        });
        this.callbacks.onStatusHint("Failed");
        this.emitItems();
        return;
      }

      if (!hasChunkBit(r.bitmap, chunkIndex)) {
        setChunkBit(r.bitmap, chunkIndex);
        r.chunksCompleted++;
        r.bytesTransferred = Math.min(
          r.metadata.fileSize,
          r.bytesTransferred + chunkData.length
        );
        r.sampler.record(chunkData.length);
        item.chunksCompleted = r.chunksCompleted;
        item.bytesTransferred = r.bytesTransferred;
        item.updatedAt = Date.now();
      }

      while (
        r.contiguousUpTo < r.metadata.totalChunks &&
        hasChunkBit(r.bitmap, r.contiguousUpTo)
      ) {
        r.contiguousUpTo++;
      }

      r.pendingAckChunks.push(chunkIndex);
      if (r.pendingAckChunks.length >= 8) {
        this.flushPendingAcks(r);
      } else if (!r.ackFlushTimer) {
        r.ackFlushTimer = setTimeout(() => {
          r.ackFlushTimer = null;
          this.flushPendingAcks(r);
        }, 60);
      }

      const now = Date.now();
      if (
        now - r.lastDbSaveAt > 1500 ||
        r.chunksCompleted === r.metadata.totalChunks
      ) {
        r.lastDbSaveAt = now;
        void this.persistReceiveState(r, item.state);
      }

      if (r.chunksCompleted >= r.metadata.totalChunks) {
        queueMicrotask(() => void this.maybeVerifyReceiver(r, item));
      }
    });
  }

  private flushPendingAcks(r: ReceiveSession): void {
    if (r.pendingAckChunks.length === 0) return;
    const batch = r.pendingAckChunks.splice(0, r.pendingAckChunks.length);
    this.sendControl({
      type: "chunk-ack",
      transferId: r.transferId,
      ackedChunks: batch,
      contiguousUpTo: r.contiguousUpTo,
      windowCredits: 64,
    });
  }

  private ensureSenderHashStarted(s: SendSession, item: TransferItem): void {
    if (s.computedSha256 || s.hashAbort || !s.file) return;
    const abort = new AbortController();
    s.hashAbort = abort;

    void hashFileWithWorker(
      s.file,
      (hashed) => {
        s.hashProgressBytes = hashed;
        item.hashProgressBytes = hashed;
      },
      abort.signal
    )
      .then((digest) => {
        s.computedSha256 = digest;
        item.expectedSha256 = digest;
        this.emitItems();
        void this.maybeCompleteSender(s, item);
      })
      .catch((err) => {
        if ((err as Error).name !== "AbortError") {
          this.logger.log("error", "transfer", "Sender file hashing failed", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
  }

  private async maybeCompleteSender(
    s: SendSession,
    item: TransferItem
  ): Promise<void> {
    if (s.completeSent || item.state === "cancelled" || item.state === "failed") {
      return;
    }
    if (!s.tracker.isComplete()) return;

    item.state = "verifying";
    item.currentSpeedBps = 0;
    this.callbacks.onStatusHint("Verifying file");
    this.emitItems();

    if (!s.computedSha256) return;

    s.completeSent = true;
    this.sendControl({
      type: "transfer-complete",
      transferId: s.transferId,
      sha256: s.computedSha256,
    });
  }

  private async maybeVerifyReceiver(
    r: ReceiveSession,
    item: TransferItem
  ): Promise<void> {
    await r.writeQueue;
    if (r.verifyingStarted || item.state === "cancelled" || item.state === "failed") {
      return;
    }
    if (r.chunksCompleted < r.metadata.totalChunks) return;
    if (!r.expectedSha256 || !r.writer) return;

    r.verifyingStarted = true;
    item.state = "verifying";
    item.currentSpeedBps = 0;
    this.callbacks.onStatusHint("Verifying file");
    this.emitItems();

    try {
      const actualSha = await r.writer.finalizeAndVerifySha256((hashed) => {
        r.hashProgressBytes = hashed;
        item.hashProgressBytes = hashed;
      });

      if (actualSha !== r.expectedSha256) {
        const msg = `Integrity verification failed: SHA-256 mismatch (expected ${r.expectedSha256.slice(0, 12)}..., got ${actualSha.slice(0, 12)}...).`;
        item.state = "failed";
        item.error = msg;
        this.sendControl({
          type: "transfer-verified",
          transferId: r.transferId,
          ok: false,
          error: msg,
        });
        await this.persistReceiveState(r, "failed", msg);
        this.callbacks.onStatusHint("Failed");
        this.emitItems();
        return;
      }

      item.verifiedSha256 = actualSha;
      item.state = "completed";
      item.completedAt = Date.now();
      item.etaSeconds = 0;

      if (r.writer.mode !== "file-system-access") {
        await r.writer.exportIfNeeded(sanitizeFileName(r.metadata.fileName));
      } else {
        await r.writer.close();
      }
      item.savedFileReady = true;

      await this.persistReceiveState(r, "completed", null, actualSha);
      this.sendControl({
        type: "transfer-verified",
        transferId: r.transferId,
        ok: true,
        sha256: actualSha,
      });
      this.callbacks.onStatusHint("Completed");
      this.emitItems();
    } catch (err) {
      const msg =
        err instanceof Error
          ? `Verification failed: ${err.message}`
          : "Verification failed";
      item.state = "failed";
      item.error = msg;
      this.sendControl({
        type: "transfer-verified",
        transferId: r.transferId,
        ok: false,
        error: msg,
      });
      this.callbacks.onStatusHint("Failed");
      this.emitItems();
    }
  }

  private reconcileBitmapWithDiskSize(
    r: ReceiveSession,
    committedBytes: number
  ): void {
    const chunkSize = r.metadata.chunkSize;
    const totalChunks = r.metadata.totalChunks;
    for (let i = 0; i < totalChunks; i++) {
      const expectedEnd = Math.min(
        (i + 1) * chunkSize,
        r.metadata.fileSize
      );
      if (expectedEnd > committedBytes) {
        clearChunkBit(r.bitmap, i);
      }
    }
    r.chunksCompleted = countSetBits(r.bitmap, totalChunks);
    let bytes = 0;
    for (let i = 0; i < totalChunks; i++) {
      if (hasChunkBit(r.bitmap, i)) {
        bytes += Math.min(chunkSize, r.metadata.fileSize - i * chunkSize);
      }
    }
    r.bytesTransferred = bytes;
    r.contiguousUpTo = 0;
    while (
      r.contiguousUpTo < totalChunks &&
      hasChunkBit(r.bitmap, r.contiguousUpTo)
    ) {
      r.contiguousUpTo++;
    }
  }

  private ensureSendLoopRunning(): void {
    if (this.sendLoopRunning || this.destroyed) return;
    this.sendLoopRunning = true;
    void this.runSendLoop().finally(() => {
      this.sendLoopRunning = false;
      // Re-check if more work arrived just as loop exited
      if (this.hasAnySendWork() && this.dataChannel?.readyState === "open") {
        this.ensureSendLoopRunning();
      }
    });
  }

  private hasAnySendWork(): boolean {
    for (const [transferId, item] of this.items.entries()) {
      if (item.direction === "send" && item.state === "transferring") {
        const s = this.sendSessions.get(transferId);
        if (s?.file && s.tracker.hasPendingToSend()) {
          return true;
        }
      }
    }
    return false;
  }

  private waitForBufferLow(): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        resolve();
      }, 80);
      this.bufferLowResolvers.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private waitForAckOrChange(): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        resolve();
      }, 80);
      this.ackWakeResolvers.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private async runSendLoop(): Promise<void> {
    while (!this.destroyed && this.dataChannel?.readyState === "open") {
      if (this.dataChannel.bufferedAmount >= this.tuning.highWaterMarkBytes) {
        await this.waitForBufferLow();
        continue;
      }

      let dispatchedAny = false;
      let blockedByInFlightWindow = false;

      for (const [transferId, item] of this.items.entries()) {
        if (item.direction !== "send" || item.state !== "transferring") {
          continue;
        }
        const s = this.sendSessions.get(transferId);
        if (!s?.file) continue;

        if (!s.tracker.hasPendingToSend()) {
          continue;
        }

        if (s.tracker.inFlightBytes >= this.tuning.maxInFlightBytes) {
          blockedByInFlightWindow = true;
          continue;
        }

        const picked = s.tracker.pickNextChunk();
        if (!picked) continue;

        const start = picked.index * item.metadata.chunkSize;
        const end = Math.min(
          start + item.metadata.chunkSize,
          item.metadata.fileSize
        );
        const rawBuf = await s.file.slice(start, end).arrayBuffer();
        const chunkBytes = new Uint8Array(rawBuf);

        // Re-check state after async slice read
        if (
          this.destroyed ||
          !this.dataChannel ||
          this.dataChannel.readyState !== "open" ||
          item.state !== "transferring"
        ) {
          break;
        }

        const chunkSha = item.metadata.perChunkSha256
          ? sha256Bytes(chunkBytes)
          : null;

        const frames = splitChunkIntoFrames({
          transferIdBytes: s.transferIdBytes,
          chunkIndex: picked.index,
          chunkData: chunkBytes,
          maxWireMessageSize: this.maxWireMessageSize,
          isRetransmit: picked.isRetransmit,
          chunkSha256: chunkSha,
        });

        s.tracker.markSent(picked.index, chunkBytes.length);
        for (const frame of frames) {
          this.dataChannel.send(frame as unknown as ArrayBufferView<ArrayBuffer>);
        }
        dispatchedAny = true;

        if (this.dataChannel.bufferedAmount >= this.tuning.highWaterMarkBytes) {
          break;
        }
      }

      if (!dispatchedAny) {
        if (blockedByInFlightWindow) {
          await this.waitForAckOrChange();
        } else {
          break;
        }
      }
    }
  }

  private async persistSendState(
    s: SendSession,
    item: TransferItem,
    state: TransferItem["state"]
  ): Promise<void> {
    await saveTransferRecord({
      transferId: item.transferId,
      direction: "send",
      metadata: item.metadata,
      state,
      storageMode: null,
      opfsFileName: null,
      fsHandle: null,
      chunkBitmap: s.tracker.ackedBitmap,
      chunksCompleted: item.chunksCompleted,
      bytesTransferred: item.bytesTransferred,
      expectedSha256: s.computedSha256,
      verifiedSha256: item.verifiedSha256,
      error: item.error,
      createdAt: item.metadata.createdAt,
      updatedAt: Date.now(),
    }).catch(() => {});
  }

  private async persistReceiveState(
    r: ReceiveSession,
    state: TransferItem["state"],
    error: string | null = null,
    verifiedSha256: string | null = null
  ): Promise<void> {
    await saveTransferRecord({
      transferId: r.transferId,
      direction: "receive",
      metadata: r.metadata,
      state,
      storageMode: r.writer?.mode ?? null,
      opfsFileName: r.writer?.opfsFileName ?? null,
      fsHandle: r.writer?.fsHandle ?? null,
      chunkBitmap: r.bitmap,
      chunksCompleted: r.chunksCompleted,
      bytesTransferred: r.bytesTransferred,
      expectedSha256: r.expectedSha256,
      verifiedSha256,
      error,
      createdAt: r.metadata.createdAt,
      updatedAt: Date.now(),
    }).catch(() => {});
  }

  private startTelemetryTicker(): void {
    this.telemetryTimer = setInterval(() => {
      let aggCurrent = 0;
      let aggAvg = 0;
      let aggPeak = 0;
      let maxEta: number | null = null;
      let anyActive = false;

      for (const [id, item] of this.items.entries()) {
        if (item.state !== "transferring") continue;
        anyActive = true;
        const sampler =
          item.direction === "send"
            ? this.sendSessions.get(id)?.sampler
            : this.receiveSessions.get(id)?.sampler;

        if (!sampler) continue;
        const cur = sampler.getCurrentSpeedBps();
        const avg = sampler.getAverageSpeedBps();
        const peak = sampler.getPeakSpeedBps();
        const rem = Math.max(0, item.metadata.fileSize - item.bytesTransferred);
        const eta = sampler.getEtaSeconds(rem);

        item.currentSpeedBps = cur;
        item.averageSpeedBps = avg;
        item.peakSpeedBps = peak;
        item.etaSeconds = eta;

        aggCurrent += cur;
        aggAvg += avg;
        aggPeak = Math.max(aggPeak, peak);
        if (eta !== null) {
          maxEta = maxEta === null ? eta : Math.max(maxEta, eta);
        }
      }

      if (anyActive) {
        this.emitItems();
        this.callbacks.onDiagnosticsDelta({
          currentSpeedBps: aggCurrent,
          averageSpeedBps: aggAvg,
          peakSpeedBps: aggPeak,
          etaSeconds: maxEta,
        });
      }
    }, 500);

    this.adaptiveTimer = setInterval(() => {
      if (this.tuning.mode !== "adaptive") return;
      const curSpeed = Array.from(this.items.values()).reduce(
        (acc, it) => acc + (it.state === "transferring" ? it.currentSpeedBps : 0),
        0
      );
      if (curSpeed > 15 * 1024 * 1024 && this.totalRetransmitted === 0) {
        // High-speed 150-300 Mbps link detected: widen BDP pipeline window
        this.tuning.highWaterMarkBytes = 8 * 1024 * 1024;
        this.tuning.maxInFlightBytes = 24 * 1024 * 1024;
      } else if (this.totalRetransmitted > 3) {
        this.tuning.highWaterMarkBytes = 2 * 1024 * 1024;
        this.tuning.maxInFlightBytes = 8 * 1024 * 1024;
      }
    }, 2500);
  }

  async commitAllOnUnload(): Promise<void> {
    for (const r of this.receiveSessions.values()) {
      await r.writer?.commitCheckpoint().catch(() => {});
      const item = this.items.get(r.transferId);
      if (item && item.state !== "completed" && item.state !== "cancelled") {
        await this.persistReceiveState(r, "paused");
      }
    }
  }

  destroy(): void {
    this.destroyed = true;
    if (this.telemetryTimer) clearInterval(this.telemetryTimer);
    if (this.adaptiveTimer) clearInterval(this.adaptiveTimer);
    this.wakeAllWaiters();
    for (const s of this.sendSessions.values()) {
      s.hashAbort?.abort();
    }
    for (const r of this.receiveSessions.values()) {
      if (r.ackFlushTimer) clearTimeout(r.ackFlushTimer);
      void r.writer?.close();
    }
  }
}
