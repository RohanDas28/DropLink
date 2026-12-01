export interface TurnCredentialsResponse {
  iceServers: RTCIceServer[];
  relayAvailable: boolean;
  ephemeral: boolean;
  ttlSeconds: number;
  expiresAt: number;
}

export async function fetchShortLivedTurnFromApi(params: {
  roomId: string;
  joinToken: string;
}): Promise<TurnCredentialsResponse> {
  try {
    const res = await fetch("/api/turn-credentials", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
      cache: "no-store",
    });
    if (!res.ok) {
      return {
        iceServers: [],
        relayAvailable: false,
        ephemeral: false,
        ttlSeconds: 0,
        expiresAt: Date.now(),
      };
    }
    return (await res.json()) as TurnCredentialsResponse;
  } catch {
    return {
      iceServers: [],
      relayAvailable: false,
      ephemeral: false,
      ttlSeconds: 0,
      expiresAt: Date.now(),
    };
  }
}
