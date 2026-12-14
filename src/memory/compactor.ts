import { z } from 'zod';
import { SemanticMemoryCache } from '../cache/memoryCache.js';
import { config } from '../config.js';
import { IMemoryStore } from '../db/store.js';
import { IEmbeddingProvider } from '../llm/embeddings.js';
import { LLMRouter } from '../llm/router.js';
import { LLMProviderMode } from '../types/index.js';

const CompactedFactSchema = z.object({
  category: z.enum(['fact', 'preference', 'goal', 'constraint']),
  content: z.string().min(5).max(300),
  importance: z.number().min(0).max(1).default(0.85),
});

const CompactionResponseSchema = z.object({
  semanticMemories: z.array(CompactedFactSchema).default([]),
});

const GEMINI_COMPACTION_SCHEMA = {
  type: 'OBJECT',
  properties: {
    semanticMemories: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          category: {
            type: 'STRING',
            enum: ['fact', 'preference', 'goal', 'constraint'],
          },
          content: { type: 'STRING' },
          importance: { type: 'NUMBER' },
        },
        required: ['category', 'content', 'importance'],
      },
    },
  },
  required: ['semanticMemories'],
};

const COMPACTION_PROMPT = `You are a hierarchical memory consolidation engine.
You will receive a list of episodic (short-term, event-level) memories for a single user.
Distill them into a compact set of durable, high-signal SEMANTIC profile memories (facts, preferences, goals, or constraints) that capture the lasting takeaways without redundant event details.
Output STRICT JSON matching the schema.`;

export interface CompactionResult {
  episodicReviewed: number;
  episodicCompacted: number;
  semanticCreated: number;
}

export class MemoryCompactionService {
  constructor(
    private store: IMemoryStore,
    private embedder: IEmbeddingProvider,
    private router: LLMRouter,
    private cache?: SemanticMemoryCache
  ) {}

  async compactUserMemories(
    userId: string,
    provider: LLMProviderMode = 'gemini',
    force = false
  ): Promise<CompactionResult> {
    const active = await this.store.listMemories(userId, false);
    const episodic = active.filter((m) => m.memoryType === 'episodic');

    if (!force && episodic.length < config.COMPACTION_MIN_EPISODIC) {
      return { episodicReviewed: episodic.length, episodicCompacted: 0, semanticCreated: 0 };
    }
    if (episodic.length === 0) {
      return { episodicReviewed: 0, episodicCompacted: 0, semanticCreated: 0 };
    }

    const batch = episodic.slice(0, 15);
    const listText = batch.map((m, i) => `${i + 1}. (${m.createdAt}) ${m.content}`).join('\n');

    const llmRes = await this.router.generate({
      provider,
      jsonMode: true,
      responseSchema: GEMINI_COMPACTION_SCHEMA,
      temperature: 0.1,
      messages: [
        { role: 'system', content: COMPACTION_PROMPT },
        { role: 'user', content: `Episodic memories to consolidate:\n${listText}` },
      ],
    });

    const cleaned = llmRes.text
      .trim()
      .replace(/^```json\s*/i, '')
      .replace(/```$/i, '')
      .trim();

    const parsed = CompactionResponseSchema.safeParse(JSON.parse(cleaned));
    if (!parsed.success) {
      throw new Error(`Compaction schema validation failed: ${parsed.error.message}`);
    }

    const sourceIds = batch.map((b) => b.id);
    let semanticCreated = 0;

    for (const item of parsed.data.semanticMemories) {
      const embedding = await this.embedder.embed(item.content);
      const created = await this.store.createMemory({
        userId,
        category: item.category,
        memoryType: 'semantic',
        content: item.content,
        embedding,
        importance: item.importance,
        compactedFrom: sourceIds,
      });
      semanticCreated++;

      await this.store.addAuditLog({
        userId,
        memoryId: created.id,
        action: 'COMPACT',
        details: {
          consolidatedContent: created.content,
          sourceEpisodicCount: sourceIds.length,
        },
      });
    }

    for (const oldMem of batch) {
      await this.store.markMemoryStatus(oldMem.id, userId, 'compacted');
    }

    if (this.cache) {
      await this.cache.invalidateUser(userId);
    }

    return {
      episodicReviewed: episodic.length,
      episodicCompacted: batch.length,
      semanticCreated,
    };
  }
}
