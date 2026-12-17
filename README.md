# LLM Reliability Gateway

Production-grade **TypeScript / Node.js 24** LLM gateway and bounded async worker designed around explicit reliability invariants: two-tier caching (exact + tenant-scoped semantic with numeric-entity collision protection), single-flight thundering-herd coalescing, per-provider circuit-breaker failover, atomic pre-flight budget reservations, idempotent async job execution with Dead-Letter Queue (DLQ) replay, and Prometheus observability.

## Architecture

```mermaid
flowchart LR
    Client["Client / Caller"] -->|"POST /v1/completions or /v1/jobs"| API["Express API + Zod + Helmet + CORS"]
    API --> RL["Per-Tenant Sliding-Window Rate Limiter"]
    RL --> L1["L1 Exact Cache (SHA-256 canonical key)"]
    L1 -->|miss| L2["L2 Semantic Cache (tenant + model + numeric-ID guard)"]
    L2 -->|miss| SF["Single-Flight Coalescer (1 upstream call / burst)"]
    SF --> BM["Atomic Pre-Flight Budget Reservation"]
    BM --> CB1["Primary: Anthropic + Circuit Breaker + Jittered Retry"]
    CB1 -->|"429 / 5xx / OPEN"| CB2["Fallback: OpenAI + Circuit Breaker"]
    CB1 & CB2 -->|"settle actual spend / release on fail"| BM
    API -->|"POST /v1/jobs (Idempotency-Key)"| Q["Bounded Async Worker Queue"]
    Q -->|"permanent / exhausted"| DLQ["Dead-Letter Queue + Replay API"]
    API --> Metrics["Prometheus /metrics + Pino JSON Logs"]
```

## Production Failure Modes Addressed

| Failure Mode | Mechanism | Verification |
|---|---|---|
| Repeated identical prompts burning tokens | **L1 Exact Cache** (`SHA-256` over normalized prompt + tenant + model + system prompt + sampling params) with Redis/Memory adapters | `tests/gateway.test.ts` (cross-tenant isolation verified) |
| Paraphrased prompts missing exact cache, or numeric-ID collisions causing wrong answers | **L2 Semantic Cache** (L2-normalized unigram/bigram/subword cosine similarity, `temperature === 0` only) + **strict numeric-signature guard** (`invoice 1001` never hits `invoice 1002`) | `tests/gateway.test.ts` |
| Concurrent burst of identical cache misses (thundering herd) | **Single-flight request coalescing** collapses concurrent identical misses into exactly **1** upstream provider call | `tests/gateway.test.ts` (12 concurrent misses -> 1 upstream call) |
| Upstream LLM `429`/`5xx`/timeout outages | **Per-provider Circuit Breaker** (`CLOSED -> OPEN -> HALF_OPEN`), bounded jittered retries on transient errors only (never retries 4xx), automatic **Anthropic -> OpenAI failover** | `tests/gateway.test.ts` + chaos benchmark |
| Runaway tenant LLM spend | **Atomic pre-flight budget reservation** (worst-case estimate reserved synchronously before HTTP call, reconciled to actual tokens on success, fully released on failure, hard HTTP `402`) | `tests/gateway.test.ts` |
| Duplicate batch submissions & poison messages | **Async Job Queue** with mandatory `Idempotency-Key` deduplication, exponential retry backoff, and **DLQ inspection + `/replay`** | `tests/gateway.test.ts` |

## Measured HTTP Load & Chaos Benchmark

Reproducible via `npm run benchmark` against the live local Express server (`127.0.0.1`) using **1,000 concurrent HTTP requests** across **25 workers**, **20% injected transient faults (429/503)** on the primary provider, and realistic mixed traffic (40% exact repeats, 15% paraphrases, 10% concurrent thundering-herd bursts, 35% unique numeric-ID tickets):

| Metric | Measured Result |
|---|---:|
| Total HTTP Requests | 1,000 (25 concurrent workers) |
| HTTP Errors (valid traffic within budget) | **0 (0.0%)** |
| Throughput | **501.0 req/s** (`1,996 ms` total) |
| Combined Cache + Single-Flight Hit Rate | **58.7%** (`435` exact, `135` semantic, `17` coalesced) |
| Upstream Provider Calls | 413 / 1,000 |
| Primary Outages Recovered via Fallback | **14** |
| Cached / Coalesced Latency (`p50` / `p95`) | **5.64 ms** / **25.67 ms** |
| Uncached Upstream Miss Latency (`p50` / `p95`) | 81.55 ms / 188.80 ms (**14.5x median speedup**) |
| Estimated Token Spend Saved | **58.6%** (`$0.6008` saved vs `$1.0252` baseline) |

Full JSON & Markdown artifacts: [`benchmarks/results.json`](benchmarks/results.json) · [`benchmarks/RESULTS.md`](benchmarks/RESULTS.md).

> **Scope boundary:** The benchmark uses the built-in deterministic fault-injectable provider simulator (55 ms primary / 35 ms secondary base latency, 20% injected primary faults) to verify gateway overhead, coalescing, caching, and failover reproducibly without incurring paid API spend. Set `PROVIDER_MODE=live` with `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` to route live traffic.

## Quick Start

```bash
npm ci
npm run typecheck
npm test
npm run build
npm run benchmark
```

Run with full PostgreSQL 16 + Redis 7 stack via Docker Compose:

```bash
cp .env.example .env
# Set POSTGRES_PASSWORD in .env
docker compose up -d --build
curl http://127.0.0.1:3000/health
curl http://127.0.0.1:3000/metrics
```

## HTTP API

- `GET /health` — liveness probe
- `GET /ready` — readiness probe (`503` if all provider circuits are `OPEN`)
- `GET /metrics` — Prometheus exposition format (`prom-client`)
- `GET /v1/stats` — runtime counters, cost savings, circuit breaker states, DLQ count
- `POST /v1/completions` — resilient cached LLM completion
- `GET /v1/budgets/:tenantId`, `PUT /v1/budgets/:tenantId` — tenant daily USD cap inspection & update
- `POST /v1/jobs` (`Idempotency-Key` header required), `GET /v1/jobs/:jobId` — idempotent async worker queue
- `GET /v1/dlq`, `POST /v1/dlq/:jobId/replay` — Dead-Letter Queue inspection & replay
