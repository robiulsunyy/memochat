import crypto from 'node:crypto';
import pg from 'pg';
import {
  ChatMessage,
  Conversation,
  MemoryAuditLog,
  MemoryCategory,
  MemoryEntity,
  MemoryStatus,
  MemoryType,
  UserMemory,
  UserProfile,
  UserRecord,
  UserRole,
} from '../types/index.js';
import { CreateMemoryInput, CreateUserInput, IMemoryStore, UpsertEntityInput } from './store.js';

const { Pool } = pg;

function toVectorLiteral(vec: number[]): string {
  return `[${vec.map((n) => (Number.isFinite(n) ? n : 0)).join(',')}]`;
}

function parseVector(val: unknown): number[] {
  if (Array.isArray(val)) return val.map(Number);
  if (typeof val === 'string') {
    return val
      .replace(/^\[|\]$/g, '')
      .split(',')
      .filter(Boolean)
      .map(Number);
  }
  return [];
}

export class PostgresPgVectorStore implements IMemoryStore {
  readonly mode = 'postgres-pgvector' as const;
  private pool: pg.Pool;

  constructor(databaseUrl: string) {
    this.pool = new Pool({
      connectionString: databaseUrl,
      max: 20,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 8_000,
    });
  }

  async init(): Promise<void> {
    // Production init verifies DB connectivity without seeding any demo users.
    await this.pool.query('SELECT 1');
  }

  async createUser(input: CreateUserInput): Promise<UserProfile> {
    const id = input.id ?? `usr_${crypto.randomUUID()}`;
    const email = input.email.trim().toLowerCase();
    const { rows } = await this.pool.query(
      `INSERT INTO users (id, email, password_hash, name, role, avatar_color, bio)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, email, name, role, avatar_color, bio, created_at`,
      [
        id,
        email,
        input.passwordHash,
        input.name.trim(),
        input.role ?? 'user',
        input.avatarColor ?? '#15803d',
        input.bio ?? '',
      ]
    );
    const r = rows[0];
    return {
      id: r.id,
      email: r.email,
      name: r.name,
      role: (r.role ?? 'user') as UserRole,
      avatarColor: r.avatar_color,
      bio: r.bio ?? '',
      createdAt: new Date(r.created_at).toISOString(),
    };
  }

  async listUsers(): Promise<UserProfile[]> {
    const { rows } = await this.pool.query(
      'SELECT id, email, name, role, avatar_color, bio, created_at FROM users ORDER BY created_at DESC'
    );
    return rows.map((r) => ({
      id: r.id,
      email: r.email ?? '',
      name: r.name,
      role: (r.role ?? 'user') as UserRole,
      avatarColor: r.avatar_color,
      bio: r.bio ?? '',
      createdAt: new Date(r.created_at).toISOString(),
    }));
  }

  async getUser(userId: string): Promise<UserProfile | null> {
    const { rows } = await this.pool.query(
      'SELECT id, email, name, role, avatar_color, bio, created_at FROM users WHERE id = $1',
      [userId]
    );
    const r = rows[0];
    if (!r) return null;
    return {
      id: r.id,
      email: r.email ?? '',
      name: r.name,
      role: (r.role ?? 'user') as UserRole,
      avatarColor: r.avatar_color,
      bio: r.bio ?? '',
      createdAt: new Date(r.created_at).toISOString(),
    };
  }

  async getUserByEmail(email: string): Promise<UserRecord | null> {
    const { rows } = await this.pool.query(
      'SELECT id, email, password_hash, name, role, avatar_color, bio, created_at FROM users WHERE LOWER(email) = LOWER($1)',
      [email.trim()]
    );
    const r = rows[0];
    if (!r) return null;
    return {
      id: r.id,
      email: r.email,
      passwordHash: r.password_hash ?? '',
      name: r.name,
      role: (r.role ?? 'user') as UserRole,
      avatarColor: r.avatar_color,
      bio: r.bio ?? '',
      createdAt: new Date(r.created_at).toISOString(),
    };
  }

  async purgeUserData(userId: string): Promise<boolean> {
    const existing = await this.getUser(userId);
    if (!existing) return false;
    await this.pool.query('SELECT purge_user_data($1)', [userId]);
    return true;
  }

  async listConversations(userId: string): Promise<Conversation[]> {
    const { rows } = await this.pool.query(
      `SELECT id, user_id, title, rolling_summary, created_at, updated_at
       FROM conversations
       WHERE user_id = $1
       ORDER BY updated_at DESC`,
      [userId]
    );
    return rows.map((r) => ({
      id: r.id,
      userId: r.user_id,
      title: r.title,
      rollingSummary: r.rolling_summary ?? '',
      createdAt: new Date(r.created_at).toISOString(),
      updatedAt: new Date(r.updated_at).toISOString(),
    }));
  }

