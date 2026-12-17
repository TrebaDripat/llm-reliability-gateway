import { randomUUID } from "node:crypto";
import { BudgetManager, estimateWorstCaseCostUsd } from "../budget/manager.js";
import { buildExactCacheKey, buildScopeKey, normalizePrompt } from "../cache/canonical.js";
import type { CacheStore } from "../cache/store.js";
import type { AppConfig } from "../config.js";
import {
  AllProvidersFailedError,
  BudgetExceededError,
  CircuitOpenError,
  ProviderTransientError,
} from "../errors.js";
import type { GatewayMetrics } from "../metrics.js";
import { delay, type LLMProvider } from "../providers/base.js";
import { CircuitBreaker } from "../resilience/circuitBreaker.js";
import type { RateLimiter } from "../resilience/rateLimiter.js";
import { SingleFlight } from "../resilience/singleFlight.js";
import type {
  CacheTier,
  CircuitState,
  CompletionRequest,
  CompletionResponse,
  ProviderCallResult,
  ProviderName,
} from "../types.js";

export interface GatewayStats {
  totalRequests: number;
  exactHits: number;
  semanticHits: number;
  coalescedHits: number;
  upstreamCalls: number;
  fallbacksUsed: number;
  budgetRejections: number;
  totalActualCostUsd: number;
  totalSavedCostUsd: number;
  circuits: Array<{ provider: ProviderName; state: CircuitState; consecutiveFailures: number }>;
}

interface ExecutionOutcome {
  result: ProviderCallResult;
  fallbackUsed: boolean;
  attempts: number;
}

export class LLMGatewayService {
  private readonly circuits = new Map<ProviderName, CircuitBreaker>();
  private readonly singleFlight = new SingleFlight<ExecutionOutcome>();
  private readonly counters = {
    totalRequests: 0,
    exactHits: 0,
    semanticHits: 0,
    coalescedHits: 0,
    upstreamCalls: 0,
    fallbacksUsed: 0,
    budgetRejections: 0,
    totalActualCostUsd: 0,
    totalSavedCostUsd: 0,
  };

  constructor(
    private readonly config: AppConfig,
    private readonly providers: LLMProvider[],
    private readonly cache: CacheStore,
    public readonly budget: BudgetManager,
    private readonly rateLimiter: RateLimiter,
    public readonly metrics: GatewayMetrics
  ) {
    if (providers.length === 0) {
      throw new Error("At least one LLMProvider must be configured");
    }

    const stateToNum: Record<CircuitState, number> = { CLOSED: 0, HALF_OPEN: 1, OPEN: 2 };
    for (const provider of providers) {
      this.circuits.set(
        provider.name,
        new CircuitBreaker(provider.name, {
          failureThreshold: config.CB_FAILURE_THRESHOLD,
          resetTimeoutMs: config.CB_RESET_TIMEOUT_MS,
          onStateChange: (p, state) => {
            this.metrics.circuitStateGauge.set({ provider: p }, stateToNum[state]);
          },
        })
      );
    }
  }

  public async complete(req: CompletionRequest): Promise<CompletionResponse> {
    const requestId = randomUUID();
    const started = performance.now();
    this.counters.totalRequests += 1;

    await this.rateLimiter.consume(req.tenantId);

    const exactKey = buildExactCacheKey(req);
    const scopeKey = buildScopeKey(req);
    const normalizedPrompt = normalizePrompt(req.prompt);

    // 1. L1 Exact Cache lookup
    if (!req.bypassCache) {
      const exactHit = await this.cache.getExact(exactKey);
      if (exactHit) {
        return this.recordCacheHit(requestId, req, exactHit.result, "exact", started);
      }

      // 2. L2 Semantic Cache lookup (strictly gated to deterministic temperature===0 + tenant scope)
      if (req.allowSemanticCache && req.temperature === 0) {
        const semHit = await this.cache.findSemantic(
          scopeKey,
          normalizedPrompt,
          this.config.SEMANTIC_CACHE_THRESHOLD
        );
        if (semHit) {
          return this.recordCacheHit(
            requestId,
            req,
            semHit.payload.result,
            "semantic",
            started,
            semHit.similarity
          );
        }
      }
    }

    // 3. Single-flight coalescing on cache miss (prevents thundering herd of duplicate paid calls)
    const executeUpstream = async (): Promise<ExecutionOutcome> => {
      const estimatedCost = estimateWorstCaseCostUsd(req);
      let reservation;
      try {
        reservation = this.budget.reserve(req.tenantId, estimatedCost);
      } catch (err) {
        if (err instanceof BudgetExceededError) {
          this.counters.budgetRejections += 1;
          this.metrics.budgetRejectedTotal.inc();
        }
        throw err;
      }

      try {
        const outcome = await this.invokeWithFailover(req);
        this.budget.settle(reservation, outcome.result.costUsd);

        if (!req.bypassCache) {
          const payload = { result: outcome.result, cachedAt: Date.now() };
          await this.cache.setExact(exactKey, payload, this.config.EXACT_CACHE_TTL_SECONDS);
          if (req.temperature === 0 && req.allowSemanticCache) {
            await this.cache.addSemantic(
              scopeKey,
              normalizedPrompt,
              payload,
              this.config.SEMANTIC_CACHE_TTL_SECONDS
            );
          }
        }
        return outcome;
      } catch (err) {
        this.budget.release(reservation);
        throw err;
      }
    };

    const flight = req.bypassCache
      ? { value: await executeUpstream(), coalesced: false }
      : await this.singleFlight.run(exactKey, executeUpstream);

    const latencyMs = Math.max(1, Math.round(performance.now() - started));
    const { result, fallbackUsed, attempts } = flight.value;

    if (flight.coalesced) {
      this.counters.coalescedHits += 1;
      this.counters.totalSavedCostUsd = Number((this.counters.totalSavedCostUsd + result.costUsd).toFixed(6));
      this.metrics.coalescedTotal.inc();
      this.metrics.cacheHitsTotal.inc({ tier: "coalesced" });
      this.metrics.costSavedUsdTotal.inc({ tier: "coalesced" }, result.costUsd);
      this.metrics.requestsTotal.inc({ cache_tier: "coalesced", provider: result.provider, status: "ok" });
      this.metrics.requestLatencyMs.observe({ cache_tier: "coalesced" }, latencyMs);

      return {
        requestId,
        tenantId: req.tenantId,
        provider: result.provider,
        model: result.model,
        content: result.content,
        cache: { tier: "coalesced" },
        usage: {
          inputTokens: result.inputTokens,
          outputTokens: result.outputTokens,
          actualCostUsd: 0,
          savedCostUsd: result.costUsd,
        },
        resilience: { fallbackUsed, attempts, coalesced: true },
        latencyMs,
      };
    }

    this.counters.upstreamCalls += 1;
    this.counters.totalActualCostUsd = Number((this.counters.totalActualCostUsd + result.costUsd).toFixed(6));
    if (fallbackUsed) {
      this.counters.fallbacksUsed += 1;
    }
    this.metrics.costUsdTotal.inc({ provider: result.provider }, result.costUsd);
    this.metrics.requestsTotal.inc({ cache_tier: "miss", provider: result.provider, status: "ok" });
    this.metrics.requestLatencyMs.observe({ cache_tier: "miss" }, latencyMs);

    return {
      requestId,
      tenantId: req.tenantId,
      provider: result.provider,
      model: result.model,
      content: result.content,
      cache: { tier: "miss" },
      usage: {
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        actualCostUsd: result.costUsd,
        savedCostUsd: 0,
      },
      resilience: { fallbackUsed, attempts, coalesced: false },
      latencyMs,
    };
  }

