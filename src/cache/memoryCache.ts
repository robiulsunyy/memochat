import { Redis } from 'ioredis';
import { config } from '../config.js';
import { MemoryEntity, UserMemory } from '../types/index.js';

export interface HotUserContext {
  coreMemories: Array<Omit<UserMemory, 'embedding'>>;
  entities: MemoryEntity[];
  cachedAt: string;
}

const TTL_SECONDS = 300; // 5 minutes
const LOCAL_MAX_ENTRIES = 1000;

export class SemanticMemoryCache {
  readonly backend: 'redis' | 'in-memory-lru';
  private redis: Redis | null = null;
  private localMap = new Map<string, { value: HotUserContext; expiresAt: number }>();
  private hits = 0;
  private misses = 0;

  constructor(redisUrl = config.REDIS_URL) {
    const cleanUrl = redisUrl.trim();
    if (cleanUrl && (cleanUrl.startsWith('redis://') || cleanUrl.startsWith('rediss://'))) {
      try {
        this.redis = new Redis(cleanUrl, {
          maxRetriesPerRequest: 2,
          enableReadyCheck: true,
          lazyConnect: true,
        });
        this.redis.on('error', (err: Error) => {
          console.warn('[SemanticMemoryCache] Redis error:', err.message);
        });
        this.backend = 'redis';
      } catch (err) {
        console.warn('[SemanticMemoryCache] Invalid REDIS_URL, falling back to in-memory-lru:', err);
        this.redis = null;
        this.backend = 'in-memory-lru';
      }
    } else {
      this.backend = 'in-memory-lru';
    }
  }

  private key(userId: string): string {
    return `memochat:v2:hot-context:${userId}`;
  }

  async getHotContext(userId: string): Promise<HotUserContext | null> {
    const k = this.key(userId);
    if (this.redis) {
      try {
        const raw = await this.redis.get(k);
        if (raw) {
          this.hits++;
          return JSON.parse(raw) as HotUserContext;
        }
      } catch {
        // fall through to miss
      }
      this.misses++;
      return null;
    }

    const entry = this.localMap.get(k);
    if (entry && entry.expiresAt > Date.now()) {
      this.hits++;
      return entry.value;
    }
    if (entry) this.localMap.delete(k);
    this.misses++;
    return null;
  }

  async setHotContext(userId: string, context: HotUserContext): Promise<void> {
    const k = this.key(userId);
    if (this.redis) {
      try {
        await this.redis.set(k, JSON.stringify(context), 'EX', TTL_SECONDS);
      } catch {
        // non-fatal cache write error
      }
      return;
    }

    if (this.localMap.size >= LOCAL_MAX_ENTRIES) {
      const oldestKey = this.localMap.keys().next().value;
      if (oldestKey) this.localMap.delete(oldestKey);
    }
    this.localMap.set(k, {
      value: context,
      expiresAt: Date.now() + TTL_SECONDS * 1000,
    });
  }

  async invalidateUser(userId: string): Promise<void> {
    const k = this.key(userId);
    if (this.redis) {
      try {
        await this.redis.del(k);
      } catch {
        // ignore
      }
      return;
    }
    this.localMap.delete(k);
  }

  getStats() {
    const total = this.hits + this.misses;
    return {
      backend: this.backend,
      hits: this.hits,
      misses: this.misses,
      hitRate: total > 0 ? Number((this.hits / total).toFixed(3)) : 0,
    };
  }

  async close(): Promise<void> {
    if (this.redis) {
      await this.redis.quit().catch(() => undefined);
    }
  }
}
