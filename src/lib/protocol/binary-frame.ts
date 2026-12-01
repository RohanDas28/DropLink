import { crc32 } from "../crypto/sha256";

// Binary Chunk Frame Format (DLC1)
// -----------------------------------------------------------------------------
// Bytes  0..3 : Magic "DLC1" (0x44, 0x4C, 0x43, 0x31)
// Bytes  4..19: 16-byte raw UUID bytes for transferId
// Bytes 20..23: chunkIndex (uint32 BE)
// Bytes 24..27: subOffset (uint32 BE) - offset within this logical chunk
// Bytes 28..31: subLength (uint32 BE) - payload bytes in this frame
// Bytes 32..35: chunkTotalLength (uint32 BE) - total bytes of this logical chunk
// Bytes 36..39: frameCrc32 (uint32 BE) - IEEE 802.3 CRC32 over frame payload
// Byte  40    : flags (bit 0: HAS_CHUNK_SHA256, bit 1: IS_RETRANSMIT, bit 2: LAST_SUBFRAME)
// Bytes 41..43: reserved (0)
// Optional Bytes 44..75 (when flags & FLAG_HAS_CHUNK_SHA256): 32-byte SHA-256 of full chunk
// Payload     : subLength bytes

export const FRAME_MAGIC_0 = 0x44; // D
export const FRAME_MAGIC_1 = 0x4c; // L
export const FRAME_MAGIC_2 = 0x43; // C
export const FRAME_MAGIC_3 = 0x31; // 1

export const BASE_HEADER_BYTES = 44;
export const SHA256_BYTES = 32;

export const FLAG_HAS_CHUNK_SHA256 = 0x01;
export const FLAG_IS_RETRANSMIT = 0x02;
export const FLAG_LAST_SUBFRAME = 0x04;

export interface DecodedChunkFrame {
  transferId: string;
  chunkIndex: number;
  subOffset: number;
  subLength: number;
  chunkTotalLength: number;
  frameCrc32: number;
  computedCrc32: number;
  crcValid: boolean;
  flags: number;
  isRetransmit: boolean;
  isLastSubframe: boolean;
  chunkSha256: Uint8Array | null;
  payload: Uint8Array;
}

