import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  SAFE_MEMORY_FALLBACK_MAX_BYTES,
  selectReceiverStorageMode,
  type BrowserCapabilities,
} from "@/lib/storage/capabilities";
import {
  BoundedMemoryDiskWriter,
  FileSystemAccessDiskWriter,
} from "@/lib/storage/receiver-writer";

function makeFakeFsHandle() {
  let committed: Uint8Array<ArrayBuffer> = new Uint8Array(0);
  let pending: Uint8Array<ArrayBuffer> | null = null;
  let permissionState: PermissionState = "prompt";

  const handle = {
    kind: "file" as const,
    name: "movie.mkv",
    async queryPermission() {
      return permissionState;
    },
    async requestPermission() {
      permissionState = "granted";
      return permissionState;
    },
    async getFile() {
      return new File([committed], "movie.mkv");
    },
    async createWritable(opts?: { keepExistingData?: boolean }) {
      pending = opts?.keepExistingData
        ? new Uint8Array(committed)
        : new Uint8Array(0);

      return {
        async write(chunk: { type: string; position: number; data: Uint8Array }) {
          const buf = pending!;
          const needed = chunk.position + chunk.data.length;
          if (needed > buf.length) {
            const grown = new Uint8Array(needed);
            grown.set(buf);
            pending = grown;
          }
          pending!.set(chunk.data, chunk.position);
        },
        async close() {
          if (pending) {
            committed = pending;
            pending = null;
          }
        },
        async abort() {
          pending = null;
        },
      };
    },
  };

  return {
    handle: handle as unknown as FileSystemFileHandle,
    getCommitted: () => committed,
  };
}

describe("Receiver Storage Modes & Disk Writers", () => {
  it("selects appropriate storage mode and blocks unsafe RAM OOM for >256MB without disk APIs", () => {
    const chromeCaps: BrowserCapabilities = {
      webRtcSupported: true,
      dataChannelSupported: true,
      fileSystemAccessSupported: true,
      opfsSupported: true,
      indexedDbSupported: true,
      estimatedQuotaBytes: 100e9,
      estimatedUsageBytes: 0,
      estimatedAvailableBytes: 100e9,
      browserName: "Google Chrome",
    };
    expect(selectReceiverStorageMode(chromeCaps, 50 * 1024 ** 3).mode).toBe(
      "opfs-worker"
    );
    expect(
      selectReceiverStorageMode(chromeCaps, 50 * 1024 ** 3, {
        preferDirectSavePicker: true,
      }).mode
    ).toBe("file-system-access");
    expect(selectReceiverStorageMode(chromeCaps, 150 * 1024 ** 3).mode).toBe(
      "file-system-access"
    );

    const firefoxCaps: BrowserCapabilities = {
      ...chromeCaps,
      fileSystemAccessSupported: false,
      browserName: "Mozilla Firefox",
    };
    expect(selectReceiverStorageMode(firefoxCaps, 20 * 1024 ** 3).mode).toBe(
      "opfs-worker"
    );

    const restrictedCaps: BrowserCapabilities = {
      ...chromeCaps,
      fileSystemAccessSupported: false,
      opfsSupported: false,
    };
    expect(selectReceiverStorageMode(restrictedCaps, 1024 * 1024).mode).toBe(
      "memory-fallback"
    );
    const largeDenied = selectReceiverStorageMode(
      restrictedCaps,
      SAFE_MEMORY_FALLBACK_MAX_BYTES + 1
    );
    expect(largeDenied.mode).toBe("unsupported");
    expect(largeDenied.error).toMatch(/256 MB/);
  });

  it("supports FileSystemAccessDiskWriter checkpointing, keepExistingData resume, and SHA-256 verification", async () => {
    const fake = makeFakeFsHandle();
    const writer = new FileSystemAccessDiskWriter(fake.handle);

    const part1 = new Uint8Array(4096).fill(0x11);
    const part2 = new Uint8Array(2048).fill(0x22);
    const full = new Uint8Array(6144);
    full.set(part1, 0);
    full.set(part2, 4096);
    const expectedSha = createHash("sha256").update(full).digest("hex");

    await writer.initNew();
    await writer.writeChunk(0, part1);
    await writer.commitCheckpoint();
    expect(fake.getCommitted().length).toBe(4096);

    // Simulate browser restart & resume on same FileSystemFileHandle
    const resumedWriter = new FileSystemAccessDiskWriter(fake.handle);
    const { committedBytes } = await resumedWriter.initResume();
    expect(committedBytes).toBe(4096);

    await resumedWriter.writeChunk(4096, part2);
    const actualSha = await resumedWriter.finalizeAndVerifySha256();
    expect(actualSha).toBe(expectedSha);
  });

  it("verifies BoundedMemoryDiskWriter checksum", async () => {
    const payload = new TextEncoder().encode("DropLink-P2P-Test-Payload");
    const expectedSha = createHash("sha256").update(payload).digest("hex");
    const writer = new BoundedMemoryDiskWriter(payload.length);
    await writer.initNew();
    await writer.writeChunk(0, payload);
    expect(await writer.finalizeAndVerifySha256()).toBe(expectedSha);
  });
});
