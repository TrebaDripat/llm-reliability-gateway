import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { BudgetManager } from "../src/budget/manager.js";
import { MemoryCacheStore } from "../src/cache/store.js";
import { loadConfig } from "../src/config.js";
import { LLMGatewayService } from "../src/gateway/service.js";
import { GatewayMetrics } from "../src/metrics.js";
import { SimulatedProvider } from "../src/providers/base.js";
import { AsyncJobQueue } from "../src/queue/jobQueue.js";
import { SlidingWindowRateLimiter } from "../src/resilience/rateLimiter.js";

function createTestHarness(overrides?: {
  primaryFailures?: number;
  primaryPermanent?: boolean;
  secondaryPermanent?: boolean;
  primaryLatencyMs?: number;
  dailyBudgetUsd?: number;
  cbThreshold?: number;
  cbResetMs?: number;
  rateLimitMax?: number;
}) {
  const config = loadConfig({
    NODE_ENV: "test",
    CORS_ALLOWED_ORIGINS: "http://localhost:3000",
    CB_FAILURE_THRESHOLD: String(overrides?.cbThreshold ?? 3),
    CB_RESET_TIMEOUT_MS: String(overrides?.cbResetMs ?? 500),
    PROVIDER_MAX_RETRIES: "1",
    SEMANTIC_CACHE_THRESHOLD: "0.75",
    DEFAULT_TENANT_DAILY_BUDGET_USD: String(overrides?.dailyBudgetUsd ?? 5.0),
  });

  const primary = new SimulatedProvider("anthropic", "claude-sonnet-4", {
    baseLatencyMs: overrides?.primaryLatencyMs ?? 15,
    jitterMs: 0,
    transientFailureRate: 0,
    permanentFailureRate: 0,
    forceTransientFailuresRemaining: overrides?.primaryFailures ?? 0,
    forcePermanentFailure: overrides?.primaryPermanent ?? false,
  });

  const secondary = new SimulatedProvider("openai", "gpt-4o-mini", {
    baseLatencyMs: 10,
    jitterMs: 0,
    transientFailureRate: 0,
    permanentFailureRate: 0,
    forcePermanentFailure: overrides?.secondaryPermanent ?? false,
  });

  const metrics = new GatewayMetrics();
  const cache = new MemoryCacheStore(200);
  const budget = new BudgetManager(
    config.DEFAULT_TENANT_DAILY_BUDGET_USD,
    config.MAX_REQUEST_ESTIMATED_COST_USD
  );
  const rateLimiter = new SlidingWindowRateLimiter(overrides?.rateLimitMax ?? 500, 60_000);
  const gateway = new LLMGatewayService(config, [primary, secondary], cache, budget, rateLimiter, metrics);
  const queue = new AsyncJobQueue((req) => gateway.complete(req), metrics, {
    concurrency: 2,
    maxAttempts: 2,
    baseBackoffMs: 10,
  });

  const app = createApp({ config, gateway, queue });
  return { app, gateway, queue, primary, secondary, budget };
}

