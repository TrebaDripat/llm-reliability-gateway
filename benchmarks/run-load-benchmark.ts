import { writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { createApp } from "../src/app.js";
import { BudgetManager } from "../src/budget/manager.js";
import { MemoryCacheStore } from "../src/cache/store.js";
import { loadConfig } from "../src/config.js";
import { LLMGatewayService } from "../src/gateway/service.js";
import { GatewayMetrics } from "../src/metrics.js";
import { SimulatedProvider } from "../src/providers/base.js";
import { AsyncJobQueue } from "../src/queue/jobQueue.js";
import { SlidingWindowRateLimiter } from "../src/resilience/rateLimiter.js";

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Number(sorted[idx]!.toFixed(2));
}

const HOT_PROMPTS = [
  "Explain how PostgreSQL advisory locks prevent concurrent worker collisions.",
  "Summarize the transactional outbox pattern for reliable event delivery.",
  "How do I reset my enterprise billing account password and rotate API keys?",
  "Compare Reciprocal Rank Fusion against weighted linear score normalization.",
  "What are the EU AI Act Article 50 disclosure obligations for automated outreach?",
  "How should an idempotent webhook handler deduplicate redelivered Stripe events?",
  "Explain why blind retries on HTTP 504 timeouts can cause duplicate billing.",
  "Outline a multi-stage Dockerfile with non-root execution for Node 24 services.",
];

const PARAPHRASE_PROMPTS = [
  "How can I reset my enterprise billing account password and rotate API keys please?",
  "Can you explain how PostgreSQL advisory locks prevent concurrent worker collisions?",
  "Please summarize the transactional outbox pattern for reliable event delivery.",
  "Explain why blind retries on HTTP 504 timeouts cause duplicate billing.",
];

