import { RateLimitExceededError } from "../errors.js";

export interface RateLimiter {
  consume(tenantId: string): Promise<void>;
  reset(): void;
}

export class SlidingWindowRateLimiter implements RateLimiter {
  private readonly windows = new Map<string, number[]>();

  constructor(
    private readonly maxRequests: number,
    private readonly windowMs: number
  ) {}

  async consume(tenantId: string): Promise<void> {
    const now = Date.now();
    const cutoff = now - this.windowMs;
    const timestamps = this.windows.get(tenantId) ?? [];
    const recent = timestamps.filter((ts) => ts > cutoff);

    if (recent.length >= this.maxRequests) {
      const oldest = recent[0] ?? now;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000));
      this.windows.set(tenantId, recent);
      throw new RateLimitExceededError(tenantId, retryAfterSec);
    }

    recent.push(now);
    this.windows.set(tenantId, recent);
  }

  reset(): void {
    this.windows.clear();
  }
}
