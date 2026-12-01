import { hashBlobIncremental } from "../crypto/sha256";
import type { ReceiverStorageMode } from "../types/droplink";
import { safeRandomUuid } from "../utils/format";

export interface ReceiverDiskWriter {
  readonly mode: ReceiverStorageMode;
  readonly fsHandle: FileSystemFileHandle | null;
  readonly opfsFileName: string | null;
  initNew(): Promise<void>;
  initResume(): Promise<{ committedBytes: number }>;
  writeChunk(offset: number, data: Uint8Array): Promise<void>;
  commitCheckpoint(): Promise<void>;
  finalizeAndVerifySha256(
    onProgress?: (bytesHashed: number, totalBytes: number) => void,
    signal?: AbortSignal
  ): Promise<string>;
  exportIfNeeded(suggestedFileName: string): Promise<void>;
  close(): Promise<void>;
  cleanupPartial(): Promise<void>;
}

export async function hashFileWithWorker(
  blob: Blob,
  onProgress?: (bytesHashed: number, totalBytes: number) => void,
  signal?: AbortSignal
): Promise<string> {
  if (typeof Worker !== "undefined") {
    try {
      return await new Promise<string>((resolve, reject) => {
        const worker = new Worker(
          new URL("../../workers/sha256.worker.ts", import.meta.url)
        );
        const id = safeRandomUuid();

        const onAbort = () => {
          worker.postMessage({ type: "cancel", id });
          worker.terminate();
          reject(new DOMException("Hashing aborted", "AbortError"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });

        worker.onmessage = (
          ev: MessageEvent<
            | { id: string; type: "progress"; bytesHashed: number; totalBytes: number }
            | { id: string; type: "done"; sha256: string }
            | { id: string; type: "error"; message: string }
            | { id: string; type: "cancelled" }
          >
        ) => {
          const msg = ev.data;
          if (msg.id !== id) return;
          if (msg.type === "progress") {
            onProgress?.(msg.bytesHashed, msg.totalBytes);
          } else if (msg.type === "done") {
            signal?.removeEventListener("abort", onAbort);
            worker.terminate();
            resolve(msg.sha256);
          } else if (msg.type === "error") {
            signal?.removeEventListener("abort", onAbort);
            worker.terminate();
            reject(new Error(msg.message));
          }
        };

        worker.onerror = () => {
          signal?.removeEventListener("abort", onAbort);
          worker.terminate();
          // Fallback to main-thread incremental hashing
          void hashBlobIncremental(blob, onProgress, signal).then(
            resolve,
            reject
          );
        };

        worker.postMessage({ id, blob });
      });
    } catch {
      // fallback below
    }
  }
  return hashBlobIncremental(blob, onProgress, signal);
}

/**
 * Tier 1: File System Access API writer (Chrome / Edge Desktop).
 * Streams directly to user's chosen local disk file without extra RAM or double disk space.
 */
export class FileSystemAccessDiskWriter implements ReceiverDiskWriter {
  readonly mode: ReceiverStorageMode = "file-system-access";
  readonly fsHandle: FileSystemFileHandle;
  readonly opfsFileName = null;
  private writable: FileSystemWritableFileStream | null = null;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(handle: FileSystemFileHandle) {
    this.fsHandle = handle;
  }

  async initNew(): Promise<void> {
    this.writable = await this.fsHandle.createWritable({
      keepExistingData: false,
    });
  }

  async initResume(): Promise<{ committedBytes: number }> {
    const handleWithPerm = this.fsHandle as FileSystemFileHandle & {
      queryPermission?: (desc: { mode: string }) => Promise<PermissionState>;
      requestPermission?: (desc: { mode: string }) => Promise<PermissionState>;
    };
    if (typeof handleWithPerm.queryPermission === "function") {
      const state = await handleWithPerm.queryPermission({ mode: "readwrite" });
      if (state !== "granted" && typeof handleWithPerm.requestPermission === "function") {
        const req = await handleWithPerm.requestPermission({ mode: "readwrite" });
        if (req !== "granted") {
          throw new Error("Disk write permission was denied for resume.");
        }
      }
    }

    const existingFile = await this.fsHandle.getFile();
    const committedBytes = existingFile.size;
    this.writable = await this.fsHandle.createWritable({
      keepExistingData: true,
    });
    return { committedBytes };
  }

  writeChunk(offset: number, data: Uint8Array): Promise<void> {
    const task = this.writeChain.then(async () => {
      if (!this.writable) {
        this.writable = await this.fsHandle.createWritable({
          keepExistingData: true,
        });
      }
      await this.writable.write({
        type: "write",
        position: offset,
        data: new Uint8Array(data),
      });
    });
    this.writeChain = task.catch(() => {});
    return task;
  }

  async commitCheckpoint(): Promise<void> {
    await this.writeChain;
    if (this.writable) {
      // Closing commits .crswap to the real target file on disk so resume survives browser restart!
      await this.writable.close();
      this.writable = null;
    }
  }

  async finalizeAndVerifySha256(
    onProgress?: (bytesHashed: number, totalBytes: number) => void,
    signal?: AbortSignal
  ): Promise<string> {
    await this.commitCheckpoint();
    const diskFile = await this.fsHandle.getFile();
    return hashFileWithWorker(diskFile, onProgress, signal);
  }

  async exportIfNeeded(): Promise<void> {
    // Already written directly to the user's chosen destination on disk!
  }

  async close(): Promise<void> {
    await this.commitCheckpoint();
  }

  async cleanupPartial(): Promise<void> {
    await this.writeChain;
    if (this.writable) {
      await this.writable.abort().catch(() => {});
      this.writable = null;
    }
  }
}

/**
 * Tier 2: Origin Private File System (OPFS) via Dedicated Worker + SyncAccessHandle.
 * Works in Firefox, Chrome, Edge without RAM bloat and survives crashes natively.
 */
export class OpfsWorkerDiskWriter implements ReceiverDiskWriter {
  readonly mode: ReceiverStorageMode = "opfs-worker";
  readonly fsHandle = null;
  readonly opfsFileName: string;
  private readonly expectedSize: number;
  private worker: Worker | null = null;
  private nextReqId = 1;
  private pending = new Map<
    number,
    { resolve: (val: { size?: number }) => void; reject: (err: Error) => void }
  >();
  private unflushedWrites = 0;

  constructor(opfsFileName: string, expectedSize: number) {
    this.opfsFileName = opfsFileName;
    this.expectedSize = expectedSize;
  }

  private ensureWorker(): Worker {
    if (!this.worker) {
      this.worker = new Worker(
        new URL("../../workers/opfs-writer.worker.ts", import.meta.url)
      );
      this.worker.onmessage = (
        ev: MessageEvent<{ reqId: number; ok: boolean; size?: number; error?: string }>
      ) => {
        const entry = this.pending.get(ev.data.reqId);
        if (!entry) return;
        this.pending.delete(ev.data.reqId);
        if (ev.data.ok) {
          entry.resolve({ size: ev.data.size });
        } else {
          entry.reject(new Error(ev.data.error || "OPFS worker error"));
        }
      };
      this.worker.onerror = (err) => {
        for (const p of this.pending.values()) {
          p.reject(new Error(err.message || "OPFS worker crashed"));
        }
        this.pending.clear();
      };
    }
    return this.worker;
  }

  private callWorker(
    payload: Record<string, unknown>,
    transfer?: Transferable[]
  ): Promise<{ size?: number }> {
    const worker = this.ensureWorker();
    const reqId = this.nextReqId++;
    return new Promise((resolve, reject) => {
      this.pending.set(reqId, { resolve, reject });
      if (transfer && transfer.length > 0) {
        worker.postMessage({ ...payload, reqId }, transfer);
      } else {
        worker.postMessage({ ...payload, reqId });
      }
    });
  }

  async initNew(): Promise<void> {
    if (typeof navigator !== "undefined" && navigator.storage?.persist) {
      void navigator.storage.persist().catch(() => false);
    }
    await this.callWorker({
      op: "init",
      fileName: this.opfsFileName,
      expectedSize: this.expectedSize,
    });
  }

  async initResume(): Promise<{ committedBytes: number }> {
    const res = await this.callWorker({
      op: "init",
      fileName: this.opfsFileName,
      expectedSize: this.expectedSize,
    });
    return { committedBytes: res.size ?? 0 };
  }

  async writeChunk(offset: number, data: Uint8Array): Promise<void> {
    const copy = new Uint8Array(data.length);
    copy.set(data);
    await this.callWorker(
      { op: "write", offset, buffer: copy.buffer },
      [copy.buffer]
    );
    this.unflushedWrites++;
    if (this.unflushedWrites >= 64) {
      this.unflushedWrites = 0;
      await this.callWorker({ op: "flush" });
    }
  }

  async commitCheckpoint(): Promise<void> {
    if (this.worker) {
      await this.callWorker({ op: "flush" }).catch(() => {});
    }
  }

  async finalizeAndVerifySha256(
    onProgress?: (bytesHashed: number, totalBytes: number) => void,
    signal?: AbortSignal
  ): Promise<string> {
    await this.callWorker({ op: "close" });
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle("droplink-partials", {
      create: false,
    });
    const handle = await dir.getFileHandle(this.opfsFileName);
    const file = await handle.getFile();
    return hashFileWithWorker(file, onProgress, signal);
  }

  async exportIfNeeded(suggestedFileName: string): Promise<void> {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle("droplink-partials", {
      create: false,
    });
    const handle = await dir.getFileHandle(this.opfsFileName);
    const file = await handle.getFile();

    const url = URL.createObjectURL(file);
    const a = document.createElement("a");
    a.href = url;
    a.download = suggestedFileName;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    const revokeDelayMs = Math.max(
      120_000,
      Math.min(3_600_000, Math.ceil(file.size / (4 * 1024 * 1024)) * 1000)
    );
    setTimeout(() => {
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }, revokeDelayMs);
  }

  async close(): Promise<void> {
    if (this.worker) {
      await this.callWorker({ op: "close" }).catch(() => {});
      this.worker.terminate();
      this.worker = null;
    }
  }

  async cleanupPartial(): Promise<void> {
    if (this.worker) {
      await this.callWorker({
        op: "remove",
        fileName: this.opfsFileName,
      }).catch(() => {});
      this.worker.terminate();
      this.worker = null;
    } else if (typeof navigator !== "undefined" && navigator.storage?.getDirectory) {
      try {
        const root = await navigator.storage.getDirectory();
        const dir = await root.getDirectoryHandle("droplink-partials");
        await dir.removeEntry(this.opfsFileName);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Tier 3: Strictly capped memory fallback (< 256 MB) only when FS Access & OPFS are both absent.
 */
export class BoundedMemoryDiskWriter implements ReceiverDiskWriter {
  readonly mode: ReceiverStorageMode = "memory-fallback";
  readonly fsHandle = null;
  readonly opfsFileName = null;
  private readonly buffer: Uint8Array;
  private highestWritten = 0;

  constructor(fileSize: number) {
    this.buffer = new Uint8Array(fileSize);
  }

  async initNew(): Promise<void> {
    this.highestWritten = 0;
  }

  async initResume(): Promise<{ committedBytes: number }> {
    return { committedBytes: this.highestWritten };
  }

  async writeChunk(offset: number, data: Uint8Array): Promise<void> {
    this.buffer.set(data, offset);
    this.highestWritten = Math.max(this.highestWritten, offset + data.length);
  }

  async commitCheckpoint(): Promise<void> {}

  async finalizeAndVerifySha256(
    onProgress?: (bytesHashed: number, totalBytes: number) => void,
    signal?: AbortSignal
  ): Promise<string> {
    const blob = new Blob([this.buffer as unknown as BlobPart]);
    return hashFileWithWorker(blob, onProgress, signal);
  }

  async exportIfNeeded(suggestedFileName: string): Promise<void> {
    const blob = new Blob([this.buffer as unknown as BlobPart]);
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = suggestedFileName;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }, 30_000);
  }

  async close(): Promise<void> {}

  async cleanupPartial(): Promise<void> {
    this.highestWritten = 0;
  }
}

export async function cleanupAllOpfsPartials(): Promise<void> {
  if (typeof navigator === "undefined" || !navigator.storage?.getDirectory) {
    return;
  }
  try {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry("droplink-partials", { recursive: true });
  } catch {
    // ignore if directory does not exist
  }
}
