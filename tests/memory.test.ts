import { describe, expect, it } from 'vitest';
import { SemanticMemoryCache } from '../src/cache/memoryCache.js';
import { LocalJsonVectorStore } from '../src/db/localStore.js';
import { IEmbeddingProvider, localDeterministicEmbedding } from '../src/llm/embeddings.js';
import { LLMGenerateOptions, LLMGenerateResult, LLMRouter } from '../src/llm/router.js';
import { MemoryCompactionService } from '../src/memory/compactor.js';
import { MemoryExtractorService } from '../src/memory/extractor.js';
import { MemoryRetrievalService, computeRecencyScore } from '../src/memory/retrieval.js';
import { signAccessToken, verifyAccessToken } from '../src/middleware/auth.js';

const testEmbedder: IEmbeddingProvider = {
  name: 'test-deterministic-embedder',
  async embed(text: string) {
    return localDeterministicEmbedding(text, 768);
  },
};

class StubStructuredLLMRouter extends LLMRouter {
  private responses: string[];
  constructor(responses: string[]) {
    super('');
    this.responses = [...responses];
  }
  override async generate(_options: LLMGenerateOptions): Promise<LLMGenerateResult> {
    const next = this.responses.shift() ?? JSON.stringify({ memories: [] });
    return { text: next, providerUsed: 'stub:structured-json' };
  }
}

