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
  getCachedBrowserCapabilities,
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
import { safeRandomUuid, sanitizeFileName } from "../utils/format";
import type { DiagnosticLogger } from "../utils/logger";
import {
  ChunkReassembler,
  SendWindowTracker,
  SpeedSampler,
} from "./chunk-engine";

export interface SharedFileSummary {
  sharedFileId: string;
  fileName: string;
  fileSize: number;
  mimeType: string;
  createdAt: number;
  hashReady: boolean;
}

interface SharedFileEntry {
  sharedFileId: string;
  file: File;
  fileName: string;
  fileSize: number;
  mimeType: string;
  lastModified: number;
  chunkSize: number;
  totalChunks: number;
  quickFingerprint: string;
  perChunkSha256: boolean;
  createdAt: number;
  computedSha256: string | null;
  hashAbort: AbortController | null;
  hashProgressBytes: number;
}

interface PeerChannelPair {
  peerId: string;
  peerName: string;
  control: RTCDataChannel;
  data: RTCDataChannel;
  maxWireMessageSize: number;
}

interface SendSession {
  transferId: string;
  sharedFileId: string;
  peerId: string;
  peerName: string;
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
  peerId: string;
  peerName: string;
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
  onSharedFilesUpdated?: (files: SharedFileSummary[]) => void;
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

  private peerChannels = new Map<string, PeerChannelPair>();
  private sharedFiles = new Map<string, SharedFileEntry>();
  private items = new Map<string, TransferItem>();
  private sendSessions = new Map<string, SendSession>();
  private receiveSessions = new Map<string, ReceiveSession>();

  private sendLoopRunning = false;
  private bufferLowResolvers: Array<() => void> = [];
  private ackWakeResolvers: Array<() => void> = [];
  private telemetryTimer: ReturnType<typeof setInterval> | null = null;
  private adaptiveTimer: ReturnType<typeof setInterval> | null = null;
  private destroyed = false;

  private totalCorruptedDetected = 0;
  private totalRetransmitted = 0;
  private roomId?: string;
  private joinToken?: string;

  constructor(
    logger: DiagnosticLogger,
    callbacks: TransferManagerCallbacks,
    initialTuning?: Partial<TransferTuningConfig>,
    roomContext?: { roomId?: string; joinToken?: string }
  ) {
    this.logger = logger;
    this.callbacks = callbacks;
    if (initialTuning) {
      this.tuning = { ...this.tuning, ...initialTuning };
    }
    this.roomId = roomContext?.roomId;
    this.joinToken = roomContext?.joinToken;
    if (typeof window !== "undefined") {
      void detectBrowserCapabilities().catch(() => {});
    }
    this.startTelemetryTicker();
  }

  setRoomContext(roomId?: string, joinToken?: string): void {
    this.roomId = roomId;
    this.joinToken = joinToken;
  }

  getTuning(): TransferTuningConfig {
    return this.tuning;
  }

  updateTuning(partial: Partial<TransferTuningConfig>): void {
    this.tuning = { ...this.tuning, ...partial };
    for (const pair of this.peerChannels.values()) {
      pair.data.bufferedAmountLowThreshold = this.tuning.lowWaterThresholdBytes;
    }
  }

  getItems(): TransferItem[] {
    return Array.from(this.items.values()).sort(
      (a, b) => b.metadata.createdAt - a.metadata.createdAt
    );
  }

