import { randomUUID } from "node:crypto";
import { BudgetExceededError, RequestCostTooHighError } from "../errors.js";
import type { BudgetSnapshot, CompletionRequest, ProviderName } from "../types.js";

interface PricingRate {
  inputPerMillionUsd: number;
  outputPerMillionUsd: number;
}

export const MODEL_PRICING: Record<ProviderName, PricingRate> = {
  anthropic: { inputPerMillionUsd: 3.0, outputPerMillionUsd: 15.0 },
  openai: { inputPerMillionUsd: 0.15, outputPerMillionUsd: 0.6 },
};

export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export function calculateCostUsd(
  provider: ProviderName,
  inputTokens: number,
  outputTokens: number
): number {
  const rate = MODEL_PRICING[provider];
  const cost =
    (inputTokens / 1_000_000) * rate.inputPerMillionUsd +
    (outputTokens / 1_000_000) * rate.outputPerMillionUsd;
  return Number(cost.toFixed(6));
}

/**
 * Estimates worst-case upstream cost using the highest-priced enabled provider
 * so pre-flight reservations fail closed rather than silently overshooting the cap.
 */
export function estimateWorstCaseCostUsd(req: CompletionRequest): number {
  const inputTokens = estimateTokens(req.systemPrompt) + estimateTokens(req.prompt);
  return calculateCostUsd("anthropic", inputTokens, req.maxTokens);
}

export interface BudgetReservation {
  reservationId: string;
  tenantId: string;
  reservedUsd: number;
  settled: boolean;
}

interface TenantLedger {
  dailyLimitUsd: number;
  reservedUsd: number;
  spentUsd: number;
  dayKey: string;
}

function currentUtcDay(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Atomic pre-flight budget circuit breaker.
 * Reserves worst-case cost synchronously before any upstream HTTP call starts,
 * then settles actual spend (or releases full reservation on failure).
 */
export class BudgetManager {
  private readonly tenants = new Map<string, TenantLedger>();

  constructor(
    private readonly defaultDailyLimitUsd: number,
    private readonly maxSingleRequestCostUsd: number
  ) {}

  public setTenantLimit(tenantId: string, dailyLimitUsd: number): void {
    const ledger = this.getOrCreateLedger(tenantId);
    ledger.dailyLimitUsd = dailyLimitUsd;
  }

  public getSnapshot(tenantId: string): BudgetSnapshot {
    const ledger = this.getOrCreateLedger(tenantId);
    const remaining = Math.max(0, ledger.dailyLimitUsd - ledger.spentUsd - ledger.reservedUsd);
    return {
      tenantId,
      dailyLimitUsd: Number(ledger.dailyLimitUsd.toFixed(6)),
      reservedUsd: Number(ledger.reservedUsd.toFixed(6)),
      spentUsd: Number(ledger.spentUsd.toFixed(6)),
      remainingUsd: Number(remaining.toFixed(6)),
    };
  }

  public reserve(tenantId: string, estimatedCostUsd: number): BudgetReservation {
    if (estimatedCostUsd > this.maxSingleRequestCostUsd) {
      throw new RequestCostTooHighError(estimatedCostUsd, this.maxSingleRequestCostUsd);
    }

    const ledger = this.getOrCreateLedger(tenantId);
    const remaining = ledger.dailyLimitUsd - ledger.spentUsd - ledger.reservedUsd;

    if (estimatedCostUsd > remaining + 1e-9) {
      throw new BudgetExceededError(tenantId, Math.max(0, remaining), estimatedCostUsd);
    }

    ledger.reservedUsd = Number((ledger.reservedUsd + estimatedCostUsd).toFixed(6));
    return {
      reservationId: randomUUID(),
      tenantId,
      reservedUsd: estimatedCostUsd,
      settled: false,
    };
  }

  public settle(reservation: BudgetReservation, actualCostUsd: number): void {
    if (reservation.settled) return;
    reservation.settled = true;

    const ledger = this.getOrCreateLedger(reservation.tenantId);
    ledger.reservedUsd = Math.max(0, Number((ledger.reservedUsd - reservation.reservedUsd).toFixed(6)));
    ledger.spentUsd = Number((ledger.spentUsd + actualCostUsd).toFixed(6));
  }

  public release(reservation: BudgetReservation): void {
    if (reservation.settled) return;
    reservation.settled = true;

    const ledger = this.getOrCreateLedger(reservation.tenantId);
    ledger.reservedUsd = Math.max(0, Number((ledger.reservedUsd - reservation.reservedUsd).toFixed(6)));
  }

  public reset(): void {
    this.tenants.clear();
  }

  private getOrCreateLedger(tenantId: string): TenantLedger {
    const today = currentUtcDay();
    const existing = this.tenants.get(tenantId);
    if (existing && existing.dayKey === today) {
      return existing;
    }

    const fresh: TenantLedger = {
      dailyLimitUsd: existing?.dailyLimitUsd ?? this.defaultDailyLimitUsd,
      reservedUsd: 0,
      spentUsd: 0,
      dayKey: today,
    };
    this.tenants.set(tenantId, fresh);
    return fresh;
  }
}
