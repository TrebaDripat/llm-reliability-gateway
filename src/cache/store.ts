import type { Redis } from "ioredis";
import type { ProviderCallResult } from "../types.js";
import {
  cosineSimilarity,
  embedPrompt,
  extractNumericSignature,
  type SparseVector,
} from "./semantic.js";

export interface CachedPayload {
  result: ProviderCallResult;
  cachedAt: number;
}

export interface SemanticEntry {
  id: string;
  normalizedPrompt: string;
  numericSignature: string;
  vector: SparseVector;
  payload: CachedPayload;
  expiresAt: number;
}

export interface SemanticHit {
  payload: CachedPayload;
  similarity: number;
}

export interface CacheStore {
  getExact(key: string): Promise<CachedPayload | null>;
  setExact(key: string, value: CachedPayload, ttlSeconds: number): Promise<void>;
  findSemantic(scopeKey: string, prompt: string, threshold: number): Promise<SemanticHit | null>;
  addSemantic(scopeKey: string, normalizedPrompt: string, value: CachedPayload, ttlSeconds: number): Promise<void>;
  clear(): Promise<void>;
}

export class MemoryCacheStore implements CacheStore {
  private readonly exact = new Map<string, { value: CachedPayload; expiresAt: number }>();
  private readonly semanticByScope = new Map<string, SemanticEntry[]>();

  constructor(private readonly maxSemanticPerScope: number = 500) {}

  async getExact(key: string): Promise<CachedPayload | null> {
    const entry = this.exact.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.exact.delete(key);
      return null;
    }
    return entry.value;
  }

  async setExact(key: string, value: CachedPayload, ttlSeconds: number): Promise<void> {
    this.exact.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
  }

  async findSemantic(scopeKey: string, prompt: string, threshold: number): Promise<SemanticHit | null> {
    const bucket = this.semanticByScope.get(scopeKey);
    if (!bucket || bucket.length === 0) return null;

    const now = Date.now();
    const queryVec = embedPrompt(prompt);
    const queryNums = extractNumericSignature(prompt);
    let best: SemanticHit | null = null;
    const alive: SemanticEntry[] = [];

    for (const entry of bucket) {
      if (entry.expiresAt <= now) continue;
      alive.push(entry);
      // Refuse cross-entity semantic collisions when numeric tokens differ (e.g. invoice 1001 vs 1002)
      if (entry.numericSignature !== queryNums) continue;
      const sim = cosineSimilarity(queryVec, entry.vector);
      if (sim >= threshold && (!best || sim > best.similarity)) {
        best = { payload: entry.payload, similarity: Number(sim.toFixed(4)) };
      }
    }

    if (alive.length !== bucket.length) {
      this.semanticByScope.set(scopeKey, alive);
    }
    return best;
  }

  async addSemantic(
    scopeKey: string,
    normalizedPrompt: string,
    value: CachedPayload,
    ttlSeconds: number
  ): Promise<void> {
    const bucket = this.semanticByScope.get(scopeKey) ?? [];
    const now = Date.now();
    const filtered = bucket.filter((e) => e.expiresAt > now && e.normalizedPrompt !== normalizedPrompt);
    filtered.push({
      id: `${scopeKey}:${now}:${filtered.length}`,
      normalizedPrompt,
      numericSignature: extractNumericSignature(normalizedPrompt),
      vector: embedPrompt(normalizedPrompt),
      payload: value,
      expiresAt: now + ttlSeconds * 1000,
    });
    if (filtered.length > this.maxSemanticPerScope) {
      filtered.splice(0, filtered.length - this.maxSemanticPerScope);
    }
    this.semanticByScope.set(scopeKey, filtered);
  }

  async clear(): Promise<void> {
    this.exact.clear();
    this.semanticByScope.clear();
  }
}

export class RedisCacheStore implements CacheStore {
  constructor(
    private readonly redis: Redis,
    private readonly maxSemanticPerScope: number = 500
  ) {}

  async getExact(key: string): Promise<CachedPayload | null> {
    const raw = await this.redis.get(key);
    if (!raw) return null;
    return JSON.parse(raw) as CachedPayload;
  }

  async setExact(key: string, value: CachedPayload, ttlSeconds: number): Promise<void> {
    await this.redis.set(key, JSON.stringify(value), "EX", ttlSeconds);
  }

  async findSemantic(scopeKey: string, prompt: string, threshold: number): Promise<SemanticHit | null> {
    const listKey = `llm:sem:${scopeKey}`;
    const rawItems = await this.redis.lrange(listKey, 0, this.maxSemanticPerScope - 1);
    if (rawItems.length === 0) return null;

    const now = Date.now();
    const queryVec = embedPrompt(prompt);
    const queryNums = extractNumericSignature(prompt);
    let best: SemanticHit | null = null;

    for (const raw of rawItems) {
      const entry = JSON.parse(raw) as SemanticEntry;
      if (entry.expiresAt <= now) continue;
      if (entry.numericSignature !== queryNums) continue;
      const sim = cosineSimilarity(queryVec, entry.vector);
      if (sim >= threshold && (!best || sim > best.similarity)) {
        best = { payload: entry.payload, similarity: Number(sim.toFixed(4)) };
      }
    }
    return best;
  }

  async addSemantic(
    scopeKey: string,
    normalizedPrompt: string,
    value: CachedPayload,
    ttlSeconds: number
  ): Promise<void> {
    const listKey = `llm:sem:${scopeKey}`;
    const entry: SemanticEntry = {
      id: `${scopeKey}:${Date.now()}`,
      normalizedPrompt,
      numericSignature: extractNumericSignature(normalizedPrompt),
      vector: embedPrompt(normalizedPrompt),
      payload: value,
      expiresAt: nowExpiry(ttlSeconds),
    };
    const pipeline = this.redis.pipeline();
    pipeline.lpush(listKey, JSON.stringify(entry));
    pipeline.ltrim(listKey, 0, this.maxSemanticPerScope - 1);
    pipeline.expire(listKey, ttlSeconds);
    await pipeline.exec();
  }

  async clear(): Promise<void> {
    const keys = await this.redis.keys("llm:*");
    if (keys.length > 0) {
      await this.redis.del(...keys);
    }
  }
}

function nowExpiry(ttlSeconds: number): number {
  return Date.now() + ttlSeconds * 1000;
}
