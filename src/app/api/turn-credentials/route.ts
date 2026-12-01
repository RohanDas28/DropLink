import { createHmac, randomBytes } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

const RequestSchema = z.object({
  roomId: z
    .string()
    .trim()
    .min(12)
    .max(64)
    .regex(/^[A-Za-z0-9_-]+$/),
  joinToken: z
    .string()
    .trim()
    .min(16)
    .max(128)
    .regex(/^[A-Za-z0-9_-]+$/),
});

// Simple per-IP in-memory sliding window rate limit for TURN token issuance
const ipWindowMap = new Map<string, number[]>();

function allowTurnRequest(ip: string): boolean {
  const now = Date.now();
  const cutoff = now - 60_000;
  const list = (ipWindowMap.get(ip) ?? []).filter((t) => t > cutoff);
  if (list.length >= 20) {
    ipWindowMap.set(ip, list);
    return false;
  }
  list.push(now);
  ipWindowMap.set(ip, list);
  return true;
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const ip =
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";

  if (!allowTurnRequest(ip)) {
    return NextResponse.json(
      { error: "Rate limit exceeded for TURN credential issuance." },
      { status: 429 }
    );
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const parsed = RequestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Valid roomId and joinToken are required." },
      { status: 400 }
    );
  }

  const turnUrlsRaw = process.env.TURN_URLS?.trim() || "";
  const turnUrls = turnUrlsRaw
    .split(",")
    .map((u) => u.trim())
    .filter(Boolean);

  if (turnUrls.length === 0) {
    return NextResponse.json({
      iceServers: [],
      relayAvailable: false,
      ephemeral: false,
      ttlSeconds: 0,
      expiresAt: Date.now(),
    });
  }

  const sharedSecret = process.env.TURN_SHARED_SECRET?.trim() || "";
  const ttlRaw = Number.parseInt(
    process.env.TURN_CREDENTIAL_TTL_SECONDS || "3600",
    10
  );
  const ttlSeconds = Number.isFinite(ttlRaw) && ttlRaw >= 60 ? ttlRaw : 3600;
  const expirySec = Math.floor(Date.now() / 1000) + ttlSeconds;

  if (sharedSecret) {
    const nonce = randomBytes(6).toString("hex");
    const username = `${expirySec}:${nonce}`;
    const credential = createHmac("sha1", sharedSecret)
      .update(username)
      .digest("base64");

    return NextResponse.json(
      {
        iceServers: [
          {
            urls: turnUrls,
            username,
            credential,
          },
        ],
        relayAvailable: true,
        ephemeral: true,
        ttlSeconds,
        expiresAt: expirySec * 1000,
      },
      {
        headers: {
          "Cache-Control": "no-store",
        },
      }
    );
  }

  const staticUser = process.env.TURN_STATIC_USERNAME?.trim() || "";
  const staticCred = process.env.TURN_STATIC_CREDENTIAL?.trim() || "";
  if (staticUser && staticCred) {
    return NextResponse.json(
      {
        iceServers: [
          {
            urls: turnUrls,
            username: staticUser,
            credential: staticCred,
          },
        ],
        relayAvailable: true,
        ephemeral: false,
        ttlSeconds,
        expiresAt: expirySec * 1000,
      },
      {
        headers: {
          "Cache-Control": "no-store",
        },
      }
    );
  }

  return NextResponse.json({
    iceServers: [],
    relayAvailable: false,
    ephemeral: false,
    ttlSeconds: 0,
    expiresAt: Date.now(),
  });
}
