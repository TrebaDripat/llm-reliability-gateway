# Live HTTP Load & Chaos Benchmark Results

Measured on local Node.js v26.8.1 HTTP server (`127.0.0.1`) with **1000 concurrent HTTP requests** across **25 workers**, **20% injected transient faults (429/503)** on the primary provider, and realistic repeated/paraphrased/unique prompt traffic.

| Metric | Measured Result |
|---|---:|
| Total HTTP Requests | 1000 |
| Concurrency | 25 workers |
| HTTP Errors (valid traffic within budget) | **0** (0.0%) |
| Throughput | **501 req/s** (1996 ms total) |
| Combined Cache + Single-Flight Hit Rate | **58.7%** (435 exact, 135 semantic, 17 coalesced) |
| Actual Upstream Provider Calls | 413 / 1000 |
| Primary Outages Recovered via Fallback | **14** |
| Overall Latency (p50 / p95 / p99) | **17.56 ms** / **163.51 ms** / 207.73 ms |
| Cached / Coalesced Latency (p50 / p95) | **5.64 ms** / **25.67 ms** |
| Uncached Miss Latency (p50 / p95) | 81.55 ms / 188.8 ms |
| Estimated Token Spend Saved | **58.6%** ($0.6008 saved vs $1.0252 baseline) |

> Scope note: Measured using the deterministic fault-injectable provider simulator (55 ms primary / 35 ms fallback latency, 20% primary fault injection) to prove gateway overhead, coalescing, cache speedup, and failover recovery reproducibly without paid API spend.
