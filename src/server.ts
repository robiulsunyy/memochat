import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import { SemanticMemoryCache } from './cache/memoryCache.js';
import { config } from './config.js';
import { LocalJsonVectorStore } from './db/localStore.js';
import { PostgresPgVectorStore } from './db/postgresStore.js';
import { IMemoryStore } from './db/store.js';
import { GeminiEmbeddingProvider } from './llm/embeddings.js';
import { LLMRouter } from './llm/router.js';
import { MemoryCompactionService } from './memory/compactor.js';
import { MemoryExtractorService } from './memory/extractor.js';
import { MemoryRetrievalService } from './memory/retrieval.js';
import { AsyncMemoryWorker } from './memory/worker.js';
import { createAuthRouter } from './routes/auth.js';
import { createChatRouter } from './routes/chat.js';
import { createMemoriesRouter } from './routes/memories.js';
import { createMetaRouter } from './routes/meta.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export async function createApp(customStore?: IMemoryStore) {
  const store: IMemoryStore =
    customStore ??
    (config.DATABASE_URL
      ? new PostgresPgVectorStore(config.DATABASE_URL)
      : new LocalJsonVectorStore(
          process.env.VERCEL ? null : path.resolve(process.cwd(), config.LOCAL_DATA_FILE)
        ));

  await store.init();

  const cache = new SemanticMemoryCache(config.REDIS_URL);
  const embedder = new GeminiEmbeddingProvider();
  const router = new LLMRouter();
  const retrieval = new MemoryRetrievalService(store, embedder, cache);
  const extractor = new MemoryExtractorService(store, embedder, router, cache);
  const compactor = new MemoryCompactionService(store, embedder, router, cache);
  const worker = new AsyncMemoryWorker(extractor, config.REDIS_URL);

  const app = express();
  const helmetMiddleware =
    (helmet as unknown as { default?: (opts?: Record<string, unknown>) => express.RequestHandler })
      .default ??
    (helmet as unknown as (opts?: Record<string, unknown>) => express.RequestHandler);
  app.use(helmetMiddleware({ contentSecurityPolicy: false }));
  app.use(cors());
  app.use(express.json({ limit: '1mb' }));

  const apiLimiter = rateLimit({
    windowMs: config.RATE_LIMIT_WINDOW_MS,
    max: config.RATE_LIMIT_MAX_REQUESTS,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Rate limit exceeded. Please retry shortly.', code: 'RATE_LIMITED' },
  });
  app.use('/api', apiLimiter);

  app.use('/api', createMetaRouter({ store, router, embedder, cache, worker }));
  app.use('/api', createAuthRouter({ store, cache }));
  app.use('/api', createChatRouter({ store, router, retrieval, worker }));
  app.use('/api', createMemoriesRouter({ store, embedder, worker, compactor, cache }));

  // Serve Production Console & Mobile API Client UI
  const publicDir = path.resolve(process.cwd(), 'public');
  app.use(express.static(publicDir));
  app.get('*', (_req, res) => {
    res.sendFile(path.join(publicDir, 'index.html'));
  });

  return { app, store, cache, retrieval, extractor, compactor, worker };
}

// Default Express entrypoint for Vercel native Express framework runtime
const vercelApp = express();
let cachedAppPromise: ReturnType<typeof createApp> | null = null;

vercelApp.use(async (req, res, next) => {
  try {
    if (!cachedAppPromise) {
      cachedAppPromise = createApp().catch((err) => {
        cachedAppPromise = null;
        throw err;
      });
    }
    const { app } = await cachedAppPromise;
    return app(req, res, next);
  } catch (err) {
    console.error('[MemoChat] App initialization error:', err);
    res.status(500).json({
      error: 'Server initialization failed',
      detail: err instanceof Error ? err.message : String(err),
    });
  }
});

export default vercelApp;

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectRun) {
  createApp()
    .then(({ app, store, cache, worker }) => {
      const server = app.listen(config.PORT, () => {
        console.log(`\n🌿 MemoChat Enterprise Server running at http://localhost:${config.PORT}`);
        console.log(`   Storage:   ${store.mode}`);
        console.log(`   Cache:     ${cache.backend}`);
        console.log(`   Worker:    ${worker.mode}`);
        console.log(
          `   Gemini:    ${config.GEMINI_API_KEY ? `configured (${config.GEMINI_CHAT_MODEL})` : 'NOT CONFIGURED (set GEMINI_API_KEY in .env)'}`
        );
        console.log(`   Self-Host: ${config.SELF_HOSTED_LLM_URL} (${config.SELF_HOSTED_LLM_MODEL})`);
        console.log(`   OpenAPI:   http://localhost:${config.PORT}/api/openapi.json`);
        console.log(`   Metrics:   http://localhost:${config.PORT}/api/metrics\n`);
      });

      const shutdown = async () => {
        server.close();
        await worker.close();
        await cache.close();
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error('Failed to start MemoChat server:', err);
      process.exit(1);
    });
}
