export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const k = 1024;
  const i = Math.min(
    units.length - 1,
    Math.floor(Math.log(bytes) / Math.log(k))
  );
  const val = bytes / k ** i;
  const decimals = i === 0 ? 0 : i <= 1 ? 1 : 2;
  return `${val.toFixed(decimals)} ${units[i]}`;
}

export function formatSpeedMBps(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return "0.0 MB/s";
  const mbps = bytesPerSec / (1024 * 1024);
  if (mbps < 0.1 && bytesPerSec > 0) {
    return `${(bytesPerSec / 1024).toFixed(0)} KB/s`;
  }
  return `${mbps.toFixed(1)} MB/s`;
}

export function formatSpeedMbps(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return "0 Mbps";
  const megabits = (bytesPerSec * 8) / 1_000_000;
  return `${megabits.toFixed(1)} Mbps`;
}

export function formatEta(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) {
    return "Calculating...";
  }
  if (seconds < 1) return "< 1s";
  const rounded = Math.ceil(seconds);
  const h = Math.floor(rounded / 3600);
  const m = Math.floor((rounded % 3600) / 60);
  const s = rounded % 60;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s.toString().padStart(2, "0")}s`;
  return `${s}s`;
}

export function sanitizeFileName(rawName: string): string {
  const base = rawName.split(/[\\/]/).pop() ?? "file";
  const cleaned = base
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/[<>:"/\\|?*]/g, "_")
    .replace(/^\.+/, "_")
    .trim();
  return cleaned.length > 0 ? cleaned.slice(0, 240) : "transfer.bin";
}

const PRECOMPRESSED_EXTENSIONS = new Set([
  "mp4",
  "mkv",
  "mov",
  "avi",
  "webm",
  "m4v",
  "zip",
  "rar",
  "7z",
  "gz",
  "bz2",
  "xz",
  "zst",
  "tar.gz",
  "jpg",
  "jpeg",
  "png",
  "webp",
  "heic",
  "mp3",
  "aac",
  "flac",
  "ogg",
  "opus",
  "pdf",
  "dmg",
  "iso",
]);

export function isAlreadyCompressedFile(fileName: string): boolean {
  const ext = fileName.split(".").pop()?.toLowerCase() ?? "";
  return PRECOMPRESSED_EXTENSIONS.has(ext);
}