export function uuidToBytes(uuid: string): Uint8Array {
  const hex = uuid.replace(/-/g, "").toLowerCase();
  if (hex.length !== 32 || !/^[0-9a-f]{32}$/.test(hex)) {
    throw new Error(`Invalid UUID transferId: ${uuid}`);
  }
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

export function bytesToUuid(bytes: Uint8Array): string {
  if (bytes.length !== 16) {
    throw new Error("UUID bytes must be 16 bytes");
  }
  let hex = "";
  for (let i = 0; i < 16; i++) {
    hex += bytes[i]!.toString(16).padStart(2, "0");
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function encodeChunkFrame(params: {
  transferIdBytes: Uint8Array;
  chunkIndex: number;
  subOffset: number;
  chunkTotalLength: number;
  payload: Uint8Array;
  isRetransmit?: boolean;
  isLastSubframe?: boolean;
  chunkSha256?: Uint8Array | null;
}): Uint8Array {
  const hasSha = Boolean(params.chunkSha256 && params.chunkSha256.length === 32);
  const headerLen = BASE_HEADER_BYTES + (hasSha ? SHA256_BYTES : 0);
  const frame = new Uint8Array(headerLen + params.payload.length);
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);

  frame[0] = FRAME_MAGIC_0;
  frame[1] = FRAME_MAGIC_1;
  frame[2] = FRAME_MAGIC_2;
  frame[3] = FRAME_MAGIC_3;
  frame.set(params.transferIdBytes, 4);

  view.setUint32(20, params.chunkIndex, false);
  view.setUint32(24, params.subOffset, false);
  view.setUint32(28, params.payload.length, false);
  view.setUint32(32, params.chunkTotalLength, false);
  view.setUint32(36, crc32(params.payload), false);

  let flags = 0;
  if (hasSha) flags |= FLAG_HAS_CHUNK_SHA256;
  if (params.isRetransmit) flags |= FLAG_IS_RETRANSMIT;
  if (params.isLastSubframe ?? true) flags |= FLAG_LAST_SUBFRAME;

  frame[40] = flags;
  frame[41] = 0;
  frame[42] = 0;
  frame[43] = 0;

  if (hasSha && params.chunkSha256) {
    frame.set(params.chunkSha256, BASE_HEADER_BYTES);
  }

  frame.set(params.payload, headerLen);
  return frame;
}

export function decodeChunkFrame(buffer: ArrayBuffer | Uint8Array): DecodedChunkFrame {
  const bytes =
    buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.length < BASE_HEADER_BYTES) {
    throw new Error("Frame shorter than minimum header size");
  }

  if (
    bytes[0] !== FRAME_MAGIC_0 ||
    bytes[1] !== FRAME_MAGIC_1 ||
    bytes[2] !== FRAME_MAGIC_2 ||
    bytes[3] !== FRAME_MAGIC_3
  ) {
    throw new Error("Invalid DropLink binary frame magic");
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const transferId = bytesToUuid(bytes.subarray(4, 20));
  const chunkIndex = view.getUint32(20, false);
  const subOffset = view.getUint32(24, false);
  const subLength = view.getUint32(28, false);
  const chunkTotalLength = view.getUint32(32, false);
  const frameCrc32 = view.getUint32(36, false);
  const flags = bytes[40]!;

  const hasSha = (flags & FLAG_HAS_CHUNK_SHA256) !== 0;
  const headerLen = BASE_HEADER_BYTES + (hasSha ? SHA256_BYTES : 0);

  if (bytes.length !== headerLen + subLength) {
    throw new Error(
      `Frame length mismatch: expected ${headerLen + subLength}, got ${bytes.length}`
    );
  }

  const chunkSha256 = hasSha
    ? bytes.slice(BASE_HEADER_BYTES, BASE_HEADER_BYTES + SHA256_BYTES)
    : null;

  const payload = bytes.subarray(headerLen, headerLen + subLength);
  const computedCrc32 = crc32(payload);

  return {
    transferId,
    chunkIndex,
    subOffset,
    subLength,
    chunkTotalLength,
    frameCrc32,
    computedCrc32,
    crcValid: computedCrc32 === frameCrc32,
    flags,
    isRetransmit: (flags & FLAG_IS_RETRANSMIT) !== 0,
    isLastSubframe: (flags & FLAG_LAST_SUBFRAME) !== 0,
    chunkSha256,
    payload,
  };
}

export function splitChunkIntoFrames(params: {
  transferIdBytes: Uint8Array;
  chunkIndex: number;
  chunkData: Uint8Array;
  maxWireMessageSize: number;
  isRetransmit?: boolean;
  chunkSha256?: Uint8Array | null;
}): Uint8Array[] {
  const overhead = BASE_HEADER_BYTES + (params.chunkSha256 ? SHA256_BYTES : 0);
  const maxPayloadPerFrame = Math.max(16 * 1024, params.maxWireMessageSize - overhead - 64);

  if (params.chunkData.length <= maxPayloadPerFrame) {
    return [
      encodeChunkFrame({
        transferIdBytes: params.transferIdBytes,
        chunkIndex: params.chunkIndex,
        subOffset: 0,
        chunkTotalLength: params.chunkData.length,
        payload: params.chunkData,
        isRetransmit: params.isRetransmit,
        isLastSubframe: true,
        chunkSha256: params.chunkSha256,
      }),
    ];
  }

  const frames: Uint8Array[] = [];
  let offset = 0;
  while (offset < params.chunkData.length) {
    const end = Math.min(offset + maxPayloadPerFrame, params.chunkData.length);
    const isLast = end === params.chunkData.length;
    frames.push(
      encodeChunkFrame({
        transferIdBytes: params.transferIdBytes,
        chunkIndex: params.chunkIndex,
        subOffset: offset,
        chunkTotalLength: params.chunkData.length,
        payload: params.chunkData.subarray(offset, end),
        isRetransmit: params.isRetransmit,
        isLastSubframe: isLast,
        chunkSha256: isLast ? params.chunkSha256 : null,
      })
    );
    offset = end;
  }
  return frames;
}
