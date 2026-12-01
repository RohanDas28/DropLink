export interface SignallingConfig {
  port: number;
  host: string;
  allowedOrigins: string[];
  maxRoomParticipants: number;
  roomIdleTtlMs: number;
  roomMaxTtlMs: number;
  senderReconnectGraceMs: number;
  heartbeatIntervalMs: number;
  maxWsPayloadBytes: number;
  rateLimitConnectionsPerMin: number;
  rateLimitMessagesPer10s: number;
  turnUrls: string[];
  turnSharedSecret: string;
  turnCredentialTtlSeconds: number;
  turnStaticUsername: string;
  turnStaticCredential: string;
}

function parseIntEnv(name: string, fallback: number, min = 1): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return parsed;
}

function parseCsvEnv(name: string): string[] {
  const raw = process.env[name];
  if (!raw) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function loadConfig(): SignallingConfig {
  const port = parseIntEnv(
    "PORT",
    parseIntEnv("SIGNALLING_PORT", 8080, 1),
    1
  );

  return {
    port,
    host: process.env.SIGNALLING_HOST?.trim() || "0.0.0.0",
    allowedOrigins: parseCsvEnv("ALLOWED_ORIGINS"),
    maxRoomParticipants: Math.min(
      50,
      parseIntEnv("MAX_ROOM_PARTICIPANTS", 10, 2)
    ),
    roomIdleTtlMs: parseIntEnv("ROOM_IDLE_TTL_MS", 30 * 60 * 1000, 10000),
    roomMaxTtlMs: parseIntEnv("ROOM_MAX_TTL_MS", 24 * 60 * 60 * 1000, 60000),
    senderReconnectGraceMs: parseIntEnv(
      "SENDER_RECONNECT_GRACE_MS",
      120 * 1000,
      5000
    ),
    heartbeatIntervalMs: parseIntEnv("HEARTBEAT_INTERVAL_MS", 15000, 3000),
    maxWsPayloadBytes: parseIntEnv("MAX_WS_PAYLOAD_BYTES", 65536, 4096),
    rateLimitConnectionsPerMin: parseIntEnv(
      "RATE_LIMIT_CONNECTIONS_PER_MIN",
      60,
      5
    ),
    rateLimitMessagesPer10s: parseIntEnv("RATE_LIMIT_MESSAGES_PER_10S", 160, 10),
    turnUrls: parseCsvEnv("TURN_URLS"),
    turnSharedSecret: process.env.TURN_SHARED_SECRET?.trim() || "",
    turnCredentialTtlSeconds: parseIntEnv(
      "TURN_CREDENTIAL_TTL_SECONDS",
      3600,
      60
    ),
    turnStaticUsername: process.env.TURN_STATIC_USERNAME?.trim() || "",
    turnStaticCredential: process.env.TURN_STATIC_CREDENTIAL?.trim() || "",
  } as SignallingConfig;
}
