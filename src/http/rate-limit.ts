export interface RateLimitOptions {
  /** Requests allowed per client in each window. */
  limit: number;
  /** Window length in milliseconds. Defaults to one minute. */
  windowMs?: number;
  /** Clock, injectable for tests. */
  now?: () => number;
}

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** Seconds until the client's window resets (rounded up, at least 1). */
  resetSeconds: number;
}

interface Window {
  startedAt: number;
  count: number;
}

/**
 * Fixed-window counter per client id, kept in memory.
 *
 * The id is the API key id, so only authenticated clients get a bucket and the map cannot be
 * filled by anonymous requests. With several API instances each one counts on its own: the real
 * limit is `limit x instances`. See docs/decisions.md for why this is enough here.
 */
export class FixedWindowRateLimiter {
  private readonly windows = new Map<string, Window>();
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly now: () => number;

  constructor(options: RateLimitOptions) {
    if (!Number.isInteger(options.limit) || options.limit < 1) throw new RangeError('limit must be a positive integer');
    this.limit = options.limit;
    this.windowMs = options.windowMs ?? 60_000;
    this.now = options.now ?? Date.now;
  }

  take(clientId: string): RateLimitDecision {
    const now = this.now();
    let window = this.windows.get(clientId);
    if (window === undefined || now - window.startedAt >= this.windowMs) {
      window = { startedAt: now, count: 0 };
      this.windows.set(clientId, window);
    }
    const resetSeconds = Math.max(1, Math.ceil((window.startedAt + this.windowMs - now) / 1000));
    if (window.count >= this.limit) return { allowed: false, limit: this.limit, remaining: 0, resetSeconds };
    window.count += 1;
    return { allowed: true, limit: this.limit, remaining: this.limit - window.count, resetSeconds };
  }
}
