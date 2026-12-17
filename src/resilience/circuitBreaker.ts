import { CircuitOpenError } from "../errors.js";
import type { CircuitState, ProviderName } from "../types.js";

export interface CircuitBreakerOptions {
  failureThreshold: number;
  resetTimeoutMs: number;
  onStateChange?: (provider: ProviderName, state: CircuitState) => void;
}

export class CircuitBreaker {
  private state: CircuitState = "CLOSED";
  private consecutiveFailures = 0;
  private openedAt = 0;
  private halfOpenProbeInFlight = false;

  constructor(
    public readonly provider: ProviderName,
    private readonly options: CircuitBreakerOptions
  ) {
    this.options.onStateChange?.(this.provider, this.state);
  }

  public getState(): CircuitState {
    if (this.state === "OPEN" && Date.now() - this.openedAt >= this.options.resetTimeoutMs) {
      this.transition("HALF_OPEN");
    }
    return this.state;
  }

  public getSnapshot(): { provider: ProviderName; state: CircuitState; consecutiveFailures: number } {
    return {
      provider: this.provider,
      state: this.getState(),
      consecutiveFailures: this.consecutiveFailures,
    };
  }

  public async execute<T>(fn: () => Promise<T>): Promise<T> {
    const current = this.getState();

    if (current === "OPEN") {
      const remaining = Math.max(0, this.options.resetTimeoutMs - (Date.now() - this.openedAt));
      throw new CircuitOpenError(this.provider, remaining);
    }

    if (current === "HALF_OPEN") {
      if (this.halfOpenProbeInFlight) {
        throw new CircuitOpenError(this.provider, 1000);
      }
      this.halfOpenProbeInFlight = true;
    }

    try {
      const result = await fn();
      this.recordSuccess();
      return result;
    } catch (err) {
      this.recordFailure();
      throw err;
    } finally {
      if (current === "HALF_OPEN") {
        this.halfOpenProbeInFlight = false;
      }
    }
  }

  public reset(): void {
    this.consecutiveFailures = 0;
    this.openedAt = 0;
    this.halfOpenProbeInFlight = false;
    this.transition("CLOSED");
  }

  private recordSuccess(): void {
    this.consecutiveFailures = 0;
    if (this.state !== "CLOSED") {
      this.transition("CLOSED");
    }
  }

  private recordFailure(): void {
    this.consecutiveFailures += 1;
    if (this.state === "HALF_OPEN" || this.consecutiveFailures >= this.options.failureThreshold) {
      this.openedAt = Date.now();
      this.transition("OPEN");
    }
  }

  private transition(next: CircuitState): void {
    if (this.state !== next) {
      this.state = next;
      this.options.onStateChange?.(this.provider, next);
    }
  }
}
