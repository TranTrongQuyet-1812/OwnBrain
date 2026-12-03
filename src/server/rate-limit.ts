export interface RateLimitStatus {
  limited: boolean;
  retryAfterSeconds?: number;
}

/**
 * Pluggable anti-token-guessing rate limiter.
 * Node.js uses `InMemoryAuthRateLimiter`; Cloudflare Workers plugs in
 * Cloudflare's native rate limiting instead of isolate memory.
 */
export interface AuthRateLimiter {
  check(key: string, nowMs: number): Promise<RateLimitStatus> | RateLimitStatus;
  recordFailure(key: string, nowMs: number): Promise<void> | void;
}

export interface InMemoryAuthRateLimiterOptions {
  /** Maximum failed auth attempts allowed per client within `windowMs`. Default: 10. */
  maxFailures?: number;
  /** Sliding window duration in milliseconds. Default: 60_000 (1 minute). */
  windowMs?: number;
  /** Cap tracked client keys to prevent memory exhaustion under spoofed IPs. Default: 10_000. */
  maxTrackedKeys?: number;
}

export class InMemoryAuthRateLimiter implements AuthRateLimiter {
  private readonly maxFailures: number;
  private readonly windowMs: number;
  private readonly maxTrackedKeys: number;
  private readonly failures = new Map<string, number[]>();

  constructor(options?: InMemoryAuthRateLimiterOptions) {
    this.maxFailures = options?.maxFailures ?? 10;
    this.windowMs = options?.windowMs ?? 60_000;
    this.maxTrackedKeys = options?.maxTrackedKeys ?? 10_000;
  }

  private pruneKey(key: string, nowMs: number): number[] {
    const timestamps = this.failures.get(key);
    if (!timestamps) {
      return [];
    }
    const cutoff = nowMs - this.windowMs;
    const active = timestamps.filter((ts) => ts > cutoff);
    if (active.length === 0) {
      this.failures.delete(key);
    } else if (active.length !== timestamps.length) {
      this.failures.set(key, active);
    }
    return active;
  }

  private evictIfFull(nowMs: number): void {
    if (this.failures.size < this.maxTrackedKeys) {
      return;
    }
    const cutoff = nowMs - this.windowMs;
    for (const [key, timestamps] of this.failures) {
      const active = timestamps.filter((ts) => ts > cutoff);
      if (active.length === 0) {
        this.failures.delete(key);
      } else {
        this.failures.set(key, active);
      }
    }
    // If still at capacity, evict oldest inserted entry (Map preserves insertion order).
    while (this.failures.size >= this.maxTrackedKeys) {
      const oldestKey = this.failures.keys().next().value;
      if (oldestKey === undefined) break;
      this.failures.delete(oldestKey);
    }
  }

  check(key: string, nowMs: number): RateLimitStatus {
    const active = this.pruneKey(key, nowMs);
    if (active.length < this.maxFailures) {
      return { limited: false };
    }
    const oldest = active[0] ?? nowMs;
    const remainingMs = Math.max(1_000, oldest + this.windowMs - nowMs);
    return {
      limited: true,
      retryAfterSeconds: Math.ceil(remainingMs / 1_000),
    };
  }

  recordFailure(key: string, nowMs: number): void {
    const active = this.pruneKey(key, nowMs);
    if (active.length === 0) {
      this.evictIfFull(nowMs);
    }
    active.push(nowMs);
    // Refresh key insertion order for LRU eviction.
    this.failures.delete(key);
    this.failures.set(key, active);
  }
}
