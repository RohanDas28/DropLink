import { NextResponse } from "next/server";

export async function GET(): Promise<NextResponse> {
  return NextResponse.json({
    status: "ok",
    service: "droplink-web",
    signallingUrl:
      process.env.SIGNALLING_URL?.trim() ||
      process.env.NEXT_PUBLIC_SIGNALLING_URL?.trim() ||
      null,
    timestamp: new Date().toISOString(),
  });
}
