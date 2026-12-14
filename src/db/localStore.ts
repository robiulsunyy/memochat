import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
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
} from '../types/index.js';
import { CreateMemoryInput, CreateUserInput, IMemoryStore, UpsertEntityInput } from './store.js';

interface StoreData {
  users: UserRecord[];
  conversations: Conversation[];
  messages: ChatMessage[];
  memories: UserMemory[];
  entities: MemoryEntity[];
  auditLogs: MemoryAuditLog[];
}

function cosineSimilarity(a: number[], b: number[]): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

function toPublicUser(u: UserRecord): UserProfile {
  const { passwordHash: _ph, ...pub } = u;
  return pub;
}

export class LocalJsonVectorStore implements IMemoryStore {
  readonly mode = 'local-json-vector' as const;
  private data: StoreData = {
    users: [],
    conversations: [],
    messages: [],
    memories: [],
    entities: [],
    auditLogs: [],
  };

  constructor(private filePath: string | null) {}

  async init(): Promise<void> {
    if (!this.filePath) return;
    try {
      const raw = await fs.readFile(this.filePath, 'utf-8');
      const parsed = JSON.parse(raw) as Partial<StoreData>;
      this.data = {
        users: parsed.users ?? [],
        conversations: parsed.conversations ?? [],
        messages: parsed.messages ?? [],
        memories: parsed.memories ?? [],
        entities: parsed.entities ?? [],
        auditLogs: parsed.auditLogs ?? [],
      };
    } catch {
      await this.persist();
    }
  }

  private async persist(): Promise<void> {
    if (!this.filePath) return;
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    await fs.writeFile(this.filePath, JSON.stringify(this.data, null, 2), 'utf-8');
  }

  async createUser(input: CreateUserInput): Promise<UserProfile> {
    const email = input.email.trim().toLowerCase();
    if (this.data.users.some((u) => u.email.toLowerCase() === email)) {
      throw new Error('Email already registered');
    }
    const record: UserRecord = {
      id: input.id ?? `usr_${crypto.randomUUID()}`,
      email,
      passwordHash: input.passwordHash,
      name: input.name.trim(),
      role: input.role ?? 'user',
      avatarColor: input.avatarColor ?? '#15803d',
      bio: input.bio ?? '',
      createdAt: new Date().toISOString(),
    };
    this.data.users.push(record);
    await this.persist();
    return toPublicUser(record);
  }

  async listUsers(): Promise<UserProfile[]> {
    return this.data.users.map(toPublicUser);
  }

  async getUser(userId: string): Promise<UserProfile | null> {
    const found = this.data.users.find((u) => u.id === userId);
    return found ? toPublicUser(found) : null;
  }

  async getUserByEmail(email: string): Promise<UserRecord | null> {
    return this.data.users.find((u) => u.email.toLowerCase() === email.trim().toLowerCase()) ?? null;
  }

  async purgeUserData(userId: string): Promise<boolean> {
    const exists = this.data.users.some((u) => u.id === userId);
    if (!exists) return false;
    this.data.entities = this.data.entities.filter((e) => e.userId !== userId);
    this.data.memories = this.data.memories.filter((m) => m.userId !== userId);
    this.data.auditLogs = this.data.auditLogs.filter((a) => a.userId !== userId);
    this.data.messages = this.data.messages.filter((m) => m.userId !== userId);
    this.data.conversations = this.data.conversations.filter((c) => c.userId !== userId);
    this.data.users = this.data.users.filter((u) => u.id !== userId);
    await this.persist();
    return true;
  }

  async listConversations(userId: string): Promise<Conversation[]> {
    return this.data.conversations
      .filter((c) => c.userId === userId)
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  }

  async createConversation(userId: string, title = 'New Conversation'): Promise<Conversation> {
    const now = new Date().toISOString();
    const conv: Conversation = {
      id: crypto.randomUUID(),
      userId,
      title,
      rollingSummary: '',
      createdAt: now,
      updatedAt: now,
    };
    this.data.conversations.push(conv);
    await this.persist();
    return conv;
  }

  async getConversation(conversationId: string, userId: string): Promise<Conversation | null> {
    return (
      this.data.conversations.find((c) => c.id === conversationId && c.userId === userId) ?? null
    );
  }

  async updateConversationSummary(
    conversationId: string,
    userId: string,
    summary: string,
    title?: string
  ): Promise<void> {
    const conv = this.data.conversations.find(
      (c) => c.id === conversationId && c.userId === userId
    );
    if (!conv) return;
    conv.rollingSummary = summary;
    if (title) conv.title = title;
    conv.updatedAt = new Date().toISOString();
    await this.persist();
  }

  async addMessage(msg: Omit<ChatMessage, 'id' | 'createdAt'>): Promise<ChatMessage> {
    const now = new Date().toISOString();
    const full: ChatMessage = {
      ...msg,
      id: crypto.randomUUID(),
      createdAt: now,
    };
    this.data.messages.push(full);
    const conv = this.data.conversations.find(
      (c) => c.id === msg.conversationId && c.userId === msg.userId
    );
    if (conv) {
      conv.updatedAt = now;
      if (conv.title === 'New Conversation' && msg.role === 'user') {
        conv.title = msg.content.slice(0, 48);
      }
    }
    await this.persist();
    return full;
  }

  async getMessages(conversationId: string, userId: string, limit = 50): Promise<ChatMessage[]> {
    return this.data.messages
      .filter((m) => m.conversationId === conversationId && m.userId === userId)
      .slice(-limit);
  }

  async listMemories(userId: string, includeInactive = false): Promise<UserMemory[]> {
    const allowed: MemoryStatus[] = includeInactive
      ? ['active', 'superseded', 'compacted']
      : ['active'];
    return this.data.memories
      .filter((m) => m.userId === userId && allowed.includes(m.status))
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  }

