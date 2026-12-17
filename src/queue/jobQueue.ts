import { randomUUID } from "node:crypto";
import { GatewayError } from "../errors.js";
import type { GatewayMetrics } from "../metrics.js";
import { delay } from "../providers/base.js";
import type { AsyncJobRecord, CompletionRequest, CompletionResponse } from "../types.js";

export type JobExecutor = (req: CompletionRequest) => Promise<CompletionResponse>;

export interface AsyncQueueOptions {
  concurrency: number;
  maxAttempts: number;
  baseBackoffMs: number;
}

/**
 * Bounded async LLM worker queue with tenant-scoped Idempotency-Key deduplication,
 * exponential retry backoff, and Dead-Letter Queue (DLQ) inspection & replay.
 */
export class AsyncJobQueue {
  private readonly jobs = new Map<string, AsyncJobRecord>();
  private readonly idempotencyIndex = new Map<string, string>();
  private readonly pendingIds: string[] = [];
  private activeWorkers = 0;

  constructor(
    private readonly executor: JobExecutor,
    private readonly metrics: GatewayMetrics,
    private readonly options: AsyncQueueOptions = {
      concurrency: 4,
      maxAttempts: 3,
      baseBackoffMs: 25,
    }
  ) {}

  public enqueue(
    payload: CompletionRequest,
    idempotencyKey: string
  ): { job: AsyncJobRecord; deduplicated: boolean } {
    const dedupeKey = `${payload.tenantId}:${idempotencyKey}`;
    const existingId = this.idempotencyIndex.get(dedupeKey);
    if (existingId) {
      const existing = this.jobs.get(existingId);
      if (existing) {
        return { job: existing, deduplicated: true };
      }
    }

    const now = new Date().toISOString();
    const job: AsyncJobRecord = {
      jobId: randomUUID(),
      tenantId: payload.tenantId,
      idempotencyKey,
      status: "queued",
      attempts: 0,
      maxAttempts: this.options.maxAttempts,
      payload,
      createdAt: now,
      updatedAt: now,
    };

    this.jobs.set(job.jobId, job);
    this.idempotencyIndex.set(dedupeKey, job.jobId);
    this.pendingIds.push(job.jobId);
    this.pump();

    return { job, deduplicated: false };
  }

  public getJob(jobId: string): AsyncJobRecord | undefined {
    return this.jobs.get(jobId);
  }

  public listDlq(tenantId?: string): AsyncJobRecord[] {
    const items: AsyncJobRecord[] = [];
    for (const job of this.jobs.values()) {
      if (job.status === "dlq" && (!tenantId || job.tenantId === tenantId)) {
        items.push(job);
      }
    }
    return items;
  }

  public replayDlqJob(jobId: string): AsyncJobRecord {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new GatewayError(404, "JOB_NOT_FOUND", `Job '${jobId}' not found`);
    }
    if (job.status !== "dlq") {
      throw new GatewayError(409, "JOB_NOT_IN_DLQ", `Job '${jobId}' is in status '${job.status}', not 'dlq'`);
    }

    job.status = "queued";
    job.attempts = 0;
    job.lastError = undefined;
    job.updatedAt = new Date().toISOString();
    this.syncDlqMetric();
    this.pendingIds.push(job.jobId);
    this.pump();
    return job;
  }

  public async waitForIdle(timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while ((this.pendingIds.length > 0 || this.activeWorkers > 0) && Date.now() < deadline) {
      await delay(10);
    }
  }

  private pump(): void {
    while (this.activeWorkers < this.options.concurrency && this.pendingIds.length > 0) {
      const nextId = this.pendingIds.shift();
      if (!nextId) break;
      const job = this.jobs.get(nextId);
      if (!job || job.status !== "queued") continue;

      this.activeWorkers += 1;
      void this.runJob(job).finally(() => {
        this.activeWorkers -= 1;
        this.pump();
      });
    }
  }

  private async runJob(job: AsyncJobRecord): Promise<void> {
    job.status = "processing";
    job.updatedAt = new Date().toISOString();

    while (job.attempts < job.maxAttempts) {
      job.attempts += 1;
      job.updatedAt = new Date().toISOString();
      try {
        const result = await this.executor(job.payload);
        job.status = "completed";
        job.result = result;
        job.lastError = undefined;
        job.updatedAt = new Date().toISOString();
        return;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        job.lastError = message;
        job.updatedAt = new Date().toISOString();

        // Deterministic client/budget errors go directly to DLQ instead of retrying pointlessly
        if (err instanceof GatewayError && err.statusCode >= 400 && err.statusCode < 500 && err.statusCode !== 429) {
          break;
        }
        if (job.attempts < job.maxAttempts) {
          const backoffMs = this.options.baseBackoffMs * Math.pow(2, job.attempts - 1);
          await delay(backoffMs);
        }
      }
    }

    job.status = "dlq";
    job.updatedAt = new Date().toISOString();
    this.syncDlqMetric();
  }

  private syncDlqMetric(): void {
    this.metrics.dlqJobsGauge.set(this.listDlq().length);
  }
}
