export class GatewayError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export class BudgetExceededError extends GatewayError {
  constructor(tenantId: string, remainingUsd: number, estimatedCostUsd: number) {
    super(402, "BUDGET_EXCEEDED", `Tenant '${tenantId}' daily budget exceeded`, {
      tenantId,
      remainingUsd: Number(remainingUsd.toFixed(6)),
      estimatedCostUsd: Number(estimatedCostUsd.toFixed(6)),
    });
  }
}

export class RequestCostTooHighError extends GatewayError {
  constructor(estimatedCostUsd: number, maxAllowedUsd: number) {
    super(400, "REQUEST_COST_LIMIT_EXCEEDED", "Estimated request cost exceeds single-request safety cap", {
      estimatedCostUsd: Number(estimatedCostUsd.toFixed(6)),
      maxAllowedUsd,
    });
  }
}

export class ProviderTransientError extends GatewayError {
  constructor(
    public readonly provider: string,
    message: string,
    public readonly upstreamStatus?: number,
    public readonly retryAfterMs?: number
  ) {
    super(503, "PROVIDER_TRANSIENT_ERROR", message, {
      provider,
      upstreamStatus,
      retryAfterMs,
    });
  }
}

export class ProviderPermanentError extends GatewayError {
  constructor(
    public readonly provider: string,
    message: string,
    public readonly upstreamStatus?: number
  ) {
    super(502, "PROVIDER_PERMANENT_ERROR", message, {
      provider,
      upstreamStatus,
    });
  }
}

export class CircuitOpenError extends GatewayError {
  constructor(public readonly provider: string, retryAfterMs: number) {
    super(503, "CIRCUIT_BREAKER_OPEN", `Circuit breaker OPEN for provider '${provider}'`, {
      provider,
      retryAfterMs,
    });
  }
}

export class AllProvidersFailedError extends GatewayError {
  constructor(errors: Array<{ provider: string; reason: string }>) {
    super(503, "ALL_PROVIDERS_UNAVAILABLE", "All configured LLM providers failed or are circuit-open", {
      providers: errors,
    });
  }
}

export class RateLimitExceededError extends GatewayError {
  constructor(tenantId: string, retryAfterSeconds: number) {
    super(429, "RATE_LIMIT_EXCEEDED", `Rate limit exceeded for tenant '${tenantId}'`, {
      tenantId,
      retryAfterSeconds,
    });
  }
}
