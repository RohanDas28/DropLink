export type DropLinkStatus =
  | "Waiting for recipient"
  | "Connecting"
  | "Establishing direct connection"
  | "Direct connection established"
  | "TURN relay active"
  | "Preparing transfer"
  | "Transferring"
  | "Paused"
  | "Reconnecting"
  | "Verifying file"
  | "Completed"
  | "Failed";

export type ConnectionPathType =
  | "Direct P2P"
  | "STUN-assisted P2P"
  | "TURN relay"
  | "Unknown";

export type SignallingStatus =
  | "disconnected"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "error";

export type TuningMode = "adaptive" | "max-throughput" | "low-memory";

export type TransferDirection = "send" | "receive";

export type TransferState =
  | "pending-acceptance"
  | "preparing"
  | "transferring"
  | "paused"
  | "reconnecting"
  | "verifying"
  | "completed"
  | "failed"
  | "cancelled";

export type ReceiverStorageMode =
  | "file-system-access"
  | "opfs-worker"
  | "memory-fallback"
  | "unsupported";

export interface TransferMetadata {
  transferId: string;
  fileName: string;
  fileSize: number;
  mimeType: string;
  lastModified: number;
  chunkSize: number;
  totalChunks: number;
  quickFingerprint: string;
  perChunkSha256: boolean;
  createdAt: number;
}

export interface TransferItem {
  transferId: string;
  roomId?: string;
  sharedFileId?: string;
  peerId?: string;
  peerName?: string;
  direction: TransferDirection;
  metadata: TransferMetadata;
  state: TransferState;
  bytesTransferred: number;
  chunksCompleted: number;
  currentSpeedBps: number;
  averageSpeedBps: number;
  peakSpeedBps: number;
  etaSeconds: number | null;
  corruptedChunks: number;
  retransmittedChunks: number;
  expectedSha256: string | null;
  verifiedSha256: string | null;
  hashProgressBytes: number;
  storageMode: ReceiverStorageMode | null;
  savedFileReady: boolean;
  canResume: boolean;
  needsFileReselect: boolean;
  needsPermissionGrant: boolean;
  error: string | null;
  startedAt: number | null;
  completedAt: number | null;
  updatedAt: number;
}

export interface CandidatePairInfo {
  localType: string;
  remoteType: string;
  localProtocol: string;
  remoteProtocol: string;
  localAddress: string;
  remoteAddress: string;
  localPort: number | null;
  remotePort: number | null;
  relayProtocol: string | null;
  state: string;
  nominated: boolean;
}

export interface ConnectivityDiagnostics {
  iceConnectionState: RTCIceConnectionState | "new";
  iceGatheringState: RTCIceGatheringState | "new";
  peerConnectionState: RTCPeerConnectionState | "new";
  signallingStatus: SignallingStatus;
  controlChannelState: RTCDataChannelState | "closed";
  dataChannelState: RTCDataChannelState | "closed";
  dataChannelBufferedAmount: number;
  sctpMaxMessageSize: number | null;
  connectionType: ConnectionPathType;
  selectedCandidatePair: CandidatePairInfo | null;
  natTypeHint: "symmetric-suspected" | "cone-or-direct" | "unknown";
  rttMs: number | null;
  dcPingRttMs: number | null;
  currentSpeedBps: number;
  averageSpeedBps: number;
  peakSpeedBps: number;
  etaSeconds: number | null;
  reconnectAttempts: number;
  iceRestartCount: number;
  turnActive: boolean;
  turnAvailable: boolean;
  turnBytesTransferred: number;
  corruptedChunksDetected: number;
  retransmittedChunks: number;
  lastError: string | null;
  pathExplanation: string;
}

export interface TransferTuningConfig {
  chunkSize: number;
  mode: TuningMode;
  perChunkSha256: boolean;
  allowTurnFallback: boolean;
  preferDirectSavePicker: boolean;
  highWaterMarkBytes: number;
  lowWaterThresholdBytes: number;
  maxInFlightBytes: number;
}

export const DEFAULT_CHUNK_SIZE = 256 * 1024; // 256 KB
export const CHUNK_SIZE_OPTIONS = [
  64 * 1024,
  128 * 1024,
  256 * 1024,
  512 * 1024,
  1024 * 1024,
] as const;

export const DEFAULT_TUNING_CONFIG: TransferTuningConfig = {
  chunkSize: DEFAULT_CHUNK_SIZE,
  mode: "adaptive",
  perChunkSha256: false,
  allowTurnFallback: true,
  preferDirectSavePicker: false,
  highWaterMarkBytes: 4 * 1024 * 1024,
  lowWaterThresholdBytes: 512 * 1024,
  maxInFlightBytes: 16 * 1024 * 1024,
};