describe("LLM Reliability Gateway", () => {
  it("serves L1 exact cache hits with zero upstream cost and isolates tenants strictly", async () => {
    const { app, primary } = createTestHarness();

    const first = await request(app).post("/v1/completions").send({
      tenantId: "acme",
      prompt: "Explain PostgreSQL advisory locks in one sentence.",
    });
    expect(first.status).toBe(200);
    expect(first.body.cache.tier).toBe("miss");
    expect(first.body.usage.actualCostUsd).toBeGreaterThan(0);
    expect(primary.callCount).toBe(1);

    // Identical prompt normalized (extra spaces / casing) hits L1 exact cache
    const second = await request(app).post("/v1/completions").send({
      tenantId: "acme",
      prompt: "  explain   postgresql advisory locks in one sentence.  ",
    });
    expect(second.status).toBe(200);
    expect(second.body.cache.tier).toBe("exact");
    expect(second.body.usage.actualCostUsd).toBe(0);
    expect(second.body.usage.savedCostUsd).toBeGreaterThan(0);
    expect(primary.callCount).toBe(1);

    // Different tenant MUST NOT read acme's cached entry
    const otherTenant = await request(app).post("/v1/completions").send({
      tenantId: "globex",
      prompt: "Explain PostgreSQL advisory locks in one sentence.",
    });
    expect(otherTenant.status).toBe(200);
    expect(otherTenant.body.cache.tier).toBe("miss");
    expect(primary.callCount).toBe(2);
  });

  it("serves L2 semantic cache hits for paraphrased deterministic queries and skips L2 when temperature > 0", async () => {
    const { app, primary } = createTestHarness();

    const r1 = await request(app).post("/v1/completions").send({
      tenantId: "acme",
      prompt: "How do I reset my billing account password?",
      temperature: 0,
    });
    expect(r1.status).toBe(200);
    expect(r1.body.cache.tier).toBe("miss");
    expect(primary.callCount).toBe(1);

    // Paraphrased question hits L2 semantic cache
    const r2 = await request(app).post("/v1/completions").send({
      tenantId: "acme",
      prompt: "How can I reset my billing account password please?",
      temperature: 0,
    });
    expect(r2.status).toBe(200);
    expect(r2.body.cache.tier).toBe("semantic");
    expect(r2.body.cache.similarity).toBeGreaterThanOrEqual(0.75);
    expect(primary.callCount).toBe(1);

    // Non-deterministic temperature > 0 must bypass L2 semantic cache
    const r3 = await request(app).post("/v1/completions").send({
      tenantId: "acme",
      prompt: "How can I reset my billing account password please?",
      temperature: 0.7,
    });
    expect(r3.status).toBe(200);
    expect(r3.body.cache.tier).toBe("miss");
    expect(primary.callCount).toBe(2);
  });

  it("prevents false-positive L2 semantic cache collisions across distinct numeric IDs", async () => {
    const { app, primary } = createTestHarness();

    const inv1 = await request(app).post("/v1/completions").send({
      tenantId: "acme",
      prompt: "Summarize refund status for invoice 1001 in billing portal.",
      temperature: 0,
    });
    expect(inv1.status).toBe(200);
    expect(inv1.body.cache.tier).toBe("miss");
    expect(primary.callCount).toBe(1);

    // Same sentence structure but different invoice number MUST miss cache
    const inv2 = await request(app).post("/v1/completions").send({
      tenantId: "acme",
      prompt: "Summarize refund status for invoice 1002 in billing portal.",
      temperature: 0,
    });
    expect(inv2.status).toBe(200);
    expect(inv2.body.cache.tier).toBe("miss");
    expect(primary.callCount).toBe(2);
  });

  it("enforces per-tenant sliding-window rate limits with HTTP 429", async () => {
    const { app } = createTestHarness({ rateLimitMax: 2 });

    expect((await request(app).post("/v1/completions").send({ tenantId: "rl", prompt: "Req 1" })).status).toBe(200);
    expect((await request(app).post("/v1/completions").send({ tenantId: "rl", prompt: "Req 2" })).status).toBe(200);
    const limited = await request(app).post("/v1/completions").send({ tenantId: "rl", prompt: "Req 3" });
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe("RATE_LIMIT_EXCEEDED");
  });

  it("recovers circuit breaker from OPEN -> HALF_OPEN -> CLOSED after cooldown", async () => {
    const { app, primary } = createTestHarness({
      primaryFailures: 2,
      cbThreshold: 2,
      cbResetMs: 500,
    });

    // Trigger circuit OPEN + fallback
    const failedPrimary = await request(app).post("/v1/completions").send({
      tenantId: "cb",
      prompt: "Trigger circuit open",
    });
    expect(failedPrimary.status).toBe(200);
    expect(failedPrimary.body.provider).toBe("openai");

    // Wait past cooldown so circuit probes primary in HALF_OPEN and recovers to CLOSED
    await new Promise((r) => setTimeout(r, 550));
    const recovered = await request(app).post("/v1/completions").send({
      tenantId: "cb",
      prompt: "Probe after cooldown window",
    });
    expect(recovered.status).toBe(200);
    expect(recovered.body.provider).toBe("anthropic");
    expect(primary.callCount).toBeGreaterThanOrEqual(3);
  });

  it("coalesces concurrent identical cache misses via single-flight into exactly 1 upstream call", async () => {
    const { app, primary } = createTestHarness({ primaryLatencyMs: 60 });

    const payload = {
      tenantId: "acme",
      prompt: "Summarize transactional outbox delivery guarantees.",
    };

    const responses = await Promise.all(
      Array.from({ length: 12 }, () => request(app).post("/v1/completions").send(payload))
    );

    expect(responses.every((r) => r.status === 200)).toBe(true);
    expect(primary.callCount).toBe(1);

    const tiers = responses.map((r) => r.body.cache.tier);
    expect(tiers.filter((t) => t === "miss")).toHaveLength(1);
    expect(tiers.filter((t) => t === "coalesced")).toHaveLength(11);
  });

  it("opens primary circuit breaker on sustained failures and recovers via secondary provider failover", async () => {
    const { app, primary, secondary } = createTestHarness({
      primaryFailures: 10,
      cbThreshold: 2,
      cbResetMs: 5000,
    });

    const first = await request(app).post("/v1/completions").send({
      tenantId: "acme",
      prompt: "Prompt triggering failover 1",
    });
    expect(first.status).toBe(200);
    expect(first.body.provider).toBe("openai");
    expect(first.body.resilience.fallbackUsed).toBe(true);
    expect(secondary.callCount).toBe(1);

    const statsAfterFirst = await request(app).get("/v1/stats");
    const anthropicCircuit = statsAfterFirst.body.circuits.find(
      (c: { provider: string }) => c.provider === "anthropic"
    );
    expect(anthropicCircuit.state).toBe("OPEN");

    const callsBeforeOpen = primary.callCount;
    // Next call while OPEN must bypass primary immediately and hit secondary
    const second = await request(app).post("/v1/completions").send({
      tenantId: "acme",
      prompt: "Prompt while primary circuit is open",
    });
    expect(second.status).toBe(200);
    expect(second.body.provider).toBe("openai");
    expect(primary.callCount).toBe(callsBeforeOpen);
    expect(secondary.callCount).toBe(2);
  });

  it("enforces atomic pre-flight budget cap and releases reservation when all providers fail", async () => {
    const { app, primary } = createTestHarness({ dailyBudgetUsd: 0.005 });

    // Request with maxTokens=256 estimates ~$0.0038 -> succeeds
    const ok = await request(app).post("/v1/completions").send({
      tenantId: "tiny",
      prompt: "First cheap prompt",
      maxTokens: 256,
    });
    expect(ok.status).toBe(200);
    expect(primary.callCount).toBe(1);

    // Lower cap below worst-case estimate -> blocked pre-flight with HTTP 402
    await request(app).put("/v1/budgets/tiny").send({ dailyLimitUsd: 0.001 });
    const blocked = await request(app).post("/v1/completions").send({
      tenantId: "tiny",
      prompt: "Second prompt exceeding daily cap",
      maxTokens: 256,
    });
    expect(blocked.status).toBe(402);
    expect(blocked.body.error.code).toBe("BUDGET_EXCEEDED");
    expect(primary.callCount).toBe(1);

    // Verify reservation rollback when all providers fail
    const failing = createTestHarness({
      primaryPermanent: true,
      secondaryPermanent: true,
      dailyBudgetUsd: 1.0,
    });
    const failedRes = await request(failing.app).post("/v1/completions").send({
      tenantId: "rollback-tenant",
      prompt: "This will fail on all providers",
    });
    expect(failedRes.status).toBe(503);
    const snap = failing.budget.getSnapshot("rollback-tenant");
    expect(snap.reservedUsd).toBe(0);
    expect(snap.spentUsd).toBe(0);
  });

  it("deduplicates async jobs by Idempotency-Key, routes permanent failures to DLQ, and supports DLQ replay", async () => {
    const { app, queue, primary, secondary } = createTestHarness({
      primaryPermanent: true,
      secondaryPermanent: true,
    });

    const jobPayload = { tenantId: "batch", prompt: "Generate incident postmortem summary" };
    const submit1 = await request(app)
      .post("/v1/jobs")
      .set("Idempotency-Key", "job-idem-001")
      .send(jobPayload);
    expect(submit1.status).toBe(202);
    expect(submit1.body.deduplicated).toBe(false);

    // Duplicate Idempotency-Key returns same jobId without double-queuing
    const submit2 = await request(app)
      .post("/v1/jobs")
      .set("Idempotency-Key", "job-idem-001")
      .send(jobPayload);
    expect(submit2.status).toBe(200);
    expect(submit2.body.deduplicated).toBe(true);
    expect(submit2.body.job.jobId).toBe(submit1.body.job.jobId);

    await queue.waitForIdle();
    const dlqBefore = await request(app).get("/v1/dlq");
    expect(dlqBefore.body.items).toHaveLength(1);
    expect(dlqBefore.body.items[0].status).toBe("dlq");

    // Heal provider and replay from DLQ
    primary.faults.forcePermanentFailure = false;
    secondary.faults.forcePermanentFailure = false;

    const replay = await request(app).post(`/v1/dlq/${submit1.body.job.jobId}/replay`);
    expect(replay.status).toBe(202);
    await queue.waitForIdle();

    const completed = await request(app).get(`/v1/jobs/${submit1.body.job.jobId}`);
    expect(completed.body.status).toBe("completed");
    expect(completed.body.result.content).toContain("Verified answer");

    const dlqAfter = await request(app).get("/v1/dlq");
    expect(dlqAfter.body.items).toHaveLength(0);
  });

  it("exposes Prometheus metrics and rejects malformed payloads and disallowed CORS origins", async () => {
    const { app } = createTestHarness();

    const bad = await request(app).post("/v1/completions").send({ tenantId: "", prompt: "" });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe("VALIDATION_ERROR");

    const badCors = await request(app)
      .get("/health")
      .set("Origin", "https://evil.example.com");
    expect(badCors.status).toBe(403);

    await request(app).post("/v1/completions").send({
      tenantId: "obs",
      prompt: "Check Prometheus metrics output",
    });

    const metricsRes = await request(app).get("/metrics");
    expect(metricsRes.status).toBe(200);
    expect(metricsRes.text).toContain("llm_gateway_requests_total");
    expect(metricsRes.text).toContain("llm_gateway_request_latency_ms");
    expect(metricsRes.text).toContain("llm_gateway_cost_usd_total");
  });
});