  async createMemory(input: CreateMemoryInput): Promise<UserMemory> {
    const now = new Date().toISOString();
    const mem: UserMemory = {
      id: crypto.randomUUID(),
      userId: input.userId,
      category: input.category,
      memoryType: input.memoryType ?? (input.category === 'episodic' ? 'episodic' : 'semantic'),
      content: input.content,
      embedding: input.embedding,
      importance: Math.max(0, Math.min(1, input.importance)),
      status: 'active',
      supersededBy: null,
      sourceConversationId: input.sourceConversationId ?? null,
      validFrom: input.validFrom ?? now,
      validUntil: input.validUntil ?? null,
      accessCount: 0,
      compactedFrom: input.compactedFrom ?? [],
      createdAt: now,
      updatedAt: now,
      lastAccessedAt: now,
    };
    this.data.memories.push(mem);
    await this.persist();
    return mem;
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
    const mem = this.data.memories.find(
      (m) => m.id === memoryId && m.userId === userId && m.status !== 'deleted'
    );
    if (!mem) return null;
    if (updates.content !== undefined) mem.content = updates.content;
    if (updates.category !== undefined) mem.category = updates.category;
    if (updates.memoryType !== undefined) mem.memoryType = updates.memoryType;
    if (updates.importance !== undefined) mem.importance = updates.importance;
    if (updates.embedding !== undefined) mem.embedding = updates.embedding;
    if (updates.validUntil !== undefined) mem.validUntil = updates.validUntil;
    mem.updatedAt = new Date().toISOString();
    await this.persist();
    return mem;
  }

  async markMemoryStatus(
    memoryId: string,
    userId: string,
    status: MemoryStatus,
    supersededBy?: string | null
  ): Promise<boolean> {
    const mem = this.data.memories.find((m) => m.id === memoryId && m.userId === userId);
    if (!mem) return false;
    mem.status = status;
    if (supersededBy !== undefined) mem.supersededBy = supersededBy;
    if (status === 'superseded' || status === 'compacted' || status === 'deleted') {
      mem.validUntil = mem.validUntil ?? new Date().toISOString();
    }
    mem.updatedAt = new Date().toISOString();
    await this.persist();
    return true;
  }

  async touchMemories(memoryIds: string[], userId: string): Promise<void> {
    const set = new Set(memoryIds);
    const now = new Date().toISOString();
    for (const mem of this.data.memories) {
      if (mem.userId === userId && set.has(mem.id)) {
        mem.lastAccessedAt = now;
        mem.accessCount = (mem.accessCount ?? 0) + 1;
      }
    }
    await this.persist();
  }

  async searchMemoriesByVector(
    userId: string,
    queryEmbedding: number[],
    topK: number
  ): Promise<Array<{ memory: UserMemory; similarity: number }>> {
    const nowMs = Date.now();
    return this.data.memories
      .filter((m) => {
        if (m.userId !== userId || m.status !== 'active') return false;
        if (m.validUntil && Date.parse(m.validUntil) <= nowMs) return false;
        return true;
      })
      .map((memory) => ({
        memory,
        similarity: cosineSimilarity(queryEmbedding, memory.embedding),
      }))
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, topK);
  }

  async upsertEntity(input: UpsertEntityInput): Promise<MemoryEntity> {
    const now = new Date().toISOString();
    const subj = input.subject.trim();
    const pred = input.predicate.trim().toUpperCase();
    const obj = input.object.trim();

    const existing = this.data.entities.find(
      (e) =>
        e.userId === input.userId &&
        !e.validUntil &&
        e.subject.toLowerCase() === subj.toLowerCase() &&
        e.predicate.toLowerCase() === pred.toLowerCase() &&
        e.object.toLowerCase() === obj.toLowerCase()
    );

    if (existing) {
      existing.confidence = Math.max(existing.confidence, input.confidence ?? 0.9);
      existing.sourceMemoryId = input.sourceMemoryId ?? existing.sourceMemoryId;
      existing.updatedAt = now;
      await this.persist();
      return existing;
    }

    const created: MemoryEntity = {
      id: crypto.randomUUID(),
      userId: input.userId,
      subject: subj,
      predicate: pred,
      object: obj,
      confidence: Math.max(0, Math.min(1, input.confidence ?? 0.9)),
      sourceMemoryId: input.sourceMemoryId ?? null,
      validFrom: now,
      validUntil: null,
      createdAt: now,
      updatedAt: now,
    };
    this.data.entities.push(created);
    await this.persist();
    return created;
  }

  async listEntities(userId: string, activeOnly = true): Promise<MemoryEntity[]> {
    const nowMs = Date.now();
    return this.data.entities
      .filter((e) => {
        if (e.userId !== userId) return false;
        if (activeOnly && e.validUntil && Date.parse(e.validUntil) <= nowMs) return false;
        return true;
      })
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  }

  async expireEntity(entityId: string, userId: string): Promise<boolean> {
    const entity = this.data.entities.find((e) => e.id === entityId && e.userId === userId);
    if (!entity) return false;
    entity.validUntil = new Date().toISOString();
    entity.updatedAt = entity.validUntil;
    await this.persist();
    return true;
  }

  async addAuditLog(log: Omit<MemoryAuditLog, 'id' | 'createdAt'>): Promise<MemoryAuditLog> {
    const full: MemoryAuditLog = {
      ...log,
      id: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
    };
    this.data.auditLogs.push(full);
    await this.persist();
    return full;
  }

  async listAuditLogs(userId: string, limit = 30): Promise<MemoryAuditLog[]> {
    return this.data.auditLogs
      .filter((l) => l.userId === userId)
      .slice(-limit)
      .reverse();
  }
}
