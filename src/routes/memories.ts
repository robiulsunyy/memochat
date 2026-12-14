import { Router } from 'express';
import { z } from 'zod';
import { SemanticMemoryCache } from '../cache/memoryCache.js';
import { IMemoryStore } from '../db/store.js';
import { IEmbeddingProvider } from '../llm/embeddings.js';
import { LLMProviderError } from '../llm/router.js';
import { MemoryCompactionService } from '../memory/compactor.js';
import { AsyncMemoryWorker } from '../memory/worker.js';
import { requireAuth, requireTenantAccess } from '../middleware/auth.js';

const CreateMemorySchema = z.object({
  content: z.string().min(3).max(300),
  category: z.enum(['fact', 'preference', 'goal', 'episodic', 'constraint']).default('fact'),
  memoryType: z.enum(['episodic', 'semantic']).default('semantic'),
  importance: z.number().min(0).max(1).default(0.8),
  validUntil: z.string().nullable().optional(),
});

const UpdateMemorySchema = z.object({
  content: z.string().min(3).max(300).optional(),
  category: z.enum(['fact', 'preference', 'goal', 'episodic', 'constraint']).optional(),
  memoryType: z.enum(['episodic', 'semantic']).optional(),
  importance: z.number().min(0).max(1).optional(),
  validUntil: z.string().nullable().optional(),
});

const CompactRequestSchema = z.object({
  provider: z.enum(['gemini', 'self-hosted']).default('gemini'),
  force: z.boolean().default(true),
});

export function createMemoriesRouter(deps: {
  store: IMemoryStore;
  embedder: IEmbeddingProvider;
  worker: AsyncMemoryWorker;
  compactor: MemoryCompactionService;
  cache: SemanticMemoryCache;
}) {
  const api = Router();
  const { store, embedder, worker, compactor, cache } = deps;

  api.get('/users/:userId/memories', requireAuth, requireTenantAccess, async (req, res) => {
    const includeInactive = req.query.includeInactive === 'true' || req.query.includeSuperseded === 'true';
    const raw = await store.listMemories(req.params.userId, includeInactive);
    const memories = raw.map(({ embedding: _e, ...rest }) => rest);
    const entities = await store.listEntities(req.params.userId, true);
    const auditLogs = await store.listAuditLogs(req.params.userId, 25);
    res.json({
      memories,
      entities,
      auditLogs,
      worker: worker.getTelemetry(),
      lastExtraction: worker.getLastOutcome(req.params.userId),
    });
  });

  api.post('/users/:userId/memories', requireAuth, requireTenantAccess, async (req, res) => {
    const parsed = CreateMemorySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid memory payload', details: parsed.error.flatten() });
    }
    const { userId } = req.params;
    const embedding = await embedder.embed(parsed.data.content);
    const created = await store.createMemory({
      userId,
      ...parsed.data,
      embedding,
    });
    await store.addAuditLog({
      userId,
      memoryId: created.id,
      action: 'INSERT',
      details: { source: 'explicit_api', content: created.content, category: created.category },
    });
    await cache.invalidateUser(userId);
    const { embedding: _e, ...publicMem } = created;
    return res.status(201).json({ memory: publicMem });
  });

  api.post('/users/:userId/memories/compact', requireAuth, requireTenantAccess, async (req, res) => {
    const parsed = CompactRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid compaction request' });
    }
    try {
      const outcome = await compactor.compactUserMemories(
        req.params.userId,
        parsed.data.provider,
        parsed.data.force
      );
      return res.json({ compaction: outcome });
    } catch (err) {
      if (err instanceof LLMProviderError) {
        return res.status(err.statusCode).json({ error: err.message, code: err.code });
      }
      return res.status(500).json({
        error: err instanceof Error ? err.message : 'Memory compaction failed',
      });
    }
  });

  api.patch('/users/:userId/memories/:memoryId', requireAuth, requireTenantAccess, async (req, res) => {
    const parsed = UpdateMemorySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid update payload', details: parsed.error.flatten() });
    }
    const { userId, memoryId } = req.params;
    const embedding = parsed.data.content ? await embedder.embed(parsed.data.content) : undefined;
    const updated = await store.updateMemoryContent(memoryId, userId, {
      ...parsed.data,
      embedding,
    });
    if (!updated) return res.status(404).json({ error: 'Memory not found' });

    await store.addAuditLog({
      userId,
      memoryId,
      action: 'UPDATE',
      details: { content: updated.content, category: updated.category },
    });
    await cache.invalidateUser(userId);

    const { embedding: _e, ...publicMem } = updated;
    return res.json({ memory: publicMem });
  });

  api.delete('/users/:userId/memories/:memoryId', requireAuth, requireTenantAccess, async (req, res) => {
    const { userId, memoryId } = req.params;
    const ok = await store.markMemoryStatus(memoryId, userId, 'deleted');
    if (!ok) return res.status(404).json({ error: 'Memory not found' });

    await store.addAuditLog({
      userId,
      memoryId,
      action: 'DELETE',
      details: { deletedBy: 'user_privacy_control' },
    });
    await cache.invalidateUser(userId);

    return res.json({ deleted: true, memoryId });
  });

  api.delete('/users/:userId/entities/:entityId', requireAuth, requireTenantAccess, async (req, res) => {
    const { userId, entityId } = req.params;
    const ok = await store.expireEntity(entityId, userId);
    if (!ok) return res.status(404).json({ error: 'Entity not found' });
    await cache.invalidateUser(userId);
    return res.json({ expired: true, entityId });
  });

  return api;
}
