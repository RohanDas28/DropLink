// Holds File objects across client-side Next.js route navigation (from / or /send into /room/[roomId])
// so the sender never has to pick files twice and never copies files into storage.

interface PendingSessionPayload {
  files: File[];
  peerName: string;
  password?: string;
}

const pendingByRoom = new Map<string, PendingSessionPayload>();

export function setPendingRoomFiles(
  roomId: string,
  payload: PendingSessionPayload
): void {
  pendingByRoom.set(roomId, payload);
}

export function consumePendingRoomFiles(
  roomId: string
): PendingSessionPayload | null {
  const entry = pendingByRoom.get(roomId) ?? null;
  if (entry) {
    pendingByRoom.delete(roomId);
  }
  return entry;
}
