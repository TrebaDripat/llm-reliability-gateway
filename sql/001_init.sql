-- Persistent ledger for LLM usage, budget accounting, and idempotency keys (PostgreSQL 16)

CREATE TABLE IF NOT EXISTS llm_usage_ledger (
  id BIGSERIAL PRIMARY KEY,
  request_id UUID NOT NULL,
  tenant_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  cache_tier TEXT NOT NULL CHECK (cache_tier IN ('exact', 'semantic', 'coalesced', 'miss')),
  input_tokens INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  estimated_cost_usd NUMERIC(12, 6) NOT NULL DEFAULT 0,
  actual_cost_usd NUMERIC(12, 6) NOT NULL DEFAULT 0,
  saved_cost_usd NUMERIC(12, 6) NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL CHECK (latency_ms >= 0),
  fallback_used BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_llm_usage_tenant_day
  ON llm_usage_ledger (tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS llm_tenant_budgets (
  tenant_id TEXT NOT NULL,
  budget_day DATE NOT NULL,
  daily_limit_usd NUMERIC(12, 6) NOT NULL CHECK (daily_limit_usd >= 0),
  reserved_usd NUMERIC(12, 6) NOT NULL DEFAULT 0 CHECK (reserved_usd >= 0),
  spent_usd NUMERIC(12, 6) NOT NULL DEFAULT 0 CHECK (spent_usd >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, budget_day)
);

CREATE TABLE IF NOT EXISTS llm_async_jobs (
  job_id UUID PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'processing', 'completed', 'dlq')),
  attempts INTEGER NOT NULL DEFAULT 0,
  payload JSONB NOT NULL,
  result JSONB,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, idempotency_key)
);