describe('Enterprise Persistent Memory Engine', () => {
  it('enforces strict per-user isolation with zero hardcoded seeders', async () => {
    const store = new LocalJsonVectorStore(null);
    await store.init();
    expect((await store.listUsers()).length).toBe(0);

    const userA = await store.createUser({
      email: 'a@example.com',
      passwordHash: 'hash',
      name: 'User A',
    });
    const userB = await store.createUser({
      email: 'b@example.com',
      passwordHash: 'hash',
      name: 'User B',
    });

    const retrieval = new MemoryRetrievalService(store, testEmbedder);
    await store.createMemory({
      userId: userA.id,
      category: 'constraint',
      content: 'User is vegetarian and allergic to peanuts',
      embedding: await testEmbedder.embed('User is vegetarian and allergic to peanuts'),
      importance: 0.95,
    });
    await store.createMemory({
      userId: userB.id,
      category: 'preference',
      content: 'User loves steak and lives in Austin',
      embedding: await testEmbedder.embed('User loves steak and lives in Austin'),
      importance: 0.85,
    });

    const resA = await retrieval.retrieve(userA.id, 'Suggest dinner for vegetarian');
    const resB = await retrieval.retrieve(userB.id, 'Suggest dinner for vegetarian');

    expect(resA.length).toBe(1);
    expect(resA[0].memory.userId).toBe(userA.id);
    expect(resB.every((r) => r.memory.userId === userB.id)).toBe(true);
    expect(resB.some((r) => r.memory.content.includes('peanuts'))).toBe(false);
  });

  it('extracts structured memories + knowledge graph triplets and supersedes conflicts', async () => {
    const store = new LocalJsonVectorStore(null);
    await store.init();
    const cache = new SemanticMemoryCache('');
    const user = await store.createUser({
      email: 'nadia@example.com',
      passwordHash: 'hash',
      name: 'Nadia',
    });
    const conv = await store.createConversation(user.id);

    const router = new StubStructuredLLMRouter([
      JSON.stringify({
        memories: [
          {
            category: 'fact',
            memoryType: 'semantic',
            content: 'User lives in Sydney',
            importance: 0.9,
            supersedesTopic: 'city',
            entities: [{ subject: 'User', predicate: 'LIVES_IN', object: 'Sydney', confidence: 0.95 }],
          },
        ],
      }),
      JSON.stringify({
        memories: [
          {
            category: 'fact',
            memoryType: 'semantic',
            content: 'User lives in Melbourne',
            importance: 0.95,
            supersedesTopic: 'city',
            entities: [{ subject: 'User', predicate: 'LIVES_IN', object: 'Melbourne', confidence: 0.98 }],
          },
        ],
      }),
    ]);

    const extractor = new MemoryExtractorService(store, testEmbedder, router, cache);

    const first = await extractor.extractAndPersist({
      userId: user.id,
      conversationId: conv.id,
      userMessage: 'I live in Sydney.',
      assistantMessage: 'Noted!',
      provider: 'gemini',
    });
    expect(first.inserted).toBe(1);
    expect(first.entitiesUpserted).toBe(1);

    const second = await extractor.extractAndPersist({
      userId: user.id,
      conversationId: conv.id,
      userMessage: 'I moved to Melbourne.',
      assistantMessage: 'Congrats on the move!',
      provider: 'gemini',
    });
    expect(second.inserted).toBe(1);
    expect(second.superseded).toBe(1);

    const active = await store.listMemories(user.id, false);
    expect(active.some((m) => m.content.includes('Melbourne'))).toBe(true);
    expect(active.some((m) => m.content.includes('Sydney'))).toBe(false);

    const entities = await store.listEntities(user.id, true);
    expect(entities.some((e) => e.object === 'Melbourne')).toBe(true);
  });

  it('compacts episodic memories into durable semantic profile facts', async () => {
    const store = new LocalJsonVectorStore(null);
    await store.init();
    const user = await store.createUser({
      email: 'compact@example.com',
      passwordHash: 'hash',
      name: 'Compact User',
    });

    await store.createMemory({
      userId: user.id,
      category: 'episodic',
      memoryType: 'episodic',
      content: 'User had pasta for lunch on Monday',
      embedding: await testEmbedder.embed('User had pasta for lunch on Monday'),
      importance: 0.6,
    });
    await store.createMemory({
      userId: user.id,
      category: 'episodic',
      memoryType: 'episodic',
      content: 'User cooked risotto on Wednesday',
      embedding: await testEmbedder.embed('User cooked risotto on Wednesday'),
      importance: 0.6,
    });

    const router = new StubStructuredLLMRouter([
      JSON.stringify({
        semanticMemories: [
          {
            category: 'preference',
            content: 'User enjoys Italian cuisine such as pasta and risotto',
            importance: 0.88,
          },
        ],
      }),
    ]);

    const compactor = new MemoryCompactionService(store, testEmbedder, router);
    const res = await compactor.compactUserMemories(user.id, 'gemini', true);
    expect(res.episodicCompacted).toBe(2);
    expect(res.semanticCreated).toBe(1);

    const active = await store.listMemories(user.id, false);
    expect(active.length).toBe(1);
    expect(active[0].memoryType).toBe('semantic');
  });

  it('enforces temporal validity, GDPR Article 17 erasure, and JWT verification', async () => {
    const store = new LocalJsonVectorStore(null);
    await store.init();
    const user = await store.createUser({
      email: 'gdpr@example.com',
      passwordHash: 'hash',
      name: 'GDPR User',
    });

    const token = signAccessToken(user);
    const payload = verifyAccessToken(token);
    expect(payload.sub).toBe(user.id);
    expect(payload.email).toBe('gdpr@example.com');

    // Expired memory should not be retrieved
    await store.createMemory({
      userId: user.id,
      category: 'fact',
      content: 'User is staying at a hotel in Perth',
      embedding: await testEmbedder.embed('User is staying at a hotel in Perth'),
      importance: 0.9,
      validUntil: new Date(Date.now() - 60_000).toISOString(),
    });
    const retrieval = new MemoryRetrievalService(store, testEmbedder);
    const found = await retrieval.retrieve(user.id, 'hotel in Perth');
    expect(found.length).toBe(0);

    // Recency score check
    const now = Date.now();
    expect(computeRecencyScore(new Date(now).toISOString(), now)).toBeCloseTo(1.0, 2);

    // GDPR full purge
    const purged = await store.purgeUserData(user.id);
    expect(purged).toBe(true);
    expect(await store.getUser(user.id)).toBeNull();
    expect((await store.listMemories(user.id, true)).length).toBe(0);
  });
});
