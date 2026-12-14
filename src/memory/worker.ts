import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { config } from '../config.js';
import { LLMProviderMode } from '../types/index.js';
import { ExtractionOutcome, MemoryExtractorService } from './extractor.js';

export interface ExtractionJob {
  userId: string;
  conversationId: string;
  userMessage: string;
  assistantMessage: string;
  provider: LLMProviderMode;
}

export interface WorkerTelemetry {
  mode: 'bullmq-redis' | 'local-retry-queue';
  pending: number;
  completedTotal: number;
  failedTotal: number;
}

/**
 * Production Background Memory Worker.
 * - When REDIS_URL is configured, runs a distributed BullMQ Queue + Worker cluster with exponential backoff retries.
 * - When REDIS_URL is omitted (single-node/dev), runs an async retryable queue with identical telemetry & backoff.
 */
export class AsyncMemoryWorker {
  readonly mode: 'bullmq-redis' | 'local-retry-queue';
  private localQueue: Array<{ job: ExtractionJob; attempts: number }> = [];
  private processing = false;
  private completedTotal = 0;
  private failedTotal = 0;
  private lastOutcomeByUser = new Map<string, ExtractionOutcome & { completedAt: string }>();

  private bullQueue: Queue | null = null;
  private bullWorker: Worker | null = null;
  private bullConnection: Redis | null = null;

  constructor(private extractor: MemoryExtractorService, redisUrl = config.REDIS_URL) {
    const isServerless = Boolean(process.env.VERCEL);
    if (redisUrl && !isServerless) {
      this.mode = 'bullmq-redis';
      this.bullConnection = new Redis(redisUrl, {
        maxRetriesPerRequest: null,
      });
      this.bullQueue = new Queue('memochat-memory-extraction', {
        connection: this.bullConnection,
        defaultJobOptions: {
          attempts: 3,
          backoff: { type: 'exponential', delay: 1000 },
          removeOnComplete: 200,
          removeOnFail: 200,
        },
      });
      this.bullWorker = new Worker(
        'memochat-memory-extraction',
        async (job) => {
          const data = job.data as ExtractionJob;
          const outcome = await this.extractor.extractAndPersist(data);
          this.completedTotal++;
          this.lastOutcomeByUser.set(data.userId, {
            ...outcome,
            completedAt: new Date().toISOString(),
          });
          return outcome;
        },
        {
          connection: this.bullConnection,
          concurrency: 5,
          limiter: { max: 100, duration: 60_000 },
        }
      );
      this.bullWorker.on('failed', (_job, err) => {
        this.failedTotal++;
        console.error('[BullMQWorker] Memory extraction job failed:', err.message);
      });
    } else {
      this.mode = 'local-retry-queue';
    }
  }

  enqueue(job: ExtractionJob): void {
    if (this.bullQueue) {
      void this.bullQueue.add('extract', job).catch((err) => {
        console.error('[BullMQ] Failed to enqueue extraction job:', err);
      });
      return;
    }
    this.localQueue.push({ job, attempts: 0 });
    void this.drainLocal();
  }

  /**
   * Used on serverless runtimes (e.g. Vercel) where background loops do not outlive the HTTP response.
   */
  async processImmediately(job: ExtractionJob): Promise<void> {
    try {
      const outcome = await this.extractor.extractAndPersist(job);
      this.completedTotal++;
      this.lastOutcomeByUser.set(job.userId, {
        ...outcome,
        completedAt: new Date().toISOString(),
      });
    } catch (err) {
      this.failedTotal++;
      console.error('[AsyncMemoryWorker] Serverless inline extraction failed:', err);
    }
  }

  getPendingCount(): number {
    return this.localQueue.length + (this.processing ? 1 : 0);
  }

  getTelemetry(): WorkerTelemetry {
    return {
      mode: this.mode,
      pending: this.getPendingCount(),
      completedTotal: this.completedTotal,
      failedTotal: this.failedTotal,
    };
  }

  getLastOutcome(userId: string) {
    return this.lastOutcomeByUser.get(userId) ?? null;
  }

  async close(): Promise<void> {
    if (this.bullWorker) await this.bullWorker.close().catch(() => undefined);
    if (this.bullQueue) await this.bullQueue.close().catch(() => undefined);
    if (this.bullConnection) await this.bullConnection.quit().catch(() => undefined);
  }

  private async drainLocal(): Promise<void> {
    if (this.processing) return;
    this.processing = true;
    try {
      while (this.localQueue.length > 0) {
        const entry = this.localQueue.shift()!;
        try {
          const outcome = await this.extractor.extractAndPersist(entry.job);
          this.completedTotal++;
          this.lastOutcomeByUser.set(entry.job.userId, {
            ...outcome,
            completedAt: new Date().toISOString(),
          });
        } catch (err) {
          entry.attempts++;
          if (entry.attempts < 3) {
            const delayMs = 500 * Math.pow(2, entry.attempts - 1);
            setTimeout(() => {
              this.localQueue.push(entry);
              void this.drainLocal();
            }, delayMs);
          } else {
            this.failedTotal++;
            console.error('[AsyncMemoryWorker] Extraction job permanently failed:', err);
          }
        }
      }
    } finally {
      this.processing = false;
    }
  }
}
