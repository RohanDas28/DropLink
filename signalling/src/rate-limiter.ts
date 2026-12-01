export class SlidingWindowRateLimiter {
  private readonly buckets = new Map<string, number[]>();
  private readonly windowMs: number;
  private readonly maxRequests: number;

  constructor(windowMs: number, maxRequests: number) {
    this.windowMs = windowMs;
    this.maxRequests = maxRequests;
  }

  allow(key: string, now = Date.now()): boolean {
    const cutoff = now - this.windowMs;
    const existing = this.buckets.get(key);
    if (!existing) {
      this.buckets.set(key, [now]);
      return true;
    }

    let firstValidIdx = 0;
    while (
      firstValidIdx < existing.length &&
      existing[firstValidIdx]! <= cutoff
    ) {
      firstValidIdx++;
    }

    if (firstValidIdx > 0) {
      existing.splice(0, firstValidIdx);
    }

    if (existing.length >= this.maxRequests) {
      return false;
    }

    existing.push(now);
    return true;
  }

  prune(now = Date.now()): void {
    const cutoff = now - this.windowMs;
    for (const [key, timestamps] of this.buckets.entries()) {
      const latest = timestamps[timestamps.length - 1];
      if (!latest || latest <= cutoff) {
        this.buckets.delete(key);
      }
    }
  }
}

export class FailureBackoffTracker {
  private readonly failures = new Map<
    string,
    { count: number; blockedUntil: number; lastAttempt: number }
  >();
  private readonly maxAttempts: number;
  private readonly lockoutMs: number;

  constructor(maxAttempts = 6, lockoutMs = 60_000) {
    this.maxAttempts = maxAttempts;
    this.lockoutMs = lockoutMs;
  }

  isBlocked(key: string, now = Date.now()): boolean {
    const entry = this.failures.get(key);
    if (!entry) return false;
    if (entry.blockedUntil > now) return true;
    if (now - entry.lastAttempt > this.lockoutMs * 5) {
      this.failures.delete(key);
    }
    return false;
  }

  recordFailure(key: string, now = Date.now()): number {
    const prev = this.failures.get(key);
    const count = prev ? prev.count + 1 : 1;
    const blockedUntil =
      count >= this.maxAttempts
        ? now + this.lockoutMs * Math.min(8, 2 ** (count - this.maxAttempts))
        : 0;
    this.failures.set(key, { count, blockedUntil, lastAttempt: now });
    return blockedUntil;
  }

  recordSuccess(key: string): void {
    this.failures.delete(key);
  }

  prune(now = Date.now()): void {
    for (const [key, entry] of this.failures.entries()) {
      if (
        entry.blockedUntil <= now &&
        now - entry.lastAttempt > this.lockoutMs * 5
      ) {
        this.failures.delete(key);
      }
    }
  }
}
