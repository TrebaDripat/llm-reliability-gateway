import { z } from "zod";

const envSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  CORS_ALLOWED_ORIGINS: z.string().default("http://localhost:3000"),
  STORAGE_MODE: z.enum(["memory", "redis-pg"]).default("memory"),
  REDIS_URL: z.string().default("redis://localhost:6379"),
  DATABASE_URL: z.string().default("postgresql://gateway:gateway_change_me@localhost:5432/llm_gateway"),
  EXACT_CACHE_TTL_SECONDS: z.coerce.number().int().positive().default(3600),
  SEMANTIC_CACHE_TTL_SECONDS: z.coerce.number().int().positive().default(1800),
  SEMANTIC_CACHE_THRESHOLD: z.coerce.number().min(0.5).max(0.999).default(0.88),
  SEMANTIC_CACHE_MAX_ITEMS_PER_TENANT: z.coerce.number().int().min(10).max(10000).default(500),
  DEFAULT_TENANT_DAILY_BUDGET_USD: z.coerce.number().positive().default(10.0),
  MAX_REQUEST_ESTIMATED_COST_USD: z.coerce.number().positive().default(0.5),
  CB_FAILURE_THRESHOLD: z.coerce.number().int().min(1).default(4),
  CB_RESET_TIMEOUT_MS: z.coerce.number().int().min(500).default(15000),
  PROVIDER_TIMEOUT_MS: z.coerce.number().int().min(100).default(15000),
  PROVIDER_MAX_RETRIES: z.coerce.number().int().min(0).max(5).default(2),
  PROVIDER_MODE: z.enum(["simulated", "live"]).default("simulated"),
  ANTHROPIC_API_KEY: z.string().optional().default(""),
  OPENAI_API_KEY: z.string().optional().default(""),
  ANTHROPIC_MODEL: z.string().default("claude-sonnet-4-20250514"),
  OPENAI_MODEL: z.string().default("gpt-4o-mini"),
});

export type AppConfig = z.infer<typeof envSchema> & {
  corsOrigins: string[];
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.parse(env);
  const corsOrigins = parsed.CORS_ALLOWED_ORIGINS.split(",")
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0 && origin !== "*");

  if (corsOrigins.length === 0) {
    throw new Error("CORS_ALLOWED_ORIGINS must specify at least one explicit origin (wildcard '*' is forbidden)");
  }

  return {
    ...parsed,
    corsOrigins,
  };
}
