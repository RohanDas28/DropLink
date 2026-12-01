import type {
  ReceiverStorageMode,
  TransferDirection,
  TransferMetadata,
  TransferState,
} from "../types/droplink";

export interface PersistedTransferRecord {
  transferId: string;
  direction: TransferDirection;
  metadata: TransferMetadata;
  state: TransferState;
  peerName?: string;
  roomId?: string;
  joinToken?: string;
  storageMode: ReceiverStorageMode | null;
  opfsFileName: string | null;
  fsHandle: FileSystemFileHandle | null;
  chunkBitmap: Uint8Array;
  chunksCompleted: number;
  bytesTransferred: number;
  expectedSha256: string | null;
  verifiedSha256: string | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

const DB_NAME = "droplink_transfers_v1";
const DB_VERSION = 1;
const STORE_NAME = "transfers";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB is not supported in this browser."));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, {
          keyPath: "transferId",
        });
        store.createIndex("updatedAt", "updatedAt", { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () =>
      reject(req.error ?? new Error("Failed to open IndexedDB"));
  });
}

export async function saveTransferRecord(
  record: PersistedTransferRecord
): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);
    store.put({
      ...record,
      updatedAt: Date.now(),
    });
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error ?? new Error("Failed to save transfer record"));
    };
  });
}

export async function getTransferRecord(
  transferId: string
): Promise<PersistedTransferRecord | null> {
  if (typeof indexedDB === "undefined") return null;
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const store = tx.objectStore(STORE_NAME);
    const req = store.get(transferId);
    req.onsuccess = () => {
      db.close();
      resolve((req.result as PersistedTransferRecord | undefined) ?? null);
    };
    req.onerror = () => {
      db.close();
      reject(req.error ?? new Error("Failed to read transfer record"));
    };
  });
}

export async function listTransferRecords(): Promise<PersistedTransferRecord[]> {
  if (typeof indexedDB === "undefined") return [];
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const store = tx.objectStore(STORE_NAME);
    const req = store.getAll();
    req.onsuccess = () => {
      db.close();
      const rows = (req.result as PersistedTransferRecord[]) ?? [];
      rows.sort((a, b) => b.updatedAt - a.updatedAt);
      resolve(rows);
    };
    req.onerror = () => {
      db.close();
      reject(req.error ?? new Error("Failed to list transfer records"));
    };
  });
}

export async function findMatchingIncompleteReceiveTransfer(
  meta: TransferMetadata
): Promise<PersistedTransferRecord | null> {
  const all = await listTransferRecords();
  // Exact transferId match first
  const exact = all.find(
    (r) =>
      r.transferId === meta.transferId &&
      r.direction === "receive" &&
      r.state !== "completed" &&
      r.state !== "cancelled"
  );
  if (exact) return exact;

  // Cross-session match (e.g., both users restarted browsers after room expired)
  return (
    all.find(
      (r) =>
        r.direction === "receive" &&
        r.state !== "completed" &&
        r.state !== "cancelled" &&
        r.metadata.fileName === meta.fileName &&
        r.metadata.fileSize === meta.fileSize &&
        r.metadata.lastModified === meta.lastModified &&
        r.metadata.quickFingerprint === meta.quickFingerprint &&
        r.metadata.chunkSize === meta.chunkSize
    ) ?? null
  );
}

export async function deleteTransferRecord(transferId: string): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).delete(transferId);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error ?? new Error("Failed to delete transfer record"));
    };
  });
}

export async function clearAllTransferRecords(): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).clear();
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error ?? new Error("Failed to clear transfer records"));
    };
  });
}
