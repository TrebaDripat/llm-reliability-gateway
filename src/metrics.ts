import { Counter, Gauge, Histogram, Registry } from "prom-client";

export class GatewayMetrics {
  public readonly registry: Registry;
  public readonly requestsTotal: Counter<"cache_tier" | "provider" | "status">;
  public readonly cacheHitsTotal: Counter<"tier">;
  public readonly coalescedTotal: Counter<string>;
  public readonly fallbacksTotal: Counter<"from" | "to">;
  public readonly costUsdTotal: Counter<"provider">;
  public readonly costSavedUsdTotal: Counter<"tier">;
  public readonly requestLatencyMs: Histogram<"cache_tier">;
  public readonly circuitStateGauge: Gauge<"provider">;
  public readonly budgetRejectedTotal: Counter<string>;
  public readonly dlqJobsGauge: Gauge<string>;

  constructor() {
    this.registry = new Registry();

    this.requestsTotal = new Counter({
      name: "llm_gateway_requests_total",
      help: "Total LLM gateway completion requests",
      labelNames: ["cache_tier", "provider", "status"],
      registers: [this.registry],
    });

    this.cacheHitsTotal = new Counter({
      name: "llm_gateway_cache_hits_total",
      help: "Total cache hits by tier (exact, semantic, coalesced)",
      labelNames: ["tier"],
      registers: [this.registry],
    });

    this.coalescedTotal = new Counter({
      name: "llm_gateway_inflight_coalesced_total",
      help: "Concurrent identical requests coalesced into a single upstream provider call",
      registers: [this.registry],
    });

    this.fallbacksTotal = new Counter({
      name: "llm_gateway_provider_fallbacks_total",
      help: "Total requests recovered via secondary LLM provider fallback",
      labelNames: ["from", "to"],
      registers: [this.registry],
    });

    this.costUsdTotal = new Counter({
      name: "llm_gateway_cost_usd_total",
      help: "Total actual upstream LLM spend in USD",
      labelNames: ["provider"],
      registers: [this.registry],
    });

    this.costSavedUsdTotal = new Counter({
      name: "llm_gateway_cost_saved_usd_total",
      help: "Estimated USD saved via caching and single-flight coalescing",
      labelNames: ["tier"],
      registers: [this.registry],
    });

    this.requestLatencyMs = new Histogram({
      name: "llm_gateway_request_latency_ms",
      help: "End-to-end completion request latency in milliseconds",
      labelNames: ["cache_tier"],
      buckets: [1, 2, 5, 10, 25, 50, 100, 250, 500, 1000, 3000],
      registers: [this.registry],
    });

    this.circuitStateGauge = new Gauge({
      name: "llm_gateway_circuit_breaker_state",
      help: "Circuit breaker state per provider (0=CLOSED, 1=HALF_OPEN, 2=OPEN)",
      labelNames: ["provider"],
      registers: [this.registry],
    });

    this.budgetRejectedTotal = new Counter({
      name: "llm_gateway_budget_rejected_total",
      help: "Requests blocked by pre-flight atomic budget circuit breaker",
      registers: [this.registry],
    });

    this.dlqJobsGauge = new Gauge({
      name: "llm_gateway_dlq_jobs",
      help: "Current number of async jobs waiting in Dead-Letter Queue",
      registers: [this.registry],
    });
  }
}