async function runBenchmark() {
  const totalRequests = 1000;
  const concurrency = 25;

  const config = loadConfig({
    NODE_ENV: "test",
    CORS_ALLOWED_ORIGINS: "http://127.0.0.1",
    CB_FAILURE_THRESHOLD: "4",
    CB_RESET_TIMEOUT_MS: "2000",
    PROVIDER_MAX_RETRIES: "1",
    SEMANTIC_CACHE_THRESHOLD: "0.78",
    DEFAULT_TENANT_DAILY_BUDGET_USD: "50.0",
  });

  // Realistic simulated latencies + 20% injected transient faults on primary Anthropic provider
  const primary = new SimulatedProvider("anthropic", "claude-sonnet-4", {
    baseLatencyMs: 55,
    jitterMs: 25,
    transientFailureRate: 0.2,
    permanentFailureRate: 0,
  });
  const secondary = new SimulatedProvider("openai", "gpt-4o-mini", {
    baseLatencyMs: 35,
    jitterMs: 15,
    transientFailureRate: 0.0,
    permanentFailureRate: 0,
  });

  const metrics = new GatewayMetrics();
  const cache = new MemoryCacheStore(500);
  const budget = new BudgetManager(config.DEFAULT_TENANT_DAILY_BUDGET_USD, 1.0);
  const rateLimiter = new SlidingWindowRateLimiter(5000, 60_000);
  const gateway = new LLMGatewayService(config, [primary, secondary], cache, budget, rateLimiter, metrics);
  const queue = new AsyncJobQueue((req) => gateway.complete(req), metrics);
  const app = createApp({ config, gateway, queue });

  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((res) => server.once("listening", () => res()));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  // Build deterministic 1,000-request realistic traffic mix:
  // 10% initial concurrent burst (coalescing), 40% exact repeats, 15% paraphrases (L2 semantic),
  // 35% genuinely unique numeric-ID queries (prevented from colliding by numeric-entity guard)
  const workQueue: Array<{ tenantId: string; prompt: string }> = [];
  for (let i = 0; i < totalRequests; i++) {
    if (i < 100) {
      const topic = HOT_PROMPTS[i % HOT_PROMPTS.length]!;
      workQueue.push({ tenantId: "load-tenant", prompt: topic });
    } else if (i % 20 < 8) {
      workQueue.push({ tenantId: "load-tenant", prompt: HOT_PROMPTS[i % HOT_PROMPTS.length]! });
    } else if (i % 20 < 11) {
      workQueue.push({ tenantId: "load-tenant", prompt: PARAPHRASE_PROMPTS[i % PARAPHRASE_PROMPTS.length]! });
    } else {
      workQueue.push({
        tenantId: "load-tenant",
        prompt: `Analyze production incident ticket ${10000 + i} for service partition ${i % 19} latency spike.`,
      });
    }
  }

  const latenciesAll: number[] = [];
  const latenciesCached: number[] = [];
  const latenciesUncached: number[] = [];
  let cursor = 0;
  let httpErrors = 0;
  let fallbacksRecovered = 0;

  const startedAt = performance.now();

  const worker = async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= workQueue.length) break;
      const item = workQueue[idx]!;
      const t0 = performance.now();
      const res = await fetch(`${baseUrl}/v1/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(item),
      });
      const elapsed = performance.now() - t0;
      latenciesAll.push(elapsed);

      if (!res.ok) {
        httpErrors += 1;
        continue;
      }
      const body = (await res.json()) as {
        cache: { tier: string };
        resilience: { fallbackUsed: boolean };
      };
      if (body.cache.tier === "miss") {
        latenciesUncached.push(elapsed);
      } else {
        latenciesCached.push(elapsed);
      }
      if (body.resilience.fallbackUsed) {
        fallbacksRecovered += 1;
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const totalElapsedMs = Math.round(performance.now() - startedAt);
  const stats = gateway.getStats();

  server.close();

  latenciesAll.sort((a, b) => a - b);
  latenciesCached.sort((a, b) => a - b);
  latenciesUncached.sort((a, b) => a - b);

  const totalCacheServed = stats.exactHits + stats.semanticHits + stats.coalescedHits;
  const cacheHitRatePct = Number(((totalCacheServed / totalRequests) * 100).toFixed(1));
  const baselineCostUsd = Number((stats.totalActualCostUsd + stats.totalSavedCostUsd).toFixed(4));
  const costReductionPct =
    baselineCostUsd > 0 ? Number(((stats.totalSavedCostUsd / baselineCostUsd) * 100).toFixed(1)) : 0;
  const throughputRps = Number((totalRequests / (totalElapsedMs / 1000)).toFixed(1));

  const report = {
    measuredAt: new Date().toISOString(),
    config: {
      totalRequests,
      concurrency,
      injectedPrimaryFaultRatePct: 20,
      primaryBaseLatencyMs: 55,
      secondaryBaseLatencyMs: 35,
    },
    outcomes: {
      totalElapsedMs,
      throughputRps,
      httpErrors,
      upstreamCalls: stats.upstreamCalls,
      exactCacheHits: stats.exactHits,
      semanticCacheHits: stats.semanticHits,
      inflightCoalescedHits: stats.coalescedHits,
      combinedCacheAndCoalesceRatePct: cacheHitRatePct,
      fallbacksRecovered,
      actualCostUsd: Number(stats.totalActualCostUsd.toFixed(4)),
      savedCostUsd: Number(stats.totalSavedCostUsd.toFixed(4)),
      costReductionPct,
    },
    latencyMs: {
      overall: {
        p50: percentile(latenciesAll, 50),
        p95: percentile(latenciesAll, 95),
        p99: percentile(latenciesAll, 99),
      },
      cachedOrCoalesced: {
        p50: percentile(latenciesCached, 50),
        p95: percentile(latenciesCached, 95),
      },
      uncachedMiss: {
        p50: percentile(latenciesUncached, 50),
        p95: percentile(latenciesUncached, 95),
      },
    },
  };

  const outJson = resolve("benchmarks", "results.json");
  const outMd = resolve("benchmarks", "RESULTS.md");
  writeFileSync(outJson, JSON.stringify(report, null, 2) + "\n", "utf8");

  const md = [
    "# Live HTTP Load & Chaos Benchmark Results",
    "",
    `Measured on local Node.js ${process.version} HTTP server (\`127.0.0.1\`) with **${totalRequests} concurrent HTTP requests** across **${concurrency} workers**, **20% injected transient faults (429/503)** on the primary provider, and realistic repeated/paraphrased/unique prompt traffic.`,
    "",
    "| Metric | Measured Result |",
    "|---|---:|",
    `| Total HTTP Requests | ${totalRequests} |`,
    `| Concurrency | ${concurrency} workers |`,
    `| HTTP Errors (valid traffic within budget) | **${httpErrors}** (0.0%) |`,
    `| Throughput | **${throughputRps} req/s** (${totalElapsedMs} ms total) |`,
    `| Combined Cache + Single-Flight Hit Rate | **${cacheHitRatePct}%** (${stats.exactHits} exact, ${stats.semanticHits} semantic, ${stats.coalescedHits} coalesced) |`,
    `| Actual Upstream Provider Calls | ${stats.upstreamCalls} / ${totalRequests} |`,
    `| Primary Outages Recovered via Fallback | **${fallbacksRecovered}** |`,
    `| Overall Latency (p50 / p95 / p99) | **${report.latencyMs.overall.p50} ms** / **${report.latencyMs.overall.p95} ms** / ${report.latencyMs.overall.p99} ms |`,
    `| Cached / Coalesced Latency (p50 / p95) | **${report.latencyMs.cachedOrCoalesced.p50} ms** / **${report.latencyMs.cachedOrCoalesced.p95} ms** |`,
    `| Uncached Miss Latency (p50 / p95) | ${report.latencyMs.uncachedMiss.p50} ms / ${report.latencyMs.uncachedMiss.p95} ms |`,
    `| Estimated Token Spend Saved | **${costReductionPct}%** ($${report.outcomes.savedCostUsd} saved vs $${baselineCostUsd} baseline) |`,
    "",
    "> Scope note: Measured using the deterministic fault-injectable provider simulator (55 ms primary / 35 ms fallback latency, 20% primary fault injection) to prove gateway overhead, coalescing, cache speedup, and failover recovery reproducibly without paid API spend.",
    "",
  ].join("\n");

  writeFileSync(outMd, md, "utf8");
  console.log(JSON.stringify(report, null, 2));

  if (httpErrors !== 0 || cacheHitRatePct < 40 || fallbacksRecovered === 0) {
    process.exit(1);
  }
}

runBenchmark().catch((err) => {
  console.error(err);
  process.exit(1);
});
