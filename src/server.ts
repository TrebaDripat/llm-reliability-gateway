import "dotenv/config";
import { Redis } from "ioredis";
import pino from "pino";
import { createApp } from "./app.js";
import { BudgetManager } from "./budget/manager.js";
import { MemoryCacheStore, RedisCacheStore, type CacheStore } from "./cache/store.js";
import { loadConfig } from "./config.js";
import { LLMGatewayService } from "./gateway/service.js";
import { GatewayMetrics } from "./metrics.js";
import {
  AnthropicLiveProvider,
  OpenAILiveProvider,
  SimulatedProvider,
  type LLMProvider,
} from "./providers/base.js";
import { AsyncJobQueue } from "./queue/jobQueue.js";
import { SlidingWindowRateLimiter } from "./resilience/rateLimiter.js";

function bootstrap(): void {
  const config = loadConfig();
  const logger = pino({ level: config.LOG_LEVEL });
  const metrics = new GatewayMetrics();

  let redisClient: Redis | null = null;
  let cache: CacheStore;

  if (config.STORAGE_MODE === "redis-pg") {
    redisClient = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 3 });
    cache = new RedisCacheStore(redisClient, config.SEMANTIC_CACHE_MAX_ITEMS_PER_TENANT);
  } else {
    cache = new MemoryCacheStore(config.SEMANTIC_CACHE_MAX_ITEMS_PER_TENANT);
  }

  const providers: LLMProvider[] =
    config.PROVIDER_MODE === "live"
      ? [
          new AnthropicLiveProvider(config.ANTHROPIC_API_KEY, config.ANTHROPIC_MODEL),
          new OpenAILiveProvider(config.OPENAI_API_KEY, config.OPENAI_MODEL),
        ]
      : [
          new SimulatedProvider("anthropic", config.ANTHROPIC_MODEL, {
            baseLatencyMs: 65,
            jitterMs: 25,
            transientFailureRate: 0.05,
            permanentFailureRate: 0,
          }),
          new SimulatedProvider("openai", config.OPENAI_MODEL, {
            baseLatencyMs: 45,
            jitterMs: 20,
            transientFailureRate: 0.01,
            permanentFailureRate: 0,
          }),
        ];

  const budget = new BudgetManager(
    config.DEFAULT_TENANT_DAILY_BUDGET_USD,
    config.MAX_REQUEST_ESTIMATED_COST_USD
  );
  const rateLimiter = new SlidingWindowRateLimiter(300, 60_000);
  const gateway = new LLMGatewayService(config, providers, cache, budget, rateLimiter, metrics);
  const queue = new AsyncJobQueue((req) => gateway.complete(req), metrics);

  const app = createApp({ config, gateway, queue, logger });
  const server = app.listen(config.PORT, "0.0.0.0", () => {
    logger.info(
      { port: config.PORT, mode: config.PROVIDER_MODE, storage: config.STORAGE_MODE },
      "llm_reliability_gateway_started"
    );
  });

  const shutdown = (signal: string) => {
    logger.info({ signal }, "shutting_down");
    server.close(async () => {
      if (redisClient) {
        await redisClient.quit();
      }
      process.exit(0);
    });
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

bootstrap();
