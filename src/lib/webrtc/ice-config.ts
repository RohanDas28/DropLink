const DEFAULT_STUN_URLS = [
  "stun:stun.l.google.com:19302",
  "stun:stun1.l.google.com:19302",
  "stun:stun.cloudflare.com:3478",
  "stun:stun2.l.google.com:19302",
];

export function getStunUrls(): string[] {
  const raw = process.env.NEXT_PUBLIC_STUN_URLS?.trim();
  if (!raw) return DEFAULT_STUN_URLS;
  const parsed = raw
    .split(",")
    .map((u) => u.trim())
    .filter((u) => u.startsWith("stun:") || u.startsWith("stuns:"));
  return parsed.length > 0 ? parsed : DEFAULT_STUN_URLS;
}

export function getStunIceServers(): RTCIceServer[] {
  return getStunUrls().map((url) => ({ urls: url }));
}

export interface ParsedIceCandidate {
  type: "host" | "srflx" | "prflx" | "relay" | "unknown";
  protocol: string;
  address: string;
  port: number | null;
  relatedAddress: string | null;
  relatedPort: number | null;
  isIpv6: boolean;
}

export function parseCandidateString(candidateStr: string): ParsedIceCandidate {
  const parts = candidateStr.replace(/^candidate:/, "").trim().split(/\s+/);
  const protocol = (parts[2] || "udp").toLowerCase();
  const address = parts[4] || "";
  const portRaw = Number.parseInt(parts[5] || "", 10);
  const port = Number.isFinite(portRaw) ? portRaw : null;

  let type: ParsedIceCandidate["type"] = "unknown";
  let relatedAddress: string | null = null;
  let relatedPort: number | null = null;

  for (let i = 6; i < parts.length; i++) {
    if (parts[i] === "typ" && parts[i + 1]) {
      const t = parts[i + 1]!;
      if (t === "host" || t === "srflx" || t === "prflx" || t === "relay") {
        type = t;
      }
    } else if (parts[i] === "raddr" && parts[i + 1]) {
      relatedAddress = parts[i + 1]!;
    } else if (parts[i] === "rport" && parts[i + 1]) {
      const rp = Number.parseInt(parts[i + 1]!, 10);
      relatedPort = Number.isFinite(rp) ? rp : null;
    }
  }

  return {
    type,
    protocol,
    address,
    port,
    relatedAddress,
    relatedPort,
    isIpv6: address.includes(":"),
  };
}

export class NatAnalyzer {
  private readonly srflxMappings = new Map<string, Set<number>>();
  private hasHost = false;
  private hasSrflx = false;
  private hasRelay = false;
  private hasIpv6 = false;

  reset(): void {
    this.srflxMappings.clear();
    this.hasHost = false;
    this.hasSrflx = false;
    this.hasRelay = false;
    this.hasIpv6 = false;
  }

  observeCandidate(candidateStr: string): ParsedIceCandidate {
    const parsed = parseCandidateString(candidateStr);
    if (parsed.type === "host") this.hasHost = true;
    if (parsed.type === "srflx") {
      this.hasSrflx = true;
      if (parsed.port !== null && !parsed.isIpv6) {
        const baseKey = `${parsed.protocol}:${parsed.relatedAddress ?? "?"}:${parsed.relatedPort ?? "?"}`;
        const set = this.srflxMappings.get(baseKey) ?? new Set<number>();
        set.add(parsed.port);
        this.srflxMappings.set(baseKey, set);
      }
    }
    if (parsed.type === "relay") this.hasRelay = true;
    if (parsed.isIpv6) this.hasIpv6 = true;
    return parsed;
  }

  getSummary(): {
    natTypeHint: "symmetric-suspected" | "cone-or-direct" | "unknown";
    hasHost: boolean;
    hasSrflx: boolean;
    hasRelay: boolean;
    hasIpv6: boolean;
  } {
    let symmetric = false;
    for (const ports of this.srflxMappings.values()) {
      if (ports.size > 1) {
        symmetric = true;
        break;
      }
    }
    const natTypeHint = symmetric
      ? "symmetric-suspected"
      : this.hasSrflx || this.hasHost
        ? "cone-or-direct"
        : "unknown";

    return {
      natTypeHint,
      hasHost: this.hasHost,
      hasSrflx: this.hasSrflx,
      hasRelay: this.hasRelay,
      hasIpv6: this.hasIpv6,
    };
  }
}

export interface StunPreflightResult {
  stunReachable: boolean;
  natTypeHint: "symmetric-suspected" | "cone-or-direct" | "unknown";
  hasIpv6: boolean;
  srflxCount: number;
  hostCount: number;
  durationMs: number;
}

export async function runStunPreflightCheck(
  timeoutMs = 3500
): Promise<StunPreflightResult> {
  const start = performance.now();
  const analyzer = new NatAnalyzer();
  let srflxCount = 0;
  let hostCount = 0;

  if (typeof RTCPeerConnection === "undefined") {
    return {
      stunReachable: false,
      natTypeHint: "unknown",
      hasIpv6: false,
      srflxCount: 0,
      hostCount: 0,
      durationMs: 0,
    };
  }

  const pc = new RTCPeerConnection({
    iceServers: getStunIceServers(),
  });
  pc.createDataChannel("preflight");

  return new Promise<StunPreflightResult>((resolve) => {
    let settled = false;
    let srflxSettleTimer: ReturnType<typeof setTimeout> | null = null;
    const baseKeySrflxCounts = new Map<string, number>();

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (srflxSettleTimer) {
        clearTimeout(srflxSettleTimer);
        srflxSettleTimer = null;
      }
      pc.close();
      const summary = analyzer.getSummary();
      resolve({
        stunReachable: srflxCount > 0,
        natTypeHint: summary.natTypeHint,
        hasIpv6: summary.hasIpv6,
        srflxCount,
        hostCount,
        durationMs: Math.round(performance.now() - start),
      });
    };

    const timer = setTimeout(finish, timeoutMs);

    pc.onicecandidate = (ev) => {
      if (!ev.candidate) {
        finish();
        return;
      }
      if (ev.candidate.candidate) {
        const parsed = analyzer.observeCandidate(ev.candidate.candidate);
        if (parsed.type === "srflx") {
          srflxCount++;
          if (!parsed.isIpv6) {
            const baseKey = `${parsed.protocol}:${parsed.relatedAddress ?? "?"}:${parsed.relatedPort ?? "?"}`;
            const nextCount = (baseKeySrflxCounts.get(baseKey) ?? 0) + 1;
            baseKeySrflxCounts.set(baseKey, nextCount);
            if (
              analyzer.getSummary().natTypeHint === "symmetric-suspected" ||
              nextCount >= 2
            ) {
              finish();
              return;
            }
          }
          if (!srflxSettleTimer) {
            srflxSettleTimer = setTimeout(finish, Math.min(550, timeoutMs));
          }
        }
        if (parsed.type === "host") hostCount++;
      }
    };

    pc.onicegatheringstatechange = () => {
      if (pc.iceGatheringState === "complete") {
        finish();
      }
    };

    void pc
      .createOffer()
      .then((offer) => pc.setLocalDescription(offer))
      .catch(() => {
        finish();
      });
  });
}
