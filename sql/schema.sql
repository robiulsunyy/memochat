-- MemoChat Enterprise Production Schema (PostgreSQL 16 + pgvector)
-- Designed for 70,000+ consumer mobile app users with strict multi-tenant isolation,
-- temporal validity, entity knowledge graphs, memory compaction, and GDPR erasure.

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE,
  password_hash TEXT,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
  avatar_color TEXT NOT NULL DEFAULT '#15803d',
  bio TEXT DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Safe idempotent column additions for existing deployments
ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT UNIQUE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'user';
ALTER TABLE users ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE TABLE IF NOT EXISTS conversations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT 'New Conversation',
  rolling_summary TEXT DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_conversations_user_id ON conversations(user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
  content TEXT NOT NULL,
  provider TEXT,
  latency_ms INTEGER,
  retrieved_memory_ids JSONB DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_messages_conversation_id ON messages(conversation_id, created_at ASC);

CREATE TABLE IF NOT EXISTS user_memories (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category TEXT NOT NULL CHECK (category IN ('fact', 'preference', 'goal', 'episodic', 'constraint')),
  memory_type TEXT NOT NULL DEFAULT 'semantic' CHECK (memory_type IN ('episodic', 'semantic')),
  content TEXT NOT NULL,
  embedding vector(768),
  importance DOUBLE PRECISION NOT NULL DEFAULT 0.7 CHECK (importance >= 0 AND importance <= 1),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'compacted', 'deleted')),
  superseded_by UUID REFERENCES user_memories(id) ON DELETE SET NULL,
  source_conversation_id UUID REFERENCES conversations(id) ON DELETE SET NULL,
  valid_from TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  valid_until TIMESTAMPTZ,
  access_count INTEGER NOT NULL DEFAULT 0,
  compacted_from JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_accessed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Idempotent upgrades for existing user_memories tables
ALTER TABLE user_memories ADD COLUMN IF NOT EXISTS memory_type TEXT NOT NULL DEFAULT 'semantic';
ALTER TABLE user_memories ADD COLUMN IF NOT EXISTS valid_from TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE user_memories ADD COLUMN IF NOT EXISTS valid_until TIMESTAMPTZ;
ALTER TABLE user_memories ADD COLUMN IF NOT EXISTS access_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE user_memories ADD COLUMN IF NOT EXISTS compacted_from JSONB NOT NULL DEFAULT '[]'::jsonb;

-- Update status check constraint to support 'compacted'
DO $$
BEGIN
  ALTER TABLE user_memories DROP CONSTRAINT IF EXISTS user_memories_status_check;
  ALTER TABLE user_memories ADD CONSTRAINT user_memories_status_check
    CHECK (status IN ('active', 'superseded', 'compacted', 'deleted'));
EXCEPTION WHEN undefined_table THEN NULL;
END $$;

-- Strict per-user filtering + fast HNSW vector search
CREATE INDEX IF NOT EXISTS idx_user_memories_user_status ON user_memories(user_id, status);
CREATE INDEX IF NOT EXISTS idx_user_memories_user_type ON user_memories(user_id, memory_type, status);
CREATE INDEX IF NOT EXISTS idx_user_memories_embedding_hnsw
  ON user_memories USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

-- Knowledge Graph / Entity Triplets for deterministic relational grounding
CREATE TABLE IF NOT EXISTS memory_entities (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  subject TEXT NOT NULL,
  predicate TEXT NOT NULL,
  object TEXT NOT NULL,
  confidence DOUBLE PRECISION NOT NULL DEFAULT 0.9 CHECK (confidence >= 0 AND confidence <= 1),
  source_memory_id UUID REFERENCES user_memories(id) ON DELETE CASCADE,
  valid_from TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  valid_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_memory_entities_user ON memory_entities(user_id, valid_until);
CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_entities_unique_active
  ON memory_entities(user_id, LOWER(subject), LOWER(predicate), LOWER(object))
  WHERE valid_until IS NULL;

CREATE TABLE IF NOT EXISTS memory_audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  memory_id UUID REFERENCES user_memories(id) ON DELETE SET NULL,
  action TEXT NOT NULL CHECK (action IN ('INSERT', 'UPDATE', 'SUPERSEDE', 'COMPACT', 'DELETE', 'RETRIEVE', 'GDPR_PURGE')),
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DO $$
BEGIN
  ALTER TABLE memory_audit_logs DROP CONSTRAINT IF EXISTS memory_audit_logs_action_check;
  ALTER TABLE memory_audit_logs ADD CONSTRAINT memory_audit_logs_action_check
    CHECK (action IN ('INSERT', 'UPDATE', 'SUPERSEDE', 'COMPACT', 'DELETE', 'RETRIEVE', 'GDPR_PURGE'));
EXCEPTION WHEN undefined_table THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS idx_memory_audit_user ON memory_audit_logs(user_id, created_at DESC);

-- GDPR / CCPA "Right to be Forgotten" atomic cryptographic/hard purge
CREATE OR REPLACE FUNCTION purge_user_data(target_user_id TEXT)
RETURNS VOID AS $$
BEGIN
  DELETE FROM memory_entities WHERE user_id = target_user_id;
  DELETE FROM user_memories WHERE user_id = target_user_id;
  DELETE FROM memory_audit_logs WHERE user_id = target_user_id;
  DELETE FROM messages WHERE user_id = target_user_id;
  DELETE FROM conversations WHERE user_id = target_user_id;
  DELETE FROM users WHERE id = target_user_id;
END;
$$ LANGUAGE plpgsql;