  public getStats(): GatewayStats {
    return {
      ...this.counters,
      circuits: Array.from(this.circuits.values()).map((cb) => cb.getSnapshot()),
    };
  }

  private recordCacheHit(
    requestId: string,
    req: CompletionRequest,
    result: ProviderCallResult,
    tier: Extract<CacheTier, "exact" | "semantic">,
    started: number,
    similarity?: number
  ): CompletionResponse {
    const latencyMs = Math.max(1, Math.round(performance.now() - started));
    if (tier === "exact") {
      this.counters.exactHits += 1;
    } else {
      this.counters.semanticHits += 1;
    }
    this.counters.totalSavedCostUsd = Number((this.counters.totalSavedCostUsd + result.costUsd).toFixed(6));
    this.metrics.cacheHitsTotal.inc({ tier });
    this.metrics.costSavedUsdTotal.inc({ tier }, result.costUsd);
    this.metrics.requestsTotal.inc({ cache_tier: tier, provider: result.provider, status: "ok" });
    this.metrics.requestLatencyMs.observe({ cache_tier: tier }, latencyMs);

    return {
      requestId,
      tenantId: req.tenantId,
      provider: result.provider,
      model: result.model,
      content: result.content,
      cache: { tier, similarity },
      usage: {
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        actualCostUsd: 0,
        savedCostUsd: result.costUsd,
      },
      resilience: { fallbackUsed: false, attempts: 0, coalesced: false },
      latencyMs,
    };
  }

  private async invokeWithFailover(req: CompletionRequest): Promise<ExecutionOutcome> {
    const failures: Array<{ provider: string; reason: string }> = [];
    let totalAttempts = 0;
    const primaryName = this.providers[0]!.name;

    for (let idx = 0; idx < this.providers.length; idx++) {
      const provider = this.providers[idx]!;
      const circuit = this.circuits.get(provider.name)!;

      try {
        const result = await this.callProviderWithRetry(provider, circuit, req, () => {
          totalAttempts += 1;
        });
        const fallbackUsed = idx > 0;
        if (fallbackUsed) {
          this.metrics.fallbacksTotal.inc({ from: primaryName, to: provider.name });
        }
        return { result, fallbackUsed, attempts: totalAttempts };
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        failures.push({ provider: provider.name, reason });
      }
    }

    this.metrics.requestsTotal.inc({ cache_tier: "miss", provider: "none", status: "error" });
    throw new AllProvidersFailedError(failures);
  }

  private async callProviderWithRetry(
    provider: LLMProvider,
    circuit: CircuitBreaker,
    req: CompletionRequest,
    onAttempt: () => void
  ): Promise<ProviderCallResult> {
    const maxAttempts = 1 + this.config.PROVIDER_MAX_RETRIES;
    let lastError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      onAttempt();
      try {
        return await circuit.execute(() => provider.complete(req, this.config.PROVIDER_TIMEOUT_MS));
      } catch (err) {
        lastError = err;

        // Fail fast if circuit is already OPEN or error is non-retryable (4xx)
        if (err instanceof CircuitOpenError || !(err instanceof ProviderTransientError)) {
          throw err;
        }

        if (attempt < maxAttempts) {
          const baseMs = err.retryAfterMs ?? 20 * Math.pow(2, attempt - 1);
          const jitter = Math.floor(Math.random() * 15);
          await delay(Math.min(500, baseMs + jitter));
        }
      }
    }

    throw lastError;
  }
}
