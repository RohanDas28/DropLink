export type ClientLogLevel = "debug" | "info" | "warn" | "error";

export interface DiagnosticLogEntry {
  id: number;
  ts: string;
  level: ClientLogLevel;
  category: string;
  message: string;
  details?: Record<string, unknown>;
}

const SENSITIVE_FIELDS = new Set([
  "jointoken",
  "reconnecttoken",
  "password",
  "credential",
  "secret",
]);

function scrubDetails(
  details?: Record<string, unknown>
): Record<string, unknown> | undefined {
  if (!details) return undefined;
  const result: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(details)) {
    if (SENSITIVE_FIELDS.has(key.toLowerCase())) {
      result[key] = "[REDACTED]";
    } else {
      result[key] = val;
    }
  }
  return result;
}

export class DiagnosticLogger {
  private readonly maxEntries: number;
  private entries: DiagnosticLogEntry[] = [];
  private seq = 1;
  private listeners = new Set<(entries: DiagnosticLogEntry[]) => void>();

  constructor(maxEntries = 200) {
    this.maxEntries = maxEntries;
  }

  log(
    level: ClientLogLevel,
    category: string,
    message: string,
    details?: Record<string, unknown>
  ): void {
    const entry: DiagnosticLogEntry = {
      id: this.seq++,
      ts: new Date().toISOString(),
      level,
      category,
      message,
      details: scrubDetails(details),
    };
    this.entries = [...this.entries.slice(-(this.maxEntries - 1)), entry];
    for (const listener of this.listeners) {
      listener(this.entries);
    }
  }

  getEntries(): DiagnosticLogEntry[] {
    return this.entries;
  }

  clear(): void {
    this.entries = [];
    for (const listener of this.listeners) {
      listener(this.entries);
    }
  }

  subscribe(listener: (entries: DiagnosticLogEntry[]) => void): () => void {
    this.listeners.add(listener);
    listener(this.entries);
    return () => {
      this.listeners.delete(listener);
    };
  }
}
