import cors from "cors";
import express, { type NextFunction, type Request, type Response } from "express";
import helmet from "helmet";
import pino from "pino";
import { z, ZodError } from "zod";
import type { AppConfig } from "./config.js";
import { GatewayError } from "./errors.js";
import type { LLMGatewayService } from "./gateway/service.js";
import type { AsyncJobQueue } from "./queue/jobQueue.js";
import { completionRequestSchema } from "./types.js";

const updateBudgetSchema = z.object({
  dailyLimitUsd: z.number().min(0).max(100000),
});

export interface AppDependencies {
  config: AppConfig;
  gateway: LLMGatewayService;
  queue: AsyncJobQueue;
  logger?: pino.Logger;
}

export function createApp(deps: AppDependencies): express.Express {
  const { config, gateway, queue } = deps;
  const logger =
    deps.logger ??
    pino({
      level: config.NODE_ENV === "test" ? "silent" : config.LOG_LEVEL,
      redact: ["req.headers.authorization", "req.headers['x-api-key']"],
    });

  const app = express();
  app.disable("x-powered-by");
  app.use(helmet());
  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin || config.corsOrigins.includes(origin)) {
          callback(null, true);
          return;
        }
        callback(new GatewayError(403, "CORS_ORIGIN_FORBIDDEN", "Origin not allowed by CORS policy"));
      },
      credentials: false,
    })
  );
  app.use(express.json({ limit: "256kb" }));

  // Health & readiness probes
  app.get("/health", (_req, res) => {
    res.json({ status: "ok", mode: config.PROVIDER_MODE, storage: config.STORAGE_MODE });
  });

  app.get("/ready", (_req, res) => {
    const stats = gateway.getStats();
    const allOpen = stats.circuits.every((c) => c.state === "OPEN");
    res.status(allOpen ? 503 : 200).json({
      ready: !allOpen,
      circuits: stats.circuits,
    });
  });

  // Prometheus metrics exposition
  app.get("/metrics", async (_req, res, next) => {
    try {
      res.setHeader("Content-Type", gateway.metrics.registry.contentType);
      res.send(await gateway.metrics.registry.metrics());
    } catch (err) {
      next(err);
    }
  });

  // Runtime stats summary
  app.get("/v1/stats", (_req, res) => {
    res.json({
      ...gateway.getStats(),
      dlqCount: queue.listDlq().length,
    });
  });

  // Tenant budget inspection & updates
  app.get("/v1/budgets/:tenantId", (req, res) => {
    res.json(gateway.budget.getSnapshot(req.params.tenantId));
  });

  app.put("/v1/budgets/:tenantId", (req, res, next) => {
    try {
      const { dailyLimitUsd } = updateBudgetSchema.parse(req.body);
      gateway.budget.setTenantLimit(req.params.tenantId, dailyLimitUsd);
      res.json(gateway.budget.getSnapshot(req.params.tenantId));
    } catch (err) {
      next(err);
    }
  });

  // Synchronous LLM completion with two-tier caching, coalescing, budget cap, and failover
  app.post("/v1/completions", async (req, res, next) => {
    try {
      const payload = completionRequestSchema.parse(req.body);
      const result = await gateway.complete(payload);
      logger.info(
        {
          requestId: result.requestId,
          tenantId: result.tenantId,
          provider: result.provider,
          cacheTier: result.cache.tier,
          fallbackUsed: result.resilience.fallbackUsed,
          latencyMs: result.latencyMs,
          costUsd: result.usage.actualCostUsd,
        },
        "completion_served"
      );
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  // Async batch job enqueue with mandatory Idempotency-Key header
  app.post("/v1/jobs", (req, res, next) => {
    try {
      const idempotencyKey = req.header("idempotency-key")?.trim();
      if (!idempotencyKey || idempotencyKey.length < 4 || idempotencyKey.length > 128) {
        throw new GatewayError(
          400,
          "INVALID_IDEMPOTENCY_KEY",
          "Header 'Idempotency-Key' (4..128 chars) is required for async job submission"
        );
      }
      const payload = completionRequestSchema.parse(req.body);
      const { job, deduplicated } = queue.enqueue(payload, idempotencyKey);
      res.status(deduplicated ? 200 : 202).json({ deduplicated, job });
    } catch (err) {
      next(err);
    }
  });

  app.get("/v1/jobs/:jobId", (req, res, next) => {
    const job = queue.getJob(req.params.jobId);
    if (!job) {
      next(new GatewayError(404, "JOB_NOT_FOUND", `Job '${req.params.jobId}' not found`));
      return;
    }
    res.json(job);
  });

  // Dead-Letter Queue inspection & replay
  app.get("/v1/dlq", (req, res) => {
    const tenantId = typeof req.query.tenantId === "string" ? req.query.tenantId : undefined;
    res.json({ items: queue.listDlq(tenantId) });
  });

  app.post("/v1/dlq/:jobId/replay", (req, res, next) => {
    try {
      const replayed = queue.replayDlqJob(req.params.jobId);
      res.status(202).json({ replayed: true, job: replayed });
    } catch (err) {
      next(err);
    }
  });

  // Centralized error boundary
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ZodError) {
      res.status(400).json({
        error: {
          code: "VALIDATION_ERROR",
          message: "Request payload failed schema validation",
          issues: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
        },
      });
      return;
    }

    if (err instanceof GatewayError) {
      res.status(err.statusCode).json({
        error: {
          code: err.code,
          message: err.message,
          details: err.details,
        },
      });
      return;
    }

    logger.error({ err }, "unhandled_gateway_error");
    res.status(500).json({
      error: {
        code: "INTERNAL_SERVER_ERROR",
        message: "Unexpected internal error",
      },
    });
  });

  return app;
}
