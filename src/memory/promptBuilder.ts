import { LLMChatMessage } from '../llm/router.js';
import { ChatMessage, MemoryEntity, RetrievedMemory, UserProfile } from '../types/index.js';

export function buildChatMessages(params: {
  user: UserProfile;
  retrievedMemories: RetrievedMemory[];
  retrievedEntities?: MemoryEntity[];
  recentHistory: ChatMessage[];
  rollingSummary?: string;
  currentUserMessage: string;
}): LLMChatMessage[] {
  const {
    user,
    retrievedMemories,
    retrievedEntities = [],
    recentHistory,
    rollingSummary,
    currentUserMessage,
  } = params;

  const memoryLines =
    retrievedMemories.length > 0
      ? retrievedMemories
          .map(
            (r, idx) =>
              `${idx + 1}. [${r.memory.category.toUpperCase()}/${r.memory.memoryType} | score=${r.finalScore.toFixed(2)}] ${r.memory.content}`
          )
          .join('\n')
      : 'None yet.';

  const entityLines =
    retrievedEntities.length > 0
      ? retrievedEntities
          .map((e) => `- (${e.subject}) --[${e.predicate}]--> (${e.object})`)
          .join('\n')
      : '';

  const systemPrompt = [
    `You are MemoChat, a warm, concise, and intelligent personal AI assistant inside a production consumer mobile app.`,
    `You are chatting with ${user.name}.`,
    ``,
    `## Rules for Using Persistent Memory`,
    `- Use the user's known persistent memories and structured knowledge graph naturally to personalize your answers (diet, location, goals, formatting preferences, constraints).`,
    `- Follow any explicit response-style preference stored in memory (e.g., bullet points, concise replies).`,
    `- Never invent facts that are not in the memories, knowledge graph, or current conversation.`,
    `- Do not robotically announce "According to my database..." unless the user explicitly asks what you remember.`,
    ``,
    `## Known Persistent User Memories`,
    memoryLines,
    entityLines ? `\n## Structured Knowledge Graph Entities\n${entityLines}` : '',
    rollingSummary ? `\n## Earlier Conversation Summary\n${rollingSummary}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  const messages: LLMChatMessage[] = [{ role: 'system', content: systemPrompt }];

  for (const msg of recentHistory.slice(-8)) {
    if (msg.role === 'user' || msg.role === 'assistant') {
      messages.push({ role: msg.role, content: msg.content });
    }
  }

  messages.push({ role: 'user', content: currentUserMessage });
  return messages;
}
