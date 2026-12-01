import type { ReceiverStorageMode, TransferMetadata } from "../types/droplink";

export type ControlMessage =
  | {
      type: "hello";
      peerName: string;
      capabilities: {
        fileSystemAccess: boolean;
        opfs: boolean;
        maxMessageSize: number | null;
      };
    }
  | {
      type: "ping";
      id: string;
      sentAt: number;
    }
  | {
      type: "pong";
      id: string;
      sentAt: number;
    }
  | {
      type: "transfer-offer";
      metadata: TransferMetadata;
    }
  | {
      type: "transfer-accept";
      transferId: string;
      haveBitmapBase64: string | null;
      haveChunksCount: number;
      storageMode: ReceiverStorageMode;
    }
  | {
      type: "transfer-reject";
      transferId: string;
      reason: string;
    }
  | {
      type: "transfer-pause";
      transferId: string;
    }
  | {
      type: "transfer-resume";
      transferId: string;
      haveBitmapBase64?: string | null;
      haveChunksCount?: number;
    }
  | {
      type: "transfer-cancel";
      transferId: string;
      reason?: string;
    }
  | {
      type: "chunk-ack";
      transferId: string;
      ackedChunks: number[];
      contiguousUpTo: number;
      windowCredits: number;
    }
  | {
      type: "chunk-nack";
      transferId: string;
      chunkIndex: number;
      reason: string;
    }
  | {
      type: "transfer-complete";
      transferId: string;
      sha256: string;
    }
  | {
      type: "transfer-verified";
      transferId: string;
      ok: boolean;
      sha256?: string;
      error?: string;
    }
  | {
      type: "transfer-error";
      transferId: string;
      message: string;
    }
  | {
      type: "resume-sync-request";
      transferId: string;
      fileName: string;
      fileSize: number;
      lastModified: number;
      quickFingerprint: string;
      chunkSize: number;
      totalChunks: number;
    }
  | {
      type: "resume-sync-response";
      transferId: string;
      matched: boolean;
      haveBitmapBase64: string | null;
      haveChunksCount: number;
      reason?: string;
    };

export function encodeBitmapBase64(bitmap: Uint8Array): string {
  const parts: string[] = [];
  const step = 0x4000;
  for (let i = 0; i < bitmap.length; i += step) {
    const end = Math.min(i + step, bitmap.length);
    let chunkStr = "";
    for (let j = i; j < end; j++) {
      chunkStr += String.fromCharCode(bitmap[j]!);
    }
    parts.push(chunkStr);
  }
  return btoa(parts.join(""));
}

export function decodeBitmapBase64(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function setChunkBit(bitmap: Uint8Array, index: number): void {
  const byteIndex = index >>> 3;
  const bitMask = 1 << (index & 7);
  if (byteIndex < bitmap.length) {
    bitmap[byteIndex]! |= bitMask;
  }
}

export function clearChunkBit(bitmap: Uint8Array, index: number): void {
  const byteIndex = index >>> 3;
  const bitMask = ~(1 << (index & 7));
  if (byteIndex < bitmap.length) {
    bitmap[byteIndex]! &= bitMask;
  }
}

export function hasChunkBit(bitmap: Uint8Array, index: number): boolean {
  const byteIndex = index >>> 3;
  const bitMask = 1 << (index & 7);
  if (byteIndex >= bitmap.length) return false;
  return (bitmap[byteIndex]! & bitMask) !== 0;
}

export function countSetBits(bitmap: Uint8Array, totalChunks: number): number {
  let count = 0;
  for (let i = 0; i < totalChunks; i++) {
    if (hasChunkBit(bitmap, i)) count++;
  }
  return count;
}

export function validateTransferMetadata(meta: TransferMetadata): string | null {
  if (!meta || typeof meta !== "object") return "Missing transfer metadata";
  if (!/^[0-9a-f-]{36}$/i.test(meta.transferId)) {
    return "Invalid transferId";
  }
  if (!meta.fileName || typeof meta.fileName !== "string") {
    return "Missing fileName";
  }
  if (!Number.isFinite(meta.fileSize) || meta.fileSize < 0) {
    return "Invalid fileSize";
  }
  if (
    !Number.isInteger(meta.chunkSize) ||
    meta.chunkSize < 16 * 1024 ||
    meta.chunkSize > 4 * 1024 * 1024
  ) {
    return "Invalid chunkSize";
  }
  const expectedChunks =
    meta.fileSize === 0 ? 0 : Math.ceil(meta.fileSize / meta.chunkSize);
  if (meta.totalChunks !== expectedChunks) {
    return `Invalid totalChunks: expected ${expectedChunks}, got ${meta.totalChunks}`;
  }
  if (!meta.quickFingerprint || typeof meta.quickFingerprint !== "string") {
    return "Missing quickFingerprint";
  }
  return null;
}
