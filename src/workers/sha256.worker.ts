import { IncrementalSha256 } from "../lib/crypto/sha256";

interface HashRequest {
  type?: "hash";
  id: string;
  blob: Blob;
  sliceBytes?: number;
}

const cancelledIds = new Set<string>();

self.onmessage = async (event: MessageEvent<HashRequest | { type: "cancel"; id: string }>) => {
  const data = event.data;
  if (data.type === "cancel") {
    cancelledIds.add(data.id);
    return;
  }

  const { id, blob, sliceBytes = 4 * 1024 * 1024 } = data;
  const hasher = new IncrementalSha256();
  const total = blob.size;
  let offset = 0;

  try {
    while (offset < total) {
      if (cancelledIds.has(id)) {
        cancelledIds.delete(id);
        self.postMessage({ id, type: "cancelled" });
        return;
      }
      const end = Math.min(offset + sliceBytes, total);
      const buf = new Uint8Array(await blob.slice(offset, end).arrayBuffer());
      hasher.update(buf);
      offset = end;
      self.postMessage({
        id,
        type: "progress",
        bytesHashed: offset,
        totalBytes: total,
      });
    }

    const sha256 = hasher.digestHex();
    self.postMessage({ id, type: "done", sha256 });
  } catch (err) {
    self.postMessage({
      id,
      type: "error",
      message: err instanceof Error ? err.message : String(err),
    });
  }
};