  async createConversation(userId: string, title = 'New Conversation'): Promise<Conversation> {
    const { rows } = await this.pool.query(
      `INSERT INTO conversations (user_id, title)
       VALUES ($1, $2)
       RETURNING id, user_id, title, rolling_summary, created_at, updated_at`,
      [userId, title]
    );
    const r = rows[0];
    return {
      id: r.id,
      userId: r.user_id,
      title: r.title,
      rollingSummary: r.rolling_summary ?? '',
      createdAt: new Date(r.created_at).toISOString(),
      updatedAt: new Date(r.updated_at).toISOString(),
    };
  }

  async getConversation(conversationId: string, userId: string): Promise<Conversation | null> {
    const { rows } = await this.pool.query(
      `SELECT id, user_id, title, rolling_summary, created_at, updated_at
       FROM conversations
       WHERE id = $1 AND user_id = $2`,
      [conversationId, userId]
    );
    const r = rows[0];
    if (!r) return null;
    return {
      id: r.id,
      userId: r.user_id,
      title: r.title,
      rollingSummary: r.rolling_summary ?? '',
      createdAt: new Date(r.created_at).toISOString(),
      updatedAt: new Date(r.updated_at).toISOString(),
    };
  }

  async updateConversationSummary(
    conversationId: string,
    userId: string,
    summary: string,
    title?: string
  ): Promise<void> {
    await this.pool.query(
      `UPDATE conversations
       SET rolling_summary = $1,
           title = COALESCE($2, title),
           updated_at = NOW()
       WHERE id = $3 AND user_id = $4`,
      [summary, title ?? null, conversationId, userId]
    );
  }

  async addMessage(msg: Omit<ChatMessage, 'id' | 'createdAt'>): Promise<ChatMessage> {
    const { rows } = await this.pool.query(
      `INSERT INTO messages (conversation_id, user_id, role, content, provider, latency_ms, retrieved_memory_ids)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
       RETURNING id, conversation_id, user_id, role, content, provider, latency_ms, retrieved_memory_ids, created_at`,
      [
        msg.conversationId,
        msg.userId,
        msg.role,
        msg.content,
        msg.provider ?? null,
        msg.latencyMs ?? null,
        JSON.stringify(msg.retrievedMemoryIds ?? []),
      ]
    );
    await this.pool.query(
      `UPDATE conversations
       SET updated_at = NOW(),
           title = CASE
             WHEN title = 'New Conversation' AND $3 = 'user' THEN LEFT($4, 48)
             ELSE title
           END
       WHERE id = $1 AND user_id = $2`,
      [msg.conversationId, msg.userId, msg.role, msg.content]
    );
    const r = rows[0];
    return {
      id: r.id,
      conversationId: r.conversation_id,
      userId: r.user_id,
      role: r.role,
      content: r.content,
      provider: r.provider ?? undefined,
      latencyMs: r.latency_ms ?? undefined,
      retrievedMemoryIds: r.retrieved_memory_ids ?? [],
      createdAt: new Date(r.created_at).toISOString(),
    };
  }

  async getMessages(conversationId: string, userId: string, limit = 50): Promise<ChatMessage[]> {
    const { rows } = await this.pool.query(
      `SELECT id, conversation_id, user_id, role, content, provider, latency_ms, retrieved_memory_ids, created_at
       FROM (
         SELECT * FROM messages
         WHERE conversation_id = $1 AND user_id = $2
         ORDER BY created_at DESC
         LIMIT $3
       ) sub
       ORDER BY created_at ASC`,
      [conversationId, userId, limit]
    );
    return rows.map((r) => ({
      id: r.id,
      conversationId: r.conversation_id,
      userId: r.user_id,
      role: r.role,
      content: r.content,
      provider: r.provider ?? undefined,
      latencyMs: r.latency_ms ?? undefined,
      retrievedMemoryIds: r.retrieved_memory_ids ?? [],
      createdAt: new Date(r.created_at).toISOString(),
    }));
  }

