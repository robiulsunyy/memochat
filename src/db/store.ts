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

export interface CreateUserInput {
  id?: string;
  email: string;
  passwordHash: string;
  name: string;
  role?: UserRole;
  avatarColor?: string;
  bio?: string;
}

export interface CreateMemoryInput {
  userId: string;
  category: MemoryCategory;
  memoryType?: MemoryType;
  content: string;
  embedding: number[];
  importance: number;
  sourceConversationId?: string | null;
  validFrom?: string;
  validUntil?: string | null;
  compactedFrom?: string[];
}

export interface UpsertEntityInput {
  userId: string;
  subject: string;
  predicate: string;
  object: string;
  confidence?: number;
  sourceMemoryId?: string | null;
}

export interface IMemoryStore {
  readonly mode: 'postgres-pgvector' | 'local-json-vector';
  init(): Promise<void>;

  // Users & Auth (No hardcoded seeders)
  createUser(input: CreateUserInput): Promise<UserProfile>;
  getUser(userId: string): Promise<UserProfile | null>;
  getUserByEmail(email: string): Promise<UserRecord | null>;
  listUsers(): Promise<UserProfile[]>;
  purgeUserData(userId: string): Promise<boolean>;

  // Conversations & Messages
  listConversations(userId: string): Promise<Conversation[]>;
  createConversation(userId: string, title?: string): Promise<Conversation>;
  getConversation(conversationId: string, userId: string): Promise<Conversation | null>;
  updateConversationSummary(
    conversationId: string,
    userId: string,
    summary: string,
    title?: string
  ): Promise<void>;

  addMessage(msg: Omit<ChatMessage, 'id' | 'createdAt'>): Promise<ChatMessage>;
  getMessages(conversationId: string, userId: string, limit?: number): Promise<ChatMessage[]>;

  // Memories (Strict per-user isolation on every query)
  listMemories(userId: string, includeInactive?: boolean): Promise<UserMemory[]>;
  createMemory(input: CreateMemoryInput): Promise<UserMemory>;
  updateMemoryContent(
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
  ): Promise<UserMemory | null>;
  markMemoryStatus(
    memoryId: string,
    userId: string,
    status: MemoryStatus,
    supersededBy?: string | null
  ): Promise<boolean>;
  touchMemories(memoryIds: string[], userId: string): Promise<void>;

  // Vector similarity search scoped strictly to userId + temporal validity
  searchMemoriesByVector(
    userId: string,
    queryEmbedding: number[],
    topK: number
  ): Promise<Array<{ memory: UserMemory; similarity: number }>>;

  // Knowledge Graph Entities
  upsertEntity(input: UpsertEntityInput): Promise<MemoryEntity>;
  listEntities(userId: string, activeOnly?: boolean): Promise<MemoryEntity[]>;
  expireEntity(entityId: string, userId: string): Promise<boolean>;

  // Audit logs
  addAuditLog(log: Omit<MemoryAuditLog, 'id' | 'createdAt'>): Promise<MemoryAuditLog>;
  listAuditLogs(userId: string, limit?: number): Promise<MemoryAuditLog[]>;
}
