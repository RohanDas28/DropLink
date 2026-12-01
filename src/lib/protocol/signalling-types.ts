export type PeerRole = "host" | "guest";

export type SignalKind =
  | "offer"
  | "answer"
  | "ice-candidate"
  | "ice-restart"
  | "bye";

export interface SerializedSdp {
  type: RTCSdpType;
  sdp: string;
}

export interface SerializedIceCandidate {
  candidate: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
  usernameFragment?: string | null;
}

export interface PeerDescriptor {
  peerId: string;
  role: PeerRole;
  name: string;
  connected: boolean;
}

export type ServerSignallingMessage =
  | {
      type: "room-created";
      roomId: string;
      joinToken: string;
      peerId: string;
      role: PeerRole;
      reconnectToken: string;
      expiresAt: number;
      requiresPassword: boolean;
      maxParticipants: number;
      maxAllowedParticipants: number;
    }
  | {
      type: "room-info";
      ok: true;
      roomId: string;
      requiresPassword: boolean;
      senderOnline: boolean;
      hostName: string;
      guestConnected: boolean;
      participantCount: number;
      maxParticipants: number;
      maxAllowedParticipants: number;
      isFull: boolean;
      expiresAt: number;
    }
  | {
      type: "room-joined";
      roomId: string;
      role: PeerRole;
      peerId: string;
      reconnectToken: string;
      reconnected: boolean;
      expiresAt: number;
      maxParticipants: number;
      maxAllowedParticipants: number;
      peer: PeerDescriptor | null;
      peers: PeerDescriptor[];
    }
  | {
      type: "room-updated";
      roomId: string;
      maxParticipants: number;
      maxAllowedParticipants: number;
    }
  | {
      type: "peer-joined" | "peer-reconnected";
      roomId: string;
      peer: PeerDescriptor;
    }
  | {
      type: "peer-disconnected";
      roomId: string;
      role: PeerRole;
      peerId: string;
      reconnectGraceMs: number;
    }
  | {
      type: "peer-left";
      roomId: string;
      role: PeerRole;
      peerId: string;
    }
  | {
      type: "peer-updated";
      roomId: string;
      peerId?: string;
      role: PeerRole;
      name: string;
    }
  | {
      type: "signal";
      roomId: string;
      fromPeerId: string;
      fromRole: PeerRole;
      toPeerId?: string;
      kind: SignalKind;
      sdp?: SerializedSdp;
      candidate?: SerializedIceCandidate | null;
    }
  | {
      type: "turn-credentials";
      roomId: string;
      iceServers: RTCIceServer[];
      relayAvailable: boolean;
      ephemeral: boolean;
      ttlSeconds: number;
      expiresAt: number;
    }
  | {
      type: "room-closed";
      roomId: string;
      reason: string;
    }
  | {
      type: "session-replaced";
      roomId: string;
    }
  | {
      type: "pong";
      ts: number;
      serverTs: number;
    }
  | {
      type: "error";
      code: string;
      message: string;
    };
