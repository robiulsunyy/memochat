import { SemanticMemoryCache } from '../cache/memoryCache.js';
import { IMemoryStore } from '../db/store.js';
import { IEmbeddingProvider } from '../llm/embeddings.js';
import { MemoryEntity, RetrievedMemory } from '../types/index.js';

export interface RetrievalOptions {
  topK?: number;
  minSimilarity?: number;
  weights?: {
    similarity: number;
    recency: number;
    importance: number;
  };
}

export interface RetrievalResult {
  memories: RetrievedMemory[];
  entities: MemoryEntity[];
  cacheHit: boolean;
}

const DEFAULT_WEIGHTS = {
  similarity: 0.7,
  recency: 0.2,
  importance: 0.1,
};

/**
 * Exponential time decay: score = exp(-lambda * ageInDays)
 * Half-life ~30 days (lambda = ln(2)/30 ≈ 0.0231).
 */
export function computeRecencyScore(isoTimestamp: string, nowMs = Date.now()): number {
  const ts = Date.parse(isoTimestamp);
  if (Number.isNaN(ts)) return 0.5;
  const ageDays = Math.max(0, (nowMs - ts) / (1000 * 60 * 60 * 24));
  return Math.exp(-0.0231 * ageDays);
}

export class MemoryRetrievalService {
  constructor(
    private store: IMemoryStore,
    private embedder: IEmbeddingProvider,
    private cache?: SemanticMemoryCache
  ) {}

  async retrieveWithContext(
    userId: string,
    query: string,
    options: RetrievalOptions = {}
  ): Promise<RetrievalResult> {
    const topK = options.topK ?? 6;
    const minSimilarity = options.minSimilarity ?? 0.12;
    const weights = options.weights ?? DEFAULT_WEIGHTS;

    // 1. Check Semantic Cache for hot user entities + core profile facts
    let cacheHit = false;
    let entities: MemoryEntity[] = [];
    if (this.cache) {
      const cached = await this.cache.getHotContext(userId);
      if (cached) {
        cacheHit = true;
        entities = cached.entities;
      }
    }

    if (!cacheHit) {
      entities = await this.store.listEntities(userId, true);
      if (this.cache) {
        const allActive = await this.store.listMemories(userId, false);
        const coreMemories = allActive
          .filter((m) => m.importance >= 0.85)
          .slice(0, 10)
          .map(({ embedding: _e, ...pub }) => pub);
        await this.cache.setHotContext(userId, {
          coreMemories,
          entities,
          cachedAt: new Date().toISOString(),
        });
      }
    }

    // 2. Vector similarity search strictly scoped to userId + temporal validity
    const queryEmbedding = await this.embedder.embed(query);
    const candidates = await this.store.searchMemoriesByVector(userId, queryEmbedding, topK * 3);

    const nowMs = Date.now();
    const ranked: RetrievedMemory[] = candidates
      .filter((c) => {
        if (c.memory.userId !== userId || c.memory.status !== 'active') return false;
        if (c.memory.validUntil && Date.parse(c.memory.validUntil) <= nowMs) return false;
        return true;
      })
      .map(({ memory, similarity }) => {
        const clampedSim = Math.max(0, Math.min(1, similarity));
        const recencyScore = computeRecencyScore(memory.updatedAt, nowMs);
        const importanceScore = Math.max(0, Math.min(1, memory.importance));
        const finalScore =
          weights.similarity * clampedSim +
          weights.recency * recencyScore +
          weights.importance * importanceScore;

        const { embedding: _omitted, ...publicMemory } = memory;
        return {
          memory: publicMemory,
          similarityScore: Number(clampedSim.toFixed(4)),
          recencyScore: Number(recencyScore.toFixed(4)),
          importanceScore: Number(importanceScore.toFixed(4)),
          finalScore: Number(finalScore.toFixed(4)),
        };
      })
      .filter((item) => item.similarityScore >= minSimilarity || item.importanceScore >= 0.85)
      .sort((a, b) => b.finalScore - a.finalScore)
      .slice(0, topK);

    if (ranked.length > 0) {
      await this.store.touchMemories(
        ranked.map((r) => r.memory.id),
        userId
      );
      await this.store.addAuditLog({
        userId,
        memoryId: ranked[0].memory.id,
        action: 'RETRIEVE',
        details: {
          queryPreview: query.slice(0, 80),
          count: ranked.length,
          entitiesCount: entities.length,
          cacheHit,
          topScore: ranked[0].finalScore,
        },
      });
    }

    return { memories: ranked, entities: entities.slice(0, 12), cacheHit };
  }

  async retrieve(
    userId: string,
    query: string,
    options: RetrievalOptions = {}
  ): Promise<RetrievedMemory[]> {
    const res = await this.retrieveWithContext(userId, query, options);
    return res.memories;
  }
}