  private mapMemoryRow(r: Record<string, unknown>): UserMemory {
    return {
      id: String(r.id),
      userId: String(r.user_id),
      category: r.category as MemoryCategory,
      memoryType: (r.memory_type ?? 'semantic') as MemoryType,
      content: String(r.content),
      embedding: parseVector(r.embedding),
      importance: Number(r.importance),
      status: r.status as MemoryStatus,
      supersededBy: r.superseded_by ? String(r.superseded_by) : null,
      sourceConversationId: r.source_conversation_id ? String(r.source_conversation_id) : null,
      validFrom: r.valid_from ? new Date(String(r.valid_from)).toISOString() : new Date(String(r.created_at)).toISOString(),
      validUntil: r.valid_until ? new Date(String(r.valid_until)).toISOString() : null,
      accessCount: Number(r.access_count ?? 0),
      compactedFrom: Array.isArray(r.compacted_from) ? (r.compacted_from as string[]) : [],
      createdAt: new Date(String(r.created_at)).toISOString(),
      updatedAt: new Date(String(r.updated_at)).toISOString(),
      lastAccessedAt: new Date(String(r.last_accessed_at)).toISOString(),
    };
  }

  async listMemories(userId: string, includeInactive = false): Promise<UserMemory[]> {
    const statuses = includeInactive ? ['active', 'superseded', 'compacted'] : ['active'];
    const { rows } = await this.pool.query(
      `SELECT * FROM user_memories
       WHERE user_id = $1 AND status = ANY($2::text[])
       ORDER BY updated_at DESC`,
      [userId, statuses]
    );
    return rows.map((r) => this.mapMemoryRow(r));
  }

  async createMemory(input: CreateMemoryInput): Promise<UserMemory> {
    const { rows } = await this.pool.query(
      `INSERT INTO user_memories (
         user_id, category, memory_type, content, embedding, importance,
         source_conversation_id, valid_from, valid_until, compacted_from
       )
       VALUES ($1, $2, $3, $4, $5::vector, $6, $7, COALESCE($8::timestamptz, NOW()), $9::timestamptz, $10::jsonb)
       RETURNING *`,
      [
        input.userId,
        input.category,
        input.memoryType ?? (input.category === 'episodic' ? 'episodic' : 'semantic'),
        input.content,
        toVectorLiteral(input.embedding),
        Math.max(0, Math.min(1, input.importance)),
        input.sourceConversationId ?? null,
        input.validFrom ?? null,
        input.validUntil ?? null,
        JSON.stringify(input.compactedFrom ?? []),
      ]
    );
    return this.mapMemoryRow(rows[0]);
  }

  async updateMemoryContent(
    memoryId: string,
    userId: string,
    updates: {
      content?: string;
      category?: MemoryCategory;
      memoryType?: MemoryType;
      importance?: number;
      embedding?: number[];
      validUntil?: string | null;
    }
  ): Promise<UserMemory | null> {
    const { rows } = await this.pool.query(
      `UPDATE user_memories
       SET content = COALESCE($1, content),
           category = COALESCE($2, category),
           memory_type = COALESCE($3, memory_type),
           importance = COALESCE($4, importance),
           embedding = COALESCE($5::vector, embedding),
           valid_until = CASE WHEN $6::boolean THEN $7::timestamptz ELSE valid_until END,
           updated_at = NOW()
       WHERE id = $8 AND user_id = $9 AND status <> 'deleted'
       RETURNING *`,
      [
        updates.content ?? null,
        updates.category ?? null,
        updates.memoryType ?? null,
        updates.importance ?? null,
        updates.embedding ? toVectorLiteral(updates.embedding) : null,
        updates.validUntil !== undefined,
        updates.validUntil ?? null,
        memoryId,
        userId,
      ]
    );
    return rows[0] ? this.mapMemoryRow(rows[0]) : null;
  }

