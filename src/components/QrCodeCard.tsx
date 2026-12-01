"use client";

import { useMemo } from "react";
import QRCode from "qrcode";
import { Smartphone } from "lucide-react";

export function QrCodeCard({
  url,
  compact = false,
}: {
  url: string;
  compact?: boolean;
}) {
  const qrMatrix = useMemo(() => {
    if (!url) return null;
    try {
      const qr = QRCode.create(url, { errorCorrectionLevel: "M" });
      const size = qr.modules.size;
      const data = qr.modules.data;
      const rects: Array<{ x: number; y: number }> = [];
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          if (data[y * size + x]) {
            rects.push({ x, y });
          }
        }
      }
      return { size, rects };
    } catch {
      return null;
    }
  }, [url]);

  const isLocalhostOnly = useMemo(() => {
    try {
      const host = new URL(url).hostname.toLowerCase();
      return host === "localhost" || host === "127.0.0.1" || host === "::1";
    } catch {
      return false;
    }
  }, [url]);

  if (!qrMatrix) return null;

  const quietZone = 3;
  const viewBoxSize = qrMatrix.size + quietZone * 2;
  const dim = compact ? 148 : 188;

  return (
    <div
      data-testid="session-qr-code"
      className="flex flex-col items-center justify-center text-center"
    >
      <div className="rounded-2xl bg-white p-3 shadow-md ring-1 ring-slate-200/90 dark:ring-white/15">
        <svg
          width={dim}
          height={dim}
          viewBox={`0 0 ${viewBoxSize} ${viewBoxSize}`}
          shapeRendering="crispEdges"
          role="img"
          aria-label="QR code to open transfer session on another device"
          className="block"
        >
          <rect
            x={0}
            y={0}
            width={viewBoxSize}
            height={viewBoxSize}
            fill="#ffffff"
          />
          {qrMatrix.rects.map((cell) => (
            <rect
              key={`${cell.x}-${cell.y}`}
              x={cell.x + quietZone}
              y={cell.y + quietZone}
              width={1}
              height={1}
              fill="#07140d"
            />
          ))}
        </svg>
      </div>

      <div className="mt-2.5 inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 dark:text-[#8ba396]">
        <Smartphone className="h-3.5 w-3.5 text-emerald-600 dark:text-[#4ade80]" />
        <span>Scan to open on another device</span>
      </div>

      {isLocalhostOnly && (
        <p className="mt-1 max-w-xs text-[11px] text-amber-600 dark:text-amber-300">
          This link uses localhost — open DropLink via your network IP or hosted URL to scan from a phone.
        </p>
      )}
    </div>
  );
}
