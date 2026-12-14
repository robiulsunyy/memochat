import { Router } from 'express';
import { z } from 'zod';
import { IMemoryStore } from '../db/store.js';
import { LLMProviderError, LLMRouter } from '../llm/router.js';
import { buildChatMessages } from '../memory/promptBuilder.js';
import { MemoryRetrievalService } from '../memory/retrieval.js';
import { AsyncMemoryWorker } from '../memory/worker.js';
import { requireAuth, requireTenantAccess } from '../middleware/auth.js';

const ChatRequestSchema = z.object({
  conversationId: z.string().optional(),
  message: z.string().min(1).max(4000),
  provider: z.enum(['gemini', 'self-hosted']).default('gemini'),
  stream: z.boolean().default(true),
});

export function createChatRouter(deps: {
  store: IMemoryStore;
  router: LLMRouter;
  retrieval: MemoryRetrievalService;
  worker: AsyncMemoryWorker;
}) {
  const api = Router();
  const { store, router, retrieval, worker } = deps;

  api.get('/users/:userId/conversations', requireAuth, requireTenantAccess, async (req, res) => {
    const conversations = await store.listConversations(req.params.userId);
    res.json({ conversations });
  });

  api.post('/users/:userId/conversations', requireAuth, requireTenantAccess, async (req, res) => {
    const user = await store.getUser(req.params.userId);
    if (!user) return res.status(404).json({ error: 'User not found' });
    const title = typeof req.body?.title === 'string' ? req.body.title : 'New Conversation';
    const conversation = await store.createConversation(user.id, title);
    return res.status(201).json({ conversation });
  });

  api.get(
    '/users/:userId/conversations/:conversationId/messages',
    requireAuth,
    requireTenantAccess,
    async (req, res) => {
      const { userId, conversationId } = req.params;
      const conv = await store.getConversation(conversationId, userId);
      if (!conv) return res.status(404).json({ error: 'Conversation not found' });
      const messages = await store.getMessages(conversationId, userId, 100);
      return res.json({ conversation: conv, messages });
    }
  );

  api.post('/chat', requireAuth, async (req, res) => {
    const parsed = ChatRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid request', details: parsed.error.flatten() });
    }

    const userId = req.authUser!.sub;
    const { message, provider, stream } = parsed.data;
    const user = await store.getUser(userId);
    if (!user) return res.status(404).json({ error: 'Authenticated user not found' });

    let conversation = parsed.data.conversationId
      ? await store.getConversation(parsed.data.conversationId, userId)
      : null;

    if (!conversation) {
      conversation = await store.createConversation(userId);
    }

    const startedAt = Date.now();
    const recentHistory = await store.getMessages(conversation.id, userId, 12);
    const retrievalRes = await retrieval.retrieveWithContext(userId, message, { topK: 6 });

    const userMsg = await store.addMessage({
      conversationId: conversation.id,
      userId,
      role: 'user',
      content: message,
    });

    const llmMessages = buildChatMessages({
      user,
      retrievedMemories: retrievalRes.memories,
      retrievedEntities: retrievalRes.entities,
      recentHistory,
      rollingSummary: conversation.rollingSummary,
      currentUserMessage: message,
    });

    if (stream) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();

      const sendEvent = (event: string, data: unknown) => {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };

      sendEvent('meta', {
        conversationId: conversation.id,
        userMessage: userMsg,
        retrievedMemories: retrievalRes.memories,
        retrievedEntities: retrievalRes.entities,
        cacheHit: retrievalRes.cacheHit,
      });

      try {
        const result = await router.generate({
          provider,
          messages: llmMessages,
          onToken: (token) => sendEvent('token', { token }),
        });

        const latencyMs = Date.now() - startedAt;
        const assistantMsg = await store.addMessage({
          conversationId: conversation.id,
          userId,
          role: 'assistant',
          content: result.text,
          provider: result.providerUsed,
          latencyMs,
          retrievedMemoryIds: retrievalRes.memories.map((r) => r.memory.id),
        });

        const extractionJob = {
          userId,
          conversationId: conversation.id,
          userMessage: message,
          assistantMessage: result.text,
          provider,
        };
        if (process.env.VERCEL) {
          await worker.processImmediately(extractionJob);
        } else {
          worker.enqueue(extractionJob);
        }

        sendEvent('done', {
          conversationId: conversation.id,
          assistantMessage: assistantMsg,
          providerUsed: result.providerUsed,
          latencyMs,
          memoryExtractionQueued: true,
        });
        res.end();
      } catch (err) {
        const code = err instanceof LLMProviderError ? err.code : 'GENERATION_FAILED';
        sendEvent('error', {
          code,
          message: err instanceof Error ? err.message : 'Generation failed',
        });
        res.end();
      }
      return;
    }

    // Standard JSON mode for mobile SDKs
    try {
      const result = await router.generate({
        provider,
        messages: llmMessages,
      });
      const latencyMs = Date.now() - startedAt;

      const assistantMsg = await store.addMessage({
        conversationId: conversation.id,
        userId,
        role: 'assistant',
        content: result.text,
        provider: result.providerUsed,
        latencyMs,
        retrievedMemoryIds: retrievalRes.memories.map((r) => r.memory.id),
      });

      const extractionJob = {
        userId,
        conversationId: conversation.id,
        userMessage: message,
        assistantMessage: result.text,
        provider,
      };
      if (process.env.VERCEL) {
        await worker.processImmediately(extractionJob);
      } else {
        worker.enqueue(extractionJob);
      }

      return res.json({
        conversationId: conversation.id,
        userMessage: userMsg,
        assistantMessage: assistantMsg,
        retrievedMemories: retrievalRes.memories,
        retrievedEntities: retrievalRes.entities,
        cacheHit: retrievalRes.cacheHit,
        providerUsed: result.providerUsed,
        latencyMs,
        memoryExtractionQueued: true,
      });
    } catch (err) {
      if (err instanceof LLMProviderError) {
        return res.status(err.statusCode).json({ error: err.message, code: err.code });
      }
      return res.status(500).json({
        error: err instanceof Error ? err.message : 'Generation failed',
        code: 'GENERATION_FAILED',
      });
    }
  });

  return api;
}
