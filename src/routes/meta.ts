import { Router } from 'express';
import { SemanticMemoryCache } from '../cache/memoryCache.js';
import { IMemoryStore } from '../db/store.js';
import { IEmbeddingProvider } from '../llm/embeddings.js';
import { LLMRouter } from '../llm/router.js';
import { AsyncMemoryWorker } from '../memory/worker.js';

export function createMetaRouter(deps: {
  store: IMemoryStore;
  router: LLMRouter;
  embedder: IEmbeddingProvider;
  cache: SemanticMemoryCache;
  worker: AsyncMemoryWorker;
}) {
  const api = Router();
  const { store, router, embedder, cache, worker } = deps;

  api.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      version: '2.0.0-enterprise',
      storageMode: store.mode,
      cache: cache.getStats(),
      worker: worker.getTelemetry(),
      embeddingProvider: embedder.name,
      llm: router.getStatus(),
      timestamp: new Date().toISOString(),
    });
  });

  // Prometheus-compatible observability endpoint
  api.get('/metrics', (_req, res) => {
    const c = cache.getStats();
    const w = worker.getTelemetry();
    const lines = [
      '# HELP memochat_cache_hits_total Total semantic memory cache hits',
      '# TYPE memochat_cache_hits_total counter',
      `memochat_cache_hits_total ${c.hits}`,
      '# HELP memochat_cache_misses_total Total semantic memory cache misses',
      '# TYPE memochat_cache_misses_total counter',
      `memochat_cache_misses_total ${c.misses}`,
      '# HELP memochat_worker_pending Current pending memory extraction jobs',
      '# TYPE memochat_worker_pending gauge',
      `memochat_worker_pending ${w.pending}`,
      '# HELP memochat_worker_completed_total Total completed memory extraction jobs',
      '# TYPE memochat_worker_completed_total counter',
      `memochat_worker_completed_total ${w.completedTotal}`,
      '# HELP memochat_worker_failed_total Total failed memory extraction jobs',
      '# TYPE memochat_worker_failed_total counter',
      `memochat_worker_failed_total ${w.failedTotal}`,
    ];
    res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    res.send(lines.join('\n') + '\n');
  });

  // OpenAPI 3.1 spec for iOS (Swift), Android (Kotlin), and Ops clients
  api.get('/openapi.json', (_req, res) => {
    res.json({
      openapi: '3.1.0',
      info: {
        title: 'MemoChat Enterprise Persistent Memory API',
        version: '2.0.0',
        description:
          'Production multi-tenant persistent memory AI backend with Bearer JWT authentication, pgvector HNSW retrieval, entity knowledge graphs, episodic-to-semantic compaction, and GDPR erasure.',
      },
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'JWT',
          },
        },
      },
      security: [{ bearerAuth: [] }],
      paths: {
        '/api/auth/register': {
          post: {
            security: [],
            summary: 'Register a new user account and receive a Bearer JWT',
          },
        },
        '/api/auth/login': {
          post: {
            security: [],
            summary: 'Authenticate with email/password and receive a Bearer JWT',
          },
        },
        '/api/auth/me': {
          get: { summary: 'Get authenticated user profile' },
          delete: { summary: 'GDPR Article 17 Right to be Forgotten — permanently purge all user data' },
        },
        '/api/chat': {
          post: {
            summary: 'Send chat message with automatic memory + knowledge graph retrieval & async extraction (SSE or JSON)',
          },
        },
        '/api/users/{userId}/memories': {
          get: { summary: 'List memories, knowledge graph entities, and audit logs for authenticated user' },
          post: { summary: 'Explicitly create a persistent memory' },
        },
        '/api/users/{userId}/memories/compact': {
          post: { summary: 'Consolidate episodic memories into durable semantic profile memories' },
        },
        '/api/users/{userId}/memories/{memoryId}': {
          patch: { summary: 'Edit a stored memory (re-embeds automatically and invalidates cache)' },
          delete: { summary: 'Soft-delete a user memory' },
        },
        '/api/metrics': {
          get: { security: [], summary: 'Prometheus text metrics endpoint' },
        },
      },
    });
  });

  return api;
}