  async markMemoryStatus(
    memoryId: string,
    userId: string,
    status: MemoryStatus,
    supersededBy?: string | null
  ): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE user_memories
       SET status = $1,
           superseded_by = COALESCE($2, superseded_by),
           valid_until = CASE WHEN $1 IN ('superseded', 'compacted', 'deleted') THEN COALESCE(valid_until, NOW()) ELSE valid_until END,
           updated_at = NOW()
       WHERE id = $3 AND user_id = $4`,
      [status, supersededBy ?? null, memoryId, userId]
    );
    return (rowCount ?? 0) > 0;
  }

  async touchMemories(memoryIds: string[], userId: string): Promise<void> {
    if (!memoryIds.length) return;
    await this.pool.query(
      `UPDATE user_memories
       SET last_accessed_at = NOW(),
           access_count = access_count + 1
       WHERE user_id = $1 AND id = ANY($2::uuid[])`,
      [userId, memoryIds]
    );
  }

  async searchMemoriesByVector(
    userId: string,
    queryEmbedding: number[],
    topK: number
  ): Promise<Array<{ memory: UserMemory; similarity: number }>> {
    const { rows } = await this.pool.query(
      `SELECT *, 1 - (embedding <=> $1::vector) AS similarity
       FROM user_memories
       WHERE user_id = $2
         AND status = 'active'
         AND (valid_until IS NULL OR valid_until > NOW())
       ORDER BY embedding <=> $1::vector ASC
       LIMIT $3`,
      [toVectorLiteral(queryEmbedding), userId, topK]
    );
    return rows.map((r) => ({
      memory: this.mapMemoryRow(r),
      similarity: Number(r.similarity ?? 0),
    }));
  }

  async upsertEntity(input: UpsertEntityInput): Promise<MemoryEntity> {
    const { rows } = await this.pool.query(
      `INSERT INTO memory_entities (user_id, subject, predicate, object, confidence, source_memory_id)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (user_id, LOWER(subject), LOWER(predicate), LOWER(object)) WHERE valid_until IS NULL
       DO UPDATE SET confidence = GREATEST(memory_entities.confidence, EXCLUDED.confidence),
                     source_memory_id = COALESCE(EXCLUDED.source_memory_id, memory_entities.source_memory_id),
                     updated_at = NOW()
       RETURNING *`,
      [
        input.userId,
        input.subject.trim(),
        input.predicate.trim().toUpperCase(),
        input.object.trim(),
        Math.max(0, Math.min(1, input.confidence ?? 0.9)),
        input.sourceMemoryId ?? null,
      ]
    );
    const r = rows[0];
    return {
      id: r.id,
      userId: r.user_id,
      subject: r.subject,
      predicate: r.predicate,
      object: r.object,
      confidence: Number(r.confidence),
      sourceMemoryId: r.source_memory_id ?? null,
      validFrom: new Date(r.valid_from).toISOString(),
      validUntil: r.valid_until ? new Date(r.valid_until).toISOString() : null,
      createdAt: new Date(r.created_at).toISOString(),
      updatedAt: new Date(r.updated_at).toISOString(),
    };
  }

  async listEntities(userId: string, activeOnly = true): Promise<MemoryEntity[]> {
    const { rows } = await this.pool.query(
      `SELECT * FROM memory_entities
       WHERE user_id = $1 ${activeOnly ? 'AND (valid_until IS NULL OR valid_until > NOW())' : ''}
       ORDER BY updated_at DESC`,
      [userId]
    );
    return rows.map((r) => ({
      id: r.id,
      userId: r.user_id,
      subject: r.subject,
      predicate: r.predicate,
      object: r.object,
      confidence: Number(r.confidence),
      sourceMemoryId: r.source_memory_id ?? null,
      validFrom: new Date(r.valid_from).toISOString(),
      validUntil: r.valid_until ? new Date(r.valid_until).toISOString() : null,
      createdAt: new Date(r.created_at).toISOString(),
      updatedAt: new Date(r.updated_at).toISOString(),
    }));
  }

  async expireEntity(entityId: string, userId: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE memory_entities SET valid_until = NOW(), updated_at = NOW()
       WHERE id = $1 AND user_id = $2`,
      [entityId, userId]
    );
    return (rowCount ?? 0) > 0;
  }

  async addAuditLog(log: Omit<MemoryAuditLog, 'id' | 'createdAt'>): Promise<MemoryAuditLog> {
    const { rows } = await this.pool.query(
      `INSERT INTO memory_audit_logs (user_id, memory_id, action, details)
       VALUES ($1, $2, $3, $4::jsonb)
       RETURNING id, user_id, memory_id, action, details, created_at`,
      [log.userId, log.memoryId ?? null, log.action, JSON.stringify(log.details)]
    );
    const r = rows[0];
    return {
      id: r.id,
      userId: r.user_id,
      memoryId: r.memory_id ?? null,
      action: r.action,
      details: r.details ?? {},
      createdAt: new Date(r.created_at).toISOString(),
    };
  }

  async listAuditLogs(userId: string, limit = 30): Promise<MemoryAuditLog[]> {
    const { rows } = await this.pool.query(
      `SELECT id, user_id, memory_id, action, details, created_at
       FROM memory_audit_logs
       WHERE user_id = $1
       ORDER BY created_at DESC
       LIMIT $2`,
      [userId, limit]
    );
    return rows.map((r) => ({
      id: r.id,
      userId: r.user_id,
      memoryId: r.memory_id ?? null,
      action: r.action,
      details: r.details ?? {},
      createdAt: new Date(r.created_at).toISOString(),
    }));
  }
}
