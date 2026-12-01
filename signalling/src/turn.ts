import { createHmac, randomBytes } from "node:crypto";
import type { SignallingConfig } from "./config.js";

export interface IceServerEntry {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface TurnCredentialsPayload {
  iceServers: IceServerEntry[];
  relayAvailable: boolean;
  ephemeral: boolean;
  ttlSeconds: number;
  expiresAt: number;
}

export function generateEphemeralTurnCredentials(
  config: SignallingConfig
): TurnCredentialsPayload {
  const nowSec = Math.floor(Date.now() / 1000);
  const ttl = config.turnCredentialTtlSeconds;
  const expirySec = nowSec + ttl;

  if (config.turnUrls.length === 0) {
    return {
      iceServers: [],
      relayAvailable: false,
      ephemeral: false,
      ttlSeconds: 0,
      expiresAt: Date.now(),
    };
  }

  if (config.turnSharedSecret) {
    const nonce = randomBytes(6).toString("hex");
    const username = `${expirySec}:${nonce}`;
    const credential = createHmac("sha1", config.turnSharedSecret)
      .update(username)
      .digest("base64");

    return {
      iceServers: [
        {
          urls: config.turnUrls,
          username,
          credential,
        },
      ],
      relayAvailable: true,
      ephemeral: true,
      ttlSeconds: ttl,
      expiresAt: expirySec * 1000,
    };
  }

  if (config.turnStaticUsername && config.turnStaticCredential) {
    return {
      iceServers: [
        {
          urls: config.turnUrls,
          username: config.turnStaticUsername,
          credential: config.turnStaticCredential,
        },
      ],
      relayAvailable: true,
      ephemeral: false,
      ttlSeconds: ttl,
      expiresAt: expirySec * 1000,
    };
  }

  return {
    iceServers: [],
    relayAvailable: false,
    ephemeral: false,
    ttlSeconds: 0,
    expiresAt: Date.now(),
  };
}