  getSharedFiles(): SharedFileSummary[] {
    return Array.from(this.sharedFiles.values())
      .map((f) => ({
        sharedFileId: f.sharedFileId,
        fileName: f.fileName,
        fileSize: f.fileSize,
        mimeType: f.mimeType,
        createdAt: f.createdAt,
        hashReady: Boolean(f.computedSha256),
      }))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  private emitItems(): void {
    this.callbacks.onTransfersUpdated(this.getItems());
  }

  private emitSharedFiles(): void {
    this.callbacks.onSharedFilesUpdated?.(this.getSharedFiles());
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
        roomId: rec.roomId,
        peerName: rec.peerName,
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
    peerId: string,
    peerName: string,
    control: RTCDataChannel,
    data: RTCDataChannel,
    sctpMaxMessageSize: number
  ): void {
    const maxWireMessageSize = Math.min(sctpMaxMessageSize || 262144, 262144);
    data.bufferedAmountLowThreshold = this.tuning.lowWaterThresholdBytes;
    this.peerChannels.set(peerId, {
      peerId,
      peerName,
      control,
      data,
      maxWireMessageSize,
    });

    // Update peer name on existing items for this peer, and attach reopened room transfers
    for (const item of this.items.values()) {
      if (item.peerId === peerId) {
        item.peerName = peerName;
      } else if (
        !item.peerId &&
        item.roomId &&
        item.roomId === this.roomId &&
        item.state === "paused"
      ) {
        item.peerId = peerId;
        item.peerName = peerName;
      }
    }

    // Ensure every active shared file has a delivery for this peer
    for (const sharedFile of this.sharedFiles.values()) {
      const existing = Array.from(this.sendSessions.values()).find(
        (s) => s.sharedFileId === sharedFile.sharedFileId && s.peerId === peerId
      );
      if (!existing) {
        void this.createAndOfferDelivery(sharedFile, peerId, peerName);
      }
    }

    // Re-send unaccepted offers or sync reconnecting outgoing transfers for this peer
    for (const [transferId, item] of this.items.entries()) {
      if (item.direction !== "send" || item.peerId !== peerId) continue;
      if (item.state === "pending-acceptance") {
        this.sendControl(peerId, {
          type: "transfer-offer",
          metadata: item.metadata,
        });
      } else if (
        item.state === "reconnecting" ||
        item.state === "preparing"
      ) {
        const session = this.sendSessions.get(transferId);
        if (session?.file) {
          this.sendControl(peerId, {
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

    this.emitItems();
    this.ensureSendLoopRunning();
  }

  onDataChannelsClosed(peerId: string): void {
    this.peerChannels.delete(peerId);
    this.wakeAllWaiters();

    for (const [transferId, item] of this.items.entries()) {
      if (item.peerId !== peerId) continue;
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

  onPeerLeft(peerId: string): void {
    this.onDataChannelsClosed(peerId);
    let changed = false;
    for (const [transferId, item] of this.items.entries()) {
      if (item.peerId !== peerId) continue;
      if (
        item.direction === "send" &&
        item.state === "pending-acceptance"
      ) {
        this.sendSessions.delete(transferId);
        this.items.delete(transferId);
        changed = true;
      }
    }
    if (changed) this.emitItems();
  }

  onPeerNameUpdated(peerId: string, peerName: string): void {
    const pair = this.peerChannels.get(peerId);
    if (pair) pair.peerName = peerName;
    let changed = false;
    for (const item of this.items.values()) {
      if (item.peerId === peerId) {
        item.peerName = peerName;
        changed = true;
      }
    }
    for (const s of this.sendSessions.values()) {
      if (s.peerId === peerId) s.peerName = peerName;
    }
    for (const r of this.receiveSessions.values()) {
      if (r.peerId === peerId) r.peerName = peerName;
    }
    if (changed) this.emitItems();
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

  private sendControl(peerId: string | undefined, msg: ControlMessage): boolean {
    if (!peerId) return false;
    const pair = this.peerChannels.get(peerId);
    if (!pair || pair.control.readyState !== "open") {
      return false;
    }
    pair.control.send(JSON.stringify(msg));
    return true;
  }

  async queueSendFiles(files: File[]): Promise<TransferItem[]> {
    const created: TransferItem[] = [];
    for (const file of files) {
      const sharedFileId = safeRandomUuid();
      const chunkSize = this.tuning.chunkSize;
      const totalChunks =
        file.size === 0 ? 0 : Math.ceil(file.size / chunkSize);
      const quickFingerprint = await computeQuickFileFingerprint(file);

      const sharedFile: SharedFileEntry = {
        sharedFileId,
        file,
        fileName: file.name,
        fileSize: file.size,
        mimeType: file.type || "application/octet-stream",
        lastModified: file.lastModified,
        chunkSize,
        totalChunks,
        quickFingerprint,
        perChunkSha256: this.tuning.perChunkSha256,
        createdAt: Date.now(),
        computedSha256: null,
        hashAbort: null,
        hashProgressBytes: 0,
      };
      this.sharedFiles.set(sharedFileId, sharedFile);

      for (const pair of this.peerChannels.values()) {
        const item = await this.createAndOfferDelivery(
          sharedFile,
          pair.peerId,
          pair.peerName
        );
        created.push(item);
      }
    }

    this.emitSharedFiles();
    this.emitItems();
    return created;
  }

  private async createAndOfferDelivery(
    sharedFile: SharedFileEntry,
    peerId: string,
    peerName: string
  ): Promise<TransferItem> {
    const transferId = safeRandomUuid();
    const metadata: TransferMetadata = {
      transferId,
      fileName: sharedFile.fileName,
      fileSize: sharedFile.fileSize,
      mimeType: sharedFile.mimeType,
      lastModified: sharedFile.lastModified,
      chunkSize: sharedFile.chunkSize,
      totalChunks: sharedFile.totalChunks,
      quickFingerprint: sharedFile.quickFingerprint,
      perChunkSha256: sharedFile.perChunkSha256,
      createdAt: Date.now(),
    };

    const tracker = new SendWindowTracker(
      sharedFile.totalChunks,
      sharedFile.chunkSize,
      sharedFile.fileSize
    );
    const session: SendSession = {
      transferId,
      sharedFileId: sharedFile.sharedFileId,
      peerId,
      peerName,
      transferIdBytes: uuidToBytes(transferId),
      file: sharedFile.file,
      tracker,
      sampler: new SpeedSampler(),
      hashAbort: null,
      computedSha256: sharedFile.computedSha256,
      hashProgressBytes: sharedFile.hashProgressBytes,
      completeSent: false,
      retransmittedChunks: 0,
    };
    this.sendSessions.set(transferId, session);

    const item: TransferItem = {
      transferId,
      roomId: this.roomId,
      sharedFileId: sharedFile.sharedFileId,
      peerId,
      peerName,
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
      expectedSha256: sharedFile.computedSha256,
      verifiedSha256: null,
      hashProgressBytes: sharedFile.hashProgressBytes,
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

    await saveTransferRecord({
      transferId,
      direction: "send",
      metadata,
      state: "pending-acceptance",
      peerName,
      roomId: this.roomId,
      joinToken: this.joinToken,
      storageMode: null,
      opfsFileName: null,
      fsHandle: null,
      chunkBitmap: tracker.ackedBitmap,
      chunksCompleted: 0,
      bytesTransferred: 0,
      expectedSha256: sharedFile.computedSha256,
      verifiedSha256: null,
      error: null,
      createdAt: metadata.createdAt,
      updatedAt: Date.now(),
    });

    this.sendControl(peerId, { type: "transfer-offer", metadata });
    this.emitItems();
    return item;
  }

  async removeSharedFile(sharedFileId: string): Promise<void> {
    const entry = this.sharedFiles.get(sharedFileId);
    if (entry) {
      entry.hashAbort?.abort();
      this.sharedFiles.delete(sharedFileId);
      this.emitSharedFiles();
    }

    const matchingIds: string[] = [];
    for (const [id, item] of this.items.entries()) {
      if (
        item.sharedFileId === sharedFileId &&
        item.state !== "completed" &&
        item.state !== "cancelled"
      ) {
        matchingIds.push(id);
      }
    }
    for (const id of matchingIds) {
      await this.cancelTransfer(id);
    }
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

    const targetPeerId =
      item.peerId && this.peerChannels.has(item.peerId)
        ? item.peerId
        : this.peerChannels.keys().next().value ?? "";
    const targetPeerName = targetPeerId
      ? this.peerChannels.get(targetPeerId)?.peerName ?? item.peerName ?? "Recipient"
      : item.peerName ?? "Recipient";

    item.peerId = targetPeerId || undefined;
    item.peerName = targetPeerName;

    const sharedFileId = item.sharedFileId || safeRandomUuid();
    item.sharedFileId = sharedFileId;

    this.sendSessions.set(transferId, {
      transferId,
      sharedFileId,
      peerId: targetPeerId,
      peerName: targetPeerName,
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

    if (targetPeerId) {
      this.sendControl(targetPeerId, {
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

  async acceptIncomingTransfer(transferId: string): Promise<void> {
    const item = this.items.get(transferId);
    if (!item || item.direction !== "receive") return;

    const meta = item.metadata;
    const caps =
      getCachedBrowserCapabilities() ?? (await detectBrowserCapabilities());
    const storagePlan = selectReceiverStorageMode(caps, meta.fileSize, {
      preferDirectSavePicker: this.tuning.preferDirectSavePicker,
    });

    if (storagePlan.mode === "unsupported") {
      item.state = "failed";
      item.error = storagePlan.error;
      this.sendControl(item.peerId, {
        type: "transfer-reject",
        transferId,
        reason: storagePlan.error || "Unsupported storage environment",
      });
      this.emitItems();
      return;
    }

    // Prompt File System Access picker immediately inside user-click gesture when starting a fresh direct-to-disk save
    let prePickedHandle: FileSystemFileHandle | null = null;
    if (storagePlan.mode === "file-system-access" && !item.canResume) {
      try {
        const picker = (
          window as unknown as {
            showSaveFilePicker: (opts?: {
              suggestedName?: string;
            }) => Promise<FileSystemFileHandle>;
          }
        ).showSaveFilePicker;
        prePickedHandle = await picker({
          suggestedName: sanitizeFileName(meta.fileName),
        });
      } catch (pickerErr) {
        if (
          pickerErr instanceof DOMException &&
          pickerErr.name === "AbortError"
        ) {
          item.state = "pending-acceptance";
          item.error =
            "Save dialog cancelled. Click Download to choose where to save.";
          this.emitItems();
          return;
        }
        const opfsFits =
          caps.opfsSupported &&
          (caps.estimatedAvailableBytes === null ||
            meta.fileSize <= caps.estimatedAvailableBytes);
        if (!opfsFits) {
          item.state = "pending-acceptance";
          item.error =
            "Please click Download to choose a folder for saving this file.";
          this.emitItems();
          return;
        }
        storagePlan.mode = "opfs-worker";
      }
    }

    item.state = "preparing";
    item.error = storagePlan.warning;
    item.storageMode = storagePlan.mode;
    this.emitItems();

    const senderPeerId = item.peerId || "";
    const senderPeerName = item.peerName || "Sender";

    const existingRec = await findMatchingIncompleteReceiveTransfer(meta);
    let session = this.receiveSessions.get(transferId);
    if (!session) {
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
        peerId: senderPeerId,
        peerName: senderPeerName,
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
      let writer: ReceiverDiskWriter;
      let isResuming = false;

      if (storagePlan.mode === "file-system-access") {
        if (prePickedHandle) {
          writer = new FileSystemAccessDiskWriter(prePickedHandle);
        } else if (existingRec?.fsHandle) {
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
            if (
              pickerErr instanceof DOMException &&
              pickerErr.name === "AbortError"
            ) {
              throw new Error(
                "Save dialog cancelled. Click Download to choose where to save."
              );
            }
            const opfsFits =
              caps.opfsSupported &&
              (caps.estimatedAvailableBytes === null ||
                meta.fileSize <= caps.estimatedAvailableBytes);
            if (!opfsFits) {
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
      this.sendControl(session.peerId, {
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

    this.sendControl(session.peerId, {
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
    this.sendControl(item.peerId, { type: "transfer-reject", transferId, reason });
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

    this.sendControl(item.peerId, { type: "transfer-pause", transferId });
    this.emitItems();
  }

  async resumeTransfer(transferId: string): Promise<void> {
    const item = this.items.get(transferId);
    if (!item) return;

    if (item.direction === "receive") {
      await this.acceptIncomingTransfer(transferId);
      const r = this.receiveSessions.get(transferId);
      if (r) {
        this.sendControl(r.peerId, {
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
    this.sendControl(s.peerId, {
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

    this.sendControl(item.peerId, {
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

  async exportCompletedFile(transferId: string): Promise<void> {
    const r = this.receiveSessions.get(transferId);
    const item = this.items.get(transferId);
    if (r?.writer && item) {
      await r.writer.exportIfNeeded(sanitizeFileName(item.metadata.fileName));
    }
  }

  async acceptAllIncomingTransfers(): Promise<void> {
    const pending = this.getItems().filter(
      (i) => i.direction === "receive" && i.state === "pending-acceptance"
    );
    for (const item of pending) {
      await this.acceptIncomingTransfer(item.transferId);
    }
  }

  pauseAllTransfers(): void {
    for (const item of this.getItems()) {
      if (item.state === "transferring" || item.state === "preparing") {
        this.pauseTransfer(item.transferId);
      }
    }
  }

  async resumeAllTransfers(): Promise<void> {
    for (const item of this.getItems()) {
      if (item.state === "paused" && !item.needsFileReselect) {
        await this.resumeTransfer(item.transferId);
      }
    }
  }

  async cancelAllTransfers(): Promise<void> {
    for (const item of this.getItems()) {
      if (item.state !== "completed" && item.state !== "cancelled") {
        await this.cancelTransfer(item.transferId);
      }
    }
  }

  async handleControlMessage(peerId: string, raw: string): Promise<void> {
    let msg: ControlMessage;
    try {
      msg = JSON.parse(raw) as ControlMessage;
    } catch {
      return;
    }

    const peerName =
      this.peerChannels.get(peerId)?.peerName || "Participant";

    switch (msg.type) {
      case "ping": {
        this.sendControl(peerId, {
          type: "pong",
          id: msg.id,
          sentAt: msg.sentAt,
        });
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
        void detectBrowserCapabilities().catch(() => {});
        const meta = msg.metadata;
        const existingItem = this.items.get(meta.transferId);
        if (
          existingItem &&
          (existingItem.state === "transferring" ||
            existingItem.state === "verifying" ||
            existingItem.state === "completed")
        ) {
          return;
        }

        const existing = await findMatchingIncompleteReceiveTransfer(meta);

        const item: TransferItem = {
          transferId: meta.transferId,
          roomId: this.roomId,
          peerId,
          peerName,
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
        const s = this.sendSessions.get(msg.transferId);
        s?.hashAbort?.abort();
        if (s) {
          void this.persistSendState(s, item, "cancelled");
        }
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
        const s = this.sendSessions.get(msg.transferId);
        s?.hashAbort?.abort();
        this.sendSessions.delete(msg.transferId);
        const rec = await getTransferRecord(msg.transferId);
        if (rec) {
          await saveTransferRecord({
            ...rec,
            state: "cancelled",
            error: item.error,
          }).catch(() => {});
        }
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
          const s = this.sendSessions.get(msg.transferId);
          if (s) {
            void this.persistSendState(s, item, "failed");
          }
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
        const s = this.sendSessions.get(msg.transferId);
        if (s) {
          void this.persistSendState(s, item, "failed");
        } else {
          const r = this.receiveSessions.get(msg.transferId);
          if (r) void this.persistReceiveState(r, "failed", msg.message);
        }
        this.emitItems();
        return;
      }

      case "resume-sync-request": {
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
            this.sendControl(peerId, {
              type: "resume-sync-response",
              transferId: msg.transferId,
              matched: false,
              haveBitmapBase64: null,
              haveChunksCount: 0,
              reason: "No matching partial transfer found on receiver.",
            });
            return;
          }

          const bitmap = new Uint8Array(Math.ceil(rec.metadata.totalChunks / 8));
          bitmap.set(
            rec.chunkBitmap.subarray(
              0,
              Math.min(bitmap.length, rec.chunkBitmap.length)
            )
          );

          r = {
            transferId: msg.transferId,
            peerId,
            peerName,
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
                if (!item) {
                  item = {
                    transferId: msg.transferId,
                    peerId,
                    peerName,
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
                    error: "Click Download to grant disk write permission.",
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
        } else {
          r.peerId = peerId;
          r.peerName = peerName;
        }

        if (r.writer) {
          const { committedBytes } = await r.writer.initResume();
          this.reconcileBitmapWithDiskSize(r, committedBytes);
        }

        if (!item) {
          item = {
            transferId: msg.transferId,
            peerId,
            peerName,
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
          item.peerId = peerId;
          item.peerName = peerName;
          item.state = "transferring";
          item.chunksCompleted = r.chunksCompleted;
          item.bytesTransferred = r.bytesTransferred;
        }
        r.sampler.reset(r.bytesTransferred);
        this.emitItems();

        this.sendControl(peerId, {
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
          item.state = "pending-acceptance";
          this.sendControl(s.peerId, {
            type: "transfer-offer",
            metadata: item.metadata,
          });
          this.emitItems();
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

  handleBinaryData(peerId: string, buffer: ArrayBuffer): void {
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
    if (r.peerId && r.peerId !== peerId) {
      r.peerId = peerId;
      item.peerId = peerId;
    }

    if (!frame.crcValid) {
      r.corruptedChunks++;
      item.corruptedChunks = r.corruptedChunks;
      this.totalCorruptedDetected++;
      this.callbacks.onDiagnosticsDelta({
        corruptedChunksDetected: this.totalCorruptedDetected,
      });
      this.sendControl(r.peerId, {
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
      this.sendControl(r.peerId, {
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
        this.sendControl(r.peerId, {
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
        this.sendControl(r.peerId, {
          type: "transfer-error",
          transferId: r.transferId,
          message,
        });
        void this.persistReceiveState(r, "failed", message);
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
    this.sendControl(r.peerId, {
      type: "chunk-ack",
      transferId: r.transferId,
      ackedChunks: batch,
      contiguousUpTo: r.contiguousUpTo,
      windowCredits: 64,
    });
  }

  private ensureSenderHashStarted(s: SendSession, item: TransferItem): void {
    const shared = this.sharedFiles.get(s.sharedFileId);
    if (shared?.computedSha256) {
      s.computedSha256 = shared.computedSha256;
      item.expectedSha256 = shared.computedSha256;
      return;
    }
    if (s.computedSha256 || s.hashAbort || !s.file) return;
    if (shared?.hashAbort) return; // hash already in flight on shared file

    const abort = new AbortController();
    if (shared) {
      shared.hashAbort = abort;
    } else {
      s.hashAbort = abort;
    }

    void hashFileWithWorker(
      s.file,
      (hashed) => {
        if (shared) {
          shared.hashProgressBytes = hashed;
        }
        s.hashProgressBytes = hashed;
        item.hashProgressBytes = hashed;
      },
      abort.signal
    )
      .then((digest) => {
        if (shared) {
          shared.computedSha256 = digest;
          this.emitSharedFiles();
          for (const sibling of this.sendSessions.values()) {
            if (sibling.sharedFileId === shared.sharedFileId) {
              sibling.computedSha256 = digest;
              const siblingItem = this.items.get(sibling.transferId);
              if (siblingItem) {
                siblingItem.expectedSha256 = digest;
                void this.maybeCompleteSender(sibling, siblingItem);
              }
            }
          }
          this.emitItems();
        } else {
          s.computedSha256 = digest;
          item.expectedSha256 = digest;
          this.emitItems();
          void this.maybeCompleteSender(s, item);
        }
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
    this.sendControl(s.peerId, {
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
        this.sendControl(r.peerId, {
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
      this.sendControl(r.peerId, {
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
      await this.persistReceiveState(r, "failed", msg);
      this.sendControl(r.peerId, {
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
    if (!this.hasAnySendWork()) return;
    this.sendLoopRunning = true;
    void this.runSendLoop().finally(() => {
      this.sendLoopRunning = false;
      if (this.hasAnySendWork()) {
        this.ensureSendLoopRunning();
      }
    });
  }

  private hasAnySendWork(): boolean {
    for (const [transferId, item] of this.items.entries()) {
      if (item.direction === "send" && item.state === "transferring") {
        const pair = item.peerId ? this.peerChannels.get(item.peerId) : null;
        if (!pair || pair.data.readyState !== "open") continue;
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
    while (!this.destroyed) {
      let dispatchedAny = false;
      let blockedByBuffer = false;
      let blockedByInFlightWindow = false;

      for (const [transferId, item] of this.items.entries()) {
        if (item.direction !== "send" || item.state !== "transferring") {
          continue;
        }
        const pair = item.peerId ? this.peerChannels.get(item.peerId) : null;
        if (!pair || pair.data.readyState !== "open") {
          continue;
        }
        if (pair.data.bufferedAmount >= this.tuning.highWaterMarkBytes) {
          blockedByBuffer = true;
          continue;
        }

        const s = this.sendSessions.get(transferId);
        if (!s?.file || !s.tracker.hasPendingToSend()) {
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
        const currentPair = item.peerId
          ? this.peerChannels.get(item.peerId)
          : null;
        if (
          this.destroyed ||
          !currentPair ||
          currentPair.data.readyState !== "open" ||
          item.state !== "transferring"
        ) {
          s.tracker.queueNack(picked.index);
          continue;
        }

        const chunkSha = item.metadata.perChunkSha256
          ? sha256Bytes(chunkBytes)
          : null;

        const frames = splitChunkIntoFrames({
          transferIdBytes: s.transferIdBytes,
          chunkIndex: picked.index,
          chunkData: chunkBytes,
          maxWireMessageSize: currentPair.maxWireMessageSize,
          isRetransmit: picked.isRetransmit,
          chunkSha256: chunkSha,
        });

        s.tracker.markSent(picked.index, chunkBytes.length);
        for (const frame of frames) {
          currentPair.data.send(
            frame as unknown as ArrayBufferView<ArrayBuffer>
          );
        }
        dispatchedAny = true;
      }

      if (!dispatchedAny) {
        if (blockedByBuffer) {
          await this.waitForBufferLow();
        } else if (blockedByInFlightWindow) {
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
      peerName: item.peerName ?? s.peerName,
      roomId: this.roomId,
      joinToken: this.joinToken,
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
    const item = this.items.get(r.transferId);
    await saveTransferRecord({
      transferId: r.transferId,
      direction: "receive",
      metadata: r.metadata,
      state,
      peerName: item?.peerName ?? r.peerName,
      roomId: this.roomId,
      joinToken: this.joinToken,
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
      let anyVerifying = false;

      for (const [id, item] of this.items.entries()) {
        if (item.state === "verifying") {
          anyVerifying = true;
          continue;
        }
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

      if (anyActive || anyVerifying) {
        this.emitItems();
      }
      if (anyActive) {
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
    for (const sf of this.sharedFiles.values()) {
      sf.hashAbort?.abort();
    }
    for (const s of this.sendSessions.values()) {
      s.hashAbort?.abort();
    }
    for (const r of this.receiveSessions.values()) {
      if (r.ackFlushTimer) clearTimeout(r.ackFlushTimer);
      void r.writer?.close();
    }
  }
}
