import type {
  CandidatePairInfo,
  ConnectionPathType,
} from "../types/droplink";

export interface StatsSnapshot {
  connectionType: ConnectionPathType;
  selectedCandidatePair: CandidatePairInfo | null;
  rttMs: number | null;
  bytesSent: number;
  bytesReceived: number;
  turnActive: boolean;
  pathExplanation: string;
}

interface RawStat {
  id: string;
  type: string;
  [key: string]: unknown;
}

export async function collectPeerStats(
  pc: RTCPeerConnection
): Promise<StatsSnapshot> {
  const report = await pc.getStats();
  const byId = new Map<string, RawStat>();
  let selectedPairId: string | null = null;
  const candidatePairs: RawStat[] = [];

  report.forEach((stat) => {
    const raw = stat as unknown as RawStat;
    byId.set(raw.id, raw);
    if (raw.type === "transport" && typeof raw.selectedCandidatePairId === "string") {
      selectedPairId = raw.selectedCandidatePairId;
    } else if (raw.type === "candidate-pair") {
      candidatePairs.push(raw);
    }
  });

  let activePair: RawStat | null = selectedPairId
    ? (byId.get(selectedPairId) ?? null)
    : null;

  if (!activePair) {
    activePair =
      candidatePairs.find(
        (p) => p.state === "succeeded" && p.nominated === true
      ) ??
      candidatePairs.find((p) => p.state === "succeeded") ??
      null;
  }

  if (!activePair) {
    return {
      connectionType: "Unknown",
      selectedCandidatePair: null,
      rttMs: null,
      bytesSent: 0,
      bytesReceived: 0,
      turnActive: false,
      pathExplanation: "Negotiating ICE candidate pairs...",
    };
  }

  const localCand =
    typeof activePair.localCandidateId === "string"
      ? byId.get(activePair.localCandidateId)
      : undefined;
  const remoteCand =
    typeof activePair.remoteCandidateId === "string"
      ? byId.get(activePair.remoteCandidateId)
      : undefined;

  const localType = String(localCand?.candidateType ?? "unknown");
  const remoteType = String(remoteCand?.candidateType ?? "unknown");
  const localProtocol = String(localCand?.protocol ?? "udp").toLowerCase();
  const remoteProtocol = String(remoteCand?.protocol ?? "udp").toLowerCase();
  const localAddress = String(
    localCand?.address ?? localCand?.ip ?? "hidden"
  );
  const remoteAddress = String(
    remoteCand?.address ?? remoteCand?.ip ?? "hidden"
  );
  const localPort =
    typeof localCand?.port === "number" ? localCand.port : null;
  const remotePort =
    typeof remoteCand?.port === "number" ? remoteCand.port : null;
  const relayProtocol =
    typeof localCand?.relayProtocol === "string"
      ? localCand.relayProtocol
      : null;

  let connectionType: ConnectionPathType = "Unknown";
  let turnActive = false;
  let pathExplanation = "";

  if (localType === "relay" || remoteType === "relay") {
    connectionType = "TURN relay";
    turnActive = true;
    pathExplanation = `Relayed via TURN server (${relayProtocol || localProtocol}). Direct peer-to-peer was blocked by NAT or firewall.`;
  } else if (localType === "host" && remoteType === "host") {
    connectionType = "Direct P2P";
    pathExplanation = `Direct host-to-host peer connection over ${localProtocol.toUpperCase()} without relay.`;
  } else if (
    localType === "srflx" ||
    remoteType === "srflx" ||
    localType === "prflx" ||
    remoteType === "prflx"
  ) {
    connectionType = "STUN-assisted P2P";
    pathExplanation = `Direct peer-to-peer via NAT hole-punching (${localType} ↔ ${remoteType}, ${localProtocol.toUpperCase()}). No relay server in media path.`;
  } else {
    pathExplanation = `ICE pair active (${localType} ↔ ${remoteType}).`;
  }

  const rttSec =
    typeof activePair.currentRoundTripTime === "number"
      ? activePair.currentRoundTripTime
      : null;
  const rttMs = rttSec !== null ? Math.round(rttSec * 1000) : null;

  return {
    connectionType,
    selectedCandidatePair: {
      localType,
      remoteType,
      localProtocol,
      remoteProtocol,
      localAddress,
      remoteAddress,
      localPort,
      remotePort,
      relayProtocol,
      state: String(activePair.state ?? "unknown"),
      nominated: Boolean(activePair.nominated),
    },
    rttMs,
    bytesSent:
      typeof activePair.bytesSent === "number" ? activePair.bytesSent : 0,
    bytesReceived:
      typeof activePair.bytesReceived === "number"
        ? activePair.bytesReceived
        : 0,
    turnActive,
    pathExplanation,
  };
}
