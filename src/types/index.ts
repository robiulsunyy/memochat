export type MemoryCategory = 'fact' | 'preference' | 'goal' | 'episodic' | 'constraint';
export type MemoryType = 'episodic' | 'semantic';
export type MemoryStatus = 'active' | 'superseded' | 'compacted' | 'deleted';
export type LLMProviderMode = 'gemini' | 'self-hosted';
export type UserRole = 'user' | 'admin';

export interface UserProfile {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  avatarColor: string;
  bio: string;
  createdAt: string;
}

export interface UserRecord extends UserProfile {
  passwordHash: string;
}

export interface Conversation {
  id: string;
  userId: string;
  title: string;
  rollingSummary: string;
  createdAt: string;
  updatedAt: string;
}

export interface ChatMessage {
  id: string;
  conversationId: string;
  userId: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  provider?: string;
  latencyMs?: number;
  retrievedMemoryIds?: string[];
  createdAt: string;
}

export interface UserMemory {
  id: string;
  userId: string;
  category: MemoryCategory;
  memoryType: MemoryType;
  content: string;
  embedding: number[];
  importance: number; // 0.0 to 1.0
  status: MemoryStatus;
  supersededBy?: string | null;
  sourceConversationId?: string | null;
  validFrom: string;
  validUntil?: string | null;
  accessCount: number;
  compactedFrom?: string[];
  createdAt: string;
  updatedAt: string;
  lastAccessedAt: string;
}

export interface MemoryEntity {
  id: string;
  userId: string;
  subject: string;
  predicate: string;
  object: string;
  confidence: number;
  sourceMemoryId?: string | null;
  validFrom: string;
  validUntil?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RetrievedMemory {
  memory: Omit<UserMemory, 'embedding'>;
  similarityScore: number;
  recencyScore: number;
  importanceScore: number;
  finalScore: number;
}

export interface MemoryAuditLog {
  id: string;
  userId: string;
  memoryId?: string | null;
  action: 'INSERT' | 'UPDATE' | 'SUPERSEDE' | 'COMPACT' | 'DELETE' | 'RETRIEVE' | 'GDPR_PURGE';
  details: Record<string, unknown>;
  createdAt: string;
}

export interface ExtractedEntityTriplet {
  subject: string;
  predicate: string;
  object: string;
  confidence?: number;
}

export interface ExtractedMemoryCandidate {
  category: MemoryCategory;
  memoryType: MemoryType;
  content: string;
  importance: number;
  supersedesTopic?: string;
  validUntil?: string | null;
  entities?: ExtractedEntityTriplet[];
}

export interface ChatTurnResult {
  conversationId: string;
  userMessage: ChatMessage;
  assistantMessage: ChatMessage;
  retrievedMemories: RetrievedMemory[];
  retrievedEntities: MemoryEntity[];
  providerUsed: string;
  latencyMs: number;
  memoryExtractionQueued: boolean;
}
