import { z } from 'zod';
import { SemanticMemoryCache } from '../cache/memoryCache.js';
import { IMemoryStore } from '../db/store.js';
import { IEmbeddingProvider } from '../llm/embeddings.js';
import { LLMRouter } from '../llm/router.js';
import { ExtractedMemoryCandidate, LLMProviderMode } from '../types/index.js';

const EntityTripletSchema = z.object({
  subject: z.string().min(1).max(80),
  predicate: z.string().min(1).max(60),
  object: z.string().min(1).max(120),
  confidence: z.number().min(0).max(1).optional().default(0.9),
});

const CandidateSchema = z.object({
  category: z.enum(['fact', 'preference', 'goal', 'episodic', 'constraint']),
  memoryType: z.enum(['episodic', 'semantic']).default('semantic'),
  content: z.string().min(3).max(300),
  importance: z.number().min(0).max(1).default(0.75),
  supersedesTopic: z.string().optional(),
  validUntil: z.string().nullable().optional(),
  entities: z.array(EntityTripletSchema).optional().default([]),
});

const ExtractionResponseSchema = z.object({
  memories: z.array(CandidateSchema).default([]),
});

const GEMINI_EXTRACTION_SCHEMA = {
  type: 'OBJECT',
  properties: {
    memories: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          category: {
            type: 'STRING',
            enum: ['fact', 'preference', 'goal', 'episodic', 'constraint'],
          },
          memoryType: {
            type: 'STRING',
            enum: ['episodic', 'semantic'],
          },
          content: { type: 'STRING' },
          importance: { type: 'NUMBER' },
          supersedesTopic: { type: 'STRING' },
          validUntil: { type: 'STRING', nullable: true },
          entities: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                subject: { type: 'STRING' },
                predicate: { type: 'STRING' },
                object: { type: 'STRING' },
                confidence: { type: 'NUMBER' },
              },
              required: ['subject', 'predicate', 'object'],
            },
          },
        },
        required: ['category', 'memoryType', 'content', 'importance'],
      },
    },
  },
  required: ['memories'],
};

const EXTRACTION_SYSTEM_PROMPT = `You are a precision memory extraction and knowledge-graph engine for a production consumer AI assistant.
Given a user's latest message, assistant reply, and existing active memories, extract ONLY durable, useful, per-user facts worth remembering in future conversations.

Categories:
- "fact": biographical or stable facts (location, job, family, pets, name)
- "preference": likes, dislikes, diet, communication/formatting style
- "goal": active goals or projects
- "constraint": allergies, budget limits, medical/dietary restrictions, schedule constraints
- "episodic": time-bound events or recent experiences (set memoryType="episodic")

Memory Type:
- "semantic": durable long-term profile facts/preferences/constraints/goals
- "episodic": recent time-bound events that can later be compacted into semantic insights

Rules:
1. Ignore transient small talk ("hi", "thanks", "ok"). Return {"memories": []}.
2. Keep each memory atomic, self-contained, and written in third-person ("User lives in Melbourne").
3. If the new fact updates or contradicts an existing memory, set "supersedesTopic" to a concise keyword describing the replaced attribute (e.g. "city", "diet", "job").
4. If the fact has a clear expiration date/time, set "validUntil" to an ISO-8601 timestamp; otherwise omit or set null.
5. Extract structured entity triplets in "entities" when concrete relationships exist (e.g. subject="User", predicate="LIVES_IN", object="Melbourne").
6. Return STRICT JSON matching the schema.`;

export interface ExtractionOutcome {
  inserted: number;
  superseded: number;
  skippedDuplicates: number;
  entitiesUpserted: number;
}

export class MemoryExtractorService {
  constructor(
    private store: IMemoryStore,
    private embedder: IEmbeddingProvider,
    private router: LLMRouter,
    private cache?: SemanticMemoryCache
  ) {}

