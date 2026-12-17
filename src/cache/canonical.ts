import { createHash } from "node:crypto";
import type { CompletionRequest } from "../types.js";

export function normalizePrompt(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

export function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * Scope key isolates cache entries strictly by tenant, model, system prompt, and sampling params
 * so cached responses can never leak across tenants or incompatible generation settings.
 */
export function buildScopeKey(req: CompletionRequest): string {
  const canonicalScope = JSON.stringify({
    tenantId: req.tenantId,
    model: req.model,
    systemPrompt: normalizePrompt(req.systemPrompt),
    temperature: req.temperature,
    maxTokens: req.maxTokens,
  });
  return sha256(canonicalScope).slice(0, 24);
}

export function buildExactCacheKey(req: CompletionRequest): string {
  const scope = buildScopeKey(req);
  const promptHash = sha256(normalizePrompt(req.prompt));
  return `llm:exact:${scope}:${promptHash}`;
}
