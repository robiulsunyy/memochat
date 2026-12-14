import crypto from 'node:crypto';
import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const EnvSchema = z.object({
  PORT: z.coerce.number().default(3000),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  // Authentication & Security
  JWT_SECRET: z
    .string()
    .optional()
    .transform((v) =>
      v && v.trim().length >= 16
        ? v.trim()
        : crypto
            .createHash('sha256')
            .update(v && v.trim().length > 0 ? v.trim() : 'memochat-default-ephemeral-secret')
            .digest('hex')
    ),
  JWT_EXPIRES_IN: z.string().default('7d'),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().default(60_000),
  RATE_LIMIT_MAX_REQUESTS: z.coerce.number().default(120),
  // LLM Providers
  GEMINI_API_KEY: z.string().optional().default(''),
  GEMINI_CHAT_MODEL: z.string().default('gemini-2.5-flash'),
  GEMINI_EXTRACTOR_MODEL: z.string().default('gemini-2.5-flash'),
  GEMINI_EMBEDDING_MODEL: z.string().default('gemini-embedding-001'),
  SELF_HOSTED_LLM_URL: z.string().default('http://localhost:11434/v1'),
  SELF_HOSTED_LLM_MODEL: z.string().default('qwen2.5:7b-instruct'),
  SELF_HOSTED_API_KEY: z.string().default('ollama'),
  // Storage & Distributed Infrastructure
  DATABASE_URL: z.string().optional().default(''),
  REDIS_URL: z.string().optional().default(''),
  LOCAL_DATA_FILE: z.string().default('./data/memochat-store.json'),
  // Memory Compaction
  COMPACTION_MIN_EPISODIC: z.coerce.number().default(6),
});

export const config = EnvSchema.parse(process.env);
export type AppConfig = typeof config;
