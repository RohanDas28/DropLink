/// <reference lib="webworker" />

interface SyncAccessHandleLike {
  getSize(): number;
  write(buffer: ArrayBufferView, options?: { at?: number }): number;
  flush(): void;
  close(): void;
  truncate(newSize: number): void;
}

type OpfsWorkerRequest =
  | { reqId: number; op: "init"; fileName: string; expectedSize: number }
  | { reqId: number; op: "write"; offset: number; buffer: ArrayBuffer }
  | { reqId: number; op: "flush" }
  | { reqId: number; op: "getSize" }
  | { reqId: number; op: "close" }
  | { reqId: number; op: "remove"; fileName: string };

let fileHandle: FileSystemFileHandle | null = null;
let syncHandle: SyncAccessHandleLike | null = null;
let writableFallback: FileSystemWritableFileStream | null = null;

async function ensureDirectory(): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle("droplink-partials", { create: true });
}

self.onmessage = async (event: MessageEvent<OpfsWorkerRequest>) => {
  const msg = event.data;
  try {
    switch (msg.op) {
      case "init": {
        const dir = await ensureDirectory();
        fileHandle = await dir.getFileHandle(msg.fileName, { create: true });
        const fh = fileHandle as FileSystemFileHandle & {
          createSyncAccessHandle?: () => Promise<SyncAccessHandleLike>;
        };
        if (typeof fh.createSyncAccessHandle === "function") {
          syncHandle = await fh.createSyncAccessHandle();
          const currentSize = syncHandle.getSize();
          self.postMessage({ reqId: msg.reqId, ok: true, size: currentSize });
        } else {
          const file = await fileHandle.getFile();
          const currentSize = file.size;
          writableFallback = await fileHandle.createWritable({
            keepExistingData: true,
          });
          self.postMessage({ reqId: msg.reqId, ok: true, size: currentSize });
        }
        return;
      }

      case "write": {
        const view = new Uint8Array(msg.buffer);
        if (syncHandle) {
          syncHandle.write(view, { at: msg.offset });
        } else if (writableFallback) {
          await writableFallback.write({
            type: "write",
            position: msg.offset,
            data: view,
          });
        } else {
          throw new Error("OPFS writer is not initialized");
        }
        self.postMessage({ reqId: msg.reqId, ok: true });
        return;
      }

      case "flush": {
        if (syncHandle) {
          syncHandle.flush();
        }
        self.postMessage({ reqId: msg.reqId, ok: true });
        return;
      }

      case "getSize": {
        let size = 0;
        if (syncHandle) {
          size = syncHandle.getSize();
        } else if (fileHandle) {
          const f = await fileHandle.getFile();
          size = f.size;
        }
        self.postMessage({ reqId: msg.reqId, ok: true, size });
        return;
      }

      case "close": {
        if (syncHandle) {
          syncHandle.flush();
          syncHandle.close();
          syncHandle = null;
        }
        if (writableFallback) {
          await writableFallback.close();
          writableFallback = null;
        }
        self.postMessage({ reqId: msg.reqId, ok: true });
        return;
      }

      case "remove": {
        if (syncHandle) {
          syncHandle.close();
          syncHandle = null;
        }
        if (writableFallback) {
          await writableFallback.close();
          writableFallback = null;
        }
        const dir = await ensureDirectory();
        await dir.removeEntry(msg.fileName).catch(() => {});
        fileHandle = null;
        self.postMessage({ reqId: msg.reqId, ok: true });
        return;
      }
    }
  } catch (err) {
    self.postMessage({
      reqId: msg.reqId,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