  async extractAndPersist(params: {
    userId: string;
    conversationId: string;
    userMessage: string;
    assistantMessage: string;
    provider: LLMProviderMode;
  }): Promise<ExtractionOutcome> {
    const { userId, conversationId, userMessage, assistantMessage, provider } = params;
    const existingActive = await this.store.listMemories(userId, false);

    const existingList = existingActive
      .slice(0, 25)
      .map((m) => `- [${m.category}/${m.memoryType}] ${m.content}`)
      .join('\n');

    const prompt = [
      `Existing Active Memories:\n${existingList || 'None'}`,
      ``,
      `Latest User Message:\n${userMessage}`,
      ``,
      `Assistant Reply:\n${assistantMessage}`,
    ].join('\n');

    const llmRes = await this.router.generate({
      provider,
      jsonMode: true,
      responseSchema: GEMINI_EXTRACTION_SCHEMA,
      temperature: 0.1,
      messages: [
        { role: 'system', content: EXTRACTION_SYSTEM_PROMPT },
        { role: 'user', content: prompt },
      ],
    });

    const cleaned = llmRes.text
      .trim()
      .replace(/^```json\s*/i, '')
      .replace(/```$/i, '')
      .trim();

    let candidates: ExtractedMemoryCandidate[] = [];
    const parsedJson = JSON.parse(cleaned) as unknown;
    const validated = ExtractionResponseSchema.safeParse(parsedJson);
    if (!validated.success) {
      throw new Error(`Strict extraction schema validation failed: ${validated.error.message}`);
    }
    candidates = validated.data.memories;

    let inserted = 0;
    let superseded = 0;
    let skippedDuplicates = 0;
    let entitiesUpserted = 0;

    for (const candidate of candidates) {
      const embedding = await this.embedder.embed(candidate.content);
      const nearest = await this.store.searchMemoriesByVector(userId, embedding, 6);

      // 1. Exact or near-exact duplicate check
      const exactDup = nearest.find(
        (n) =>
          n.memory.content.toLowerCase().trim() === candidate.content.toLowerCase().trim() ||
          n.similarity >= 0.94
      );
      if (exactDup) {
        skippedDuplicates++;
        continue;
      }

      // 2. Conflict / update detection
      const topic = candidate.supersedesTopic?.toLowerCase().trim();
      const conflicting = nearest.filter((n) => {
        if (n.memory.status !== 'active') return false;
        const sameCategory = n.memory.category === candidate.category;
        const topicMatch =
          Boolean(topic) &&
          (n.memory.content.toLowerCase().includes(topic!) ||
            (topic === 'city' && /lives in|moved to|city|located in/i.test(n.memory.content)) ||
            (topic === 'location' && /lives in|moved to|located in/i.test(n.memory.content)) ||
            (topic === 'diet' && /vegetarian|vegan|keto|diet|pescatarian|omnivore/i.test(n.memory.content)));
        return topicMatch || (sameCategory && n.similarity >= 0.78);
      });

      const created = await this.store.createMemory({
        userId,
        category: candidate.category,
        memoryType: candidate.memoryType,
        content: candidate.content,
        embedding,
        importance: candidate.importance,
        sourceConversationId: conversationId,
        validUntil: candidate.validUntil ?? null,
      });
      inserted++;

      await this.store.addAuditLog({
        userId,
        memoryId: created.id,
        action: 'INSERT',
        details: {
          category: created.category,
          memoryType: created.memoryType,
          content: created.content,
        },
      });

      // Upsert structured Knowledge Graph triplets
      for (const triplet of candidate.entities ?? []) {
        await this.store.upsertEntity({
          userId,
          subject: triplet.subject,
          predicate: triplet.predicate,
          object: triplet.object,
          confidence: triplet.confidence ?? 0.9,
          sourceMemoryId: created.id,
        });
        entitiesUpserted++;
      }

      for (const old of conflicting) {
        await this.store.markMemoryStatus(old.memory.id, userId, 'superseded', created.id);
        superseded++;
        await this.store.addAuditLog({
          userId,
          memoryId: old.memory.id,
          action: 'SUPERSEDE',
          details: {
            oldContent: old.memory.content,
            newContent: created.content,
            supersededBy: created.id,
          },
        });
      }
    }

    if ((inserted > 0 || superseded > 0 || entitiesUpserted > 0) && this.cache) {
      await this.cache.invalidateUser(userId);
    }

    return { inserted, superseded, skippedDuplicates, entitiesUpserted };
  }
}
