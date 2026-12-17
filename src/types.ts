import { z } from "zod";

export type ProviderName = "anthropic" | "openai";
export type CacheTier = "exact" | "semantic" | "coalesced" | "miss";
export type CircuitState = "CLOSED" | "OPEN" | "HALF_OPEN";

export const completionRequestSchema = z.object({
  tenantId: z.string().trim().min(1).max(64).regex(/^[a-zA-Z0-9_-]+$/),
  prompt: z.string().trim().min(1).max(16000),
  systemPrompt: z.string().trim().max(4000).optional().default("You are a concise technical assistant."),
  model: z.string().trim().min(1).max(80).optional().default("default"),
  temperature: z.number().min(0).max(1).optional().default(0),
  maxTokens: z.number().int().min(16).max(4096).optional().default(256),
  bypassCache: z.boolean().optional().default(false),
  allowSemanticCache: z.boolean().optional().default(true),
});

export type CompletionRequest = z.infer<typeof completionRequestSchema>;

export interface ProviderCallResult {
  provider: ProviderName;
  model: string;
  content: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  providerLatencyMs: number;
}

export interface CompletionResponse {
  requestId: string;
  tenantId: string;
  provider: ProviderName;
  model: string;
  content: string;
  cache: {
    tier: CacheTier;
    similarity?: number;
  };
  usage: {
    inputTokens: number;
    outputTokens: number;
    actualCostUsd: number;
    savedCostUsd: number;
  };
  resilience: {
    fallbackUsed: boolean;
    attempts: number;
    coalesced: boolean;
  };
  latencyMs: number;
}

export interface BudgetSnapshot {
  tenantId: string;
  dailyLimitUsd: number;
  reservedUsd: number;
  spentUsd: number;
  remainingUsd: number;
}

export type AsyncJobStatus = "queued" | "processing" | "completed" | "dlq";

export interface AsyncJobRecord {
  jobId: string;
  tenantId: string;
  idempotencyKey: string;
  status: AsyncJobStatus;
  attempts: number;
  maxAttempts: number;
  payload: CompletionRequest;
  result?: CompletionResponse;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}
