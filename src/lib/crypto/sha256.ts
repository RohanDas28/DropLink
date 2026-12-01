// Pure TypeScript streaming SHA-256 + IEEE 802.3 CRC32 + quick file fingerprint.
// Runs in browser main thread, Web Workers, and Node.js with constant memory usage
// so 20 GB - 100 GB+ files can be hashed incrementally without loading into RAM.

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = CRC32_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export class IncrementalSha256 {
  private readonly state = new Uint32Array(8);
  private readonly block = new Uint8Array(64);
  private readonly w = new Uint32Array(64);
  private blockLen = 0;
  private totalBytes = 0;
  private finalized = false;

  constructor() {
    this.reset();
  }

  reset(): void {
    this.state[0] = 0x6a09e667;
    this.state[1] = 0xbb67ae85;
    this.state[2] = 0x3c6ef372;
    this.state[3] = 0xa54ff53a;
    this.state[4] = 0x510e527f;
    this.state[5] = 0x9b05688c;
    this.state[6] = 0x1f83d9ab;
    this.state[7] = 0x5be0cd19;
    this.blockLen = 0;
    this.totalBytes = 0;
    this.finalized = false;
  }

  update(input: Uint8Array): this {
    if (this.finalized) {
      throw new Error("IncrementalSha256 already finalized; call reset() first.");
    }
    const len = input.length;
    if (len === 0) return this;

    this.totalBytes += len;
    let offset = 0;

    if (this.blockLen > 0) {
      const needed = 64 - this.blockLen;
      if (len < needed) {
        this.block.set(input, this.blockLen);
        this.blockLen += len;
        return this;
      }
      this.block.set(input.subarray(0, needed), this.blockLen);
      this.compress(this.block, 0);
      this.blockLen = 0;
      offset = needed;
    }

    while (offset + 64 <= len) {
      this.compress(input, offset);
      offset += 64;
    }

    if (offset < len) {
      const rem = len - offset;
      this.block.set(input.subarray(offset), 0);
      this.blockLen = rem;
    }

    return this;
  }

  digestBytes(): Uint8Array {
    if (this.finalized) {
      throw new Error("IncrementalSha256 already finalized.");
    }
    this.finalized = true;

    const totalBits = this.totalBytes * 8;
    const highBits = Math.floor(totalBits / 0x100000000) >>> 0;
    const lowBits = totalBits >>> 0;

    // Append 0x80
    this.block[this.blockLen++] = 0x80;

    if (this.blockLen > 56) {
      this.block.fill(0, this.blockLen, 64);
      this.compress(this.block, 0);
      this.blockLen = 0;
    }

    this.block.fill(0, this.blockLen, 56);
    const view = new DataView(
      this.block.buffer,
      this.block.byteOffset,
      this.block.byteLength
    );
    view.setUint32(56, highBits, false);
    view.setUint32(60, lowBits, false);
    this.compress(this.block, 0);

    const out = new Uint8Array(32);
    const outView = new DataView(out.buffer);
    for (let i = 0; i < 8; i++) {
      outView.setUint32(i * 4, this.state[i]!, false);
    }
    return out;
  }

  digestHex(): string {
    const bytes = this.digestBytes();
    let hex = "";
    for (let i = 0; i < bytes.length; i++) {
      hex += bytes[i]!.toString(16).padStart(2, "0");
    }
    return hex;
  }

  private compress(buf: Uint8Array, offset: number): void {
    const w = this.w;
    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4;
      w[i] =
        ((buf[j]! << 24) |
          (buf[j + 1]! << 16) |
          (buf[j + 2]! << 8) |
          buf[j + 3]!) >>>
        0;
    }

    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 =
        ((w15 >>> 7) | (w15 << 25)) ^
        ((w15 >>> 18) | (w15 << 14)) ^
        (w15 >>> 3);
      const s1 =
        ((w2 >>> 17) | (w2 << 15)) ^
        ((w2 >>> 19) | (w2 << 13)) ^
        (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = this.state[0]!;
    let b = this.state[1]!;
    let c = this.state[2]!;
    let d = this.state[3]!;
    let e = this.state[4]!;
    let f = this.state[5]!;
    let g = this.state[6]!;
    let h = this.state[7]!;

    for (let i = 0; i < 64; i++) {
      const S1 =
        ((e >>> 6) | (e << 26)) ^
        ((e >>> 11) | (e << 21)) ^
        ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 =
        ((a >>> 2) | (a << 30)) ^
        ((a >>> 13) | (a << 19)) ^
        ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    this.state[0] = (this.state[0]! + a) >>> 0;
    this.state[1] = (this.state[1]! + b) >>> 0;
    this.state[2] = (this.state[2]! + c) >>> 0;
    this.state[3] = (this.state[3]! + d) >>> 0;
    this.state[4] = (this.state[4]! + e) >>> 0;
    this.state[5] = (this.state[5]! + f) >>> 0;
    this.state[6] = (this.state[6]! + g) >>> 0;
    this.state[7] = (this.state[7]! + h) >>> 0;
  }
}

export function sha256Bytes(data: Uint8Array): Uint8Array {
  return new IncrementalSha256().update(data).digestBytes();
}

export function sha256Hex(data: Uint8Array): string {
  return new IncrementalSha256().update(data).digestHex();
}

export async function computeQuickFileFingerprint(
  file: Blob & { name?: string; lastModified?: number }
): Promise<string> {
  const sampleSize = 512 * 1024; // 512 KB slices
  const hasher = new IncrementalSha256();
  const encoder = new TextEncoder();

  const headerMeta = `${file.name ?? ""}|${file.size}|${file.lastModified ?? 0}`;
  hasher.update(encoder.encode(headerMeta));

  if (file.size <= sampleSize * 3) {
    const full = new Uint8Array(await file.arrayBuffer());
    hasher.update(full);
    return hasher.digestHex();
  }

  const head = new Uint8Array(
    await file.slice(0, sampleSize).arrayBuffer()
  );
  const midStart = Math.floor(file.size / 2 - sampleSize / 2);
  const mid = new Uint8Array(
    await file.slice(midStart, midStart + sampleSize).arrayBuffer()
  );
  const tail = new Uint8Array(
    await file.slice(file.size - sampleSize, file.size).arrayBuffer()
  );

  hasher.update(head);
  hasher.update(mid);
  hasher.update(tail);
  return hasher.digestHex();
}

export async function hashBlobIncremental(
  blob: Blob,
  onProgress?: (bytesHashed: number, totalBytes: number) => void,
  signal?: AbortSignal,
  sliceBytes = 4 * 1024 * 1024
): Promise<string> {
  const hasher = new IncrementalSha256();
  const total = blob.size;
  let offset = 0;

  while (offset < total) {
    if (signal?.aborted) {
      throw new DOMException("Hashing aborted", "AbortError");
    }
    const end = Math.min(offset + sliceBytes, total);
    const buf = new Uint8Array(await blob.slice(offset, end).arrayBuffer());
    hasher.update(buf);
    offset = end;
    onProgress?.(offset, total);
    // Yield cooperatively if running on main thread
    await new Promise<void>((r) => setTimeout(r, 0));
  }

  return hasher.digestHex();
}
