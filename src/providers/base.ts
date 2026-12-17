import { calculateCostUsd, estimateTokens } from "../budget/manager.js";
import { ProviderPermanentError, ProviderTransientError } from "../errors.js";
import type { CompletionRequest, ProviderCallResult, ProviderName } from "../types.js";

export interface LLMProvider {
  readonly name: ProviderName;
  complete(req: CompletionRequest, timeoutMs: number): Promise<ProviderCallResult>;
}

export interface SimulatedFaultConfig {
  baseLatencyMs: number;
  jitterMs: number;
  transientFailureRate: number; // 0..1 chance of 429/503 failure
  permanentFailureRate: number; // 0..1 chance of 400/401 failure
  forceTransientFailuresRemaining?: number;
  forcePermanentFailure?: boolean;
}

/**
 * Deterministic, fault-injectable provider adapter for offline testing, chaos drills,
 * and reproducible HTTP load benchmarks with $0 upstream API spend.
 */
export class SimulatedProvider implements LLMProvider {
  public callCount = 0;

  constructor(
    public readonly name: ProviderName,
    private readonly modelName: string,
    public faults: SimulatedFaultConfig
  ) {}

  async complete(req: CompletionRequest, timeoutMs: number): Promise<ProviderCallResult> {
    this.callCount += 1;
    const started = performance.now();

    const simulatedDelay = Math.round(
      this.faults.baseLatencyMs + Math.random() * this.faults.jitterMs
    );
    if (simulatedDelay > timeoutMs) {
      await delay(timeoutMs);
      throw new ProviderTransientError(this.name, `${this.name} timed out after ${timeoutMs}ms`, 504);
    }
    if (simulatedDelay > 0) {
      await delay(simulatedDelay);
    }

    if (this.faults.forcePermanentFailure) {
      throw new ProviderPermanentError(this.name, `${this.name} rejected request with HTTP 400`, 400);
    }

    if (this.faults.forceTransientFailuresRemaining && this.faults.forceTransientFailuresRemaining > 0) {
      this.faults.forceTransientFailuresRemaining -= 1;
      throw new ProviderTransientError(this.name, `${this.name} upstream 503 service unavailable`, 503, 5);
    }

    const roll = Math.random();
    if (roll < this.faults.permanentFailureRate) {
      throw new ProviderPermanentError(this.name, `${this.name} schema/auth failure`, 400);
    }
    if (roll < this.faults.permanentFailureRate + this.faults.transientFailureRate) {
      const status = roll % 0.02 < 0.01 ? 429 : 503;
      throw new ProviderTransientError(
        this.name,
        `${this.name} transient upstream error (${status})`,
        status,
        10
      );
    }

    const inputTokens = estimateTokens(req.systemPrompt) + estimateTokens(req.prompt);
    const content = `[${this.name}:${this.modelName}] Verified answer for: ${req.prompt.slice(0, 120)}`;
    const outputTokens = Math.min(req.maxTokens, Math.max(24, estimateTokens(content) * 2));
    const costUsd = calculateCostUsd(this.name, inputTokens, outputTokens);

    return {
      provider: this.name,
      model: this.modelName,
      content,
      inputTokens,
      outputTokens,
      costUsd,
      providerLatencyMs: Math.max(1, Math.round(performance.now() - started)),
    };
  }
}

export class AnthropicLiveProvider implements LLMProvider {
  public readonly name: ProviderName = "anthropic";

  constructor(
    private readonly apiKey: string,
    private readonly defaultModel: string
  ) {}

  async complete(req: CompletionRequest, timeoutMs: number): Promise<ProviderCallResult> {
    if (!this.apiKey) {
      throw new ProviderPermanentError("anthropic", "ANTHROPIC_API_KEY is not configured", 401);
    }
    const model = req.model === "default" ? this.defaultModel : req.model;
    const started = performance.now();

    let res: Response;
    try {
      res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": this.apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model,
          max_tokens: req.maxTokens,
          temperature: req.temperature,
          system: req.systemPrompt,
          messages: [{ role: "user", content: req.prompt }],
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new ProviderTransientError(
        "anthropic",
        `Anthropic network/timeout error: ${(err as Error).message}`,
        504
      );
    }

    if (res.status === 429 || res.status >= 500) {
      const retryAfter = Number(res.headers.get("retry-after") ?? "0") * 1000 || undefined;
      throw new ProviderTransientError("anthropic", `Anthropic HTTP ${res.status}`, res.status, retryAfter);
    }
    if (!res.ok) {
      throw new ProviderPermanentError("anthropic", `Anthropic HTTP ${res.status}`, res.status);
    }

    const body = (await res.json()) as {
      content?: Array<{ type: string; text?: string }>;
      usage?: { input_tokens?: number; output_tokens?: number };
    };
    const text = body.content?.find((b) => b.type === "text")?.text ?? "";
    const inputTokens = body.usage?.input_tokens ?? estimateTokens(req.prompt);
    const outputTokens = body.usage?.output_tokens ?? estimateTokens(text);

    return {
      provider: "anthropic",
      model,
      content: text,
      inputTokens,
      outputTokens,
      costUsd: calculateCostUsd("anthropic", inputTokens, outputTokens),
      providerLatencyMs: Math.round(performance.now() - started),
    };
  }
}

export class OpenAILiveProvider implements LLMProvider {
  public readonly name: ProviderName = "openai";

  constructor(
    private readonly apiKey: string,
    private readonly defaultModel: string
  ) {}

  async complete(req: CompletionRequest, timeoutMs: number): Promise<ProviderCallResult> {
    if (!this.apiKey) {
      throw new ProviderPermanentError("openai", "OPENAI_API_KEY is not configured", 401);
    }
    const model = req.model === "default" ? this.defaultModel : req.model;
    const started = performance.now();

    let res: Response;
    try {
      res = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model,
          max_tokens: req.maxTokens,
          temperature: req.temperature,
          messages: [
            { role: "system", content: req.systemPrompt },
            { role: "user", content: req.prompt },
          ],
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new ProviderTransientError(
        "openai",
        `OpenAI network/timeout error: ${(err as Error).message}`,
        504
      );
    }

    if (res.status === 429 || res.status >= 500) {
      const retryAfter = Number(res.headers.get("retry-after") ?? "0") * 1000 || undefined;
      throw new ProviderTransientError("openai", `OpenAI HTTP ${res.status}`, res.status, retryAfter);
    }
    if (!res.ok) {
      throw new ProviderPermanentError("openai", `OpenAI HTTP ${res.status}`, res.status);
    }

    const body = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const text = body.choices?.[0]?.message?.content ?? "";
    const inputTokens = body.usage?.prompt_tokens ?? estimateTokens(req.prompt);
    const outputTokens = body.usage?.completion_tokens ?? estimateTokens(text);

    return {
      provider: "openai",
      model,
      content: text,
      inputTokens,
      outputTokens,
      costUsd: calculateCostUsd("openai", inputTokens, outputTokens),
      providerLatencyMs: Math.round(performance.now() - started),
    };
  }
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
