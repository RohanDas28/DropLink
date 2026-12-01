import { NextResponse } from "next/server";

export async function GET(): Promise<NextResponse> {
  const turnUrlsConfigured = Boolean(process.env.TURN_URLS?.trim());
  const turnAuthConfigured = Boolean(
    process.env.TURN_SHARED_SECRET?.trim() ||
      (process.env.TURN_STATIC_USERNAME?.trim() &&
        process.env.TURN_STATIC_CREDENTIAL?.trim())
  );

  return NextResponse.json({
    status: "ok",
    service: "droplink-web",
    signallingUrl:
      process.env.SIGNALLING_URL?.trim() ||
      process.env.NEXT_PUBLIC_SIGNALLING_URL?.trim() ||
      null,
    turnConfigured: turnUrlsConfigured && turnAuthConfigured,
    timestamp: new Date().toISOString(),
  });
}
