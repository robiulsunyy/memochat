const TOKEN_KEY = 'memochat_jwt_token';

const state = {
  token: localStorage.getItem(TOKEN_KEY) || '',
  user: null,
  provider: 'gemini',
  conversations: [],
  activeConversationId: null,
  messages: [],
  memories: [],
  entities: [],
  auditLogs: [],
  authMode: 'login',
  sending: false,
};

const $ = (id) => document.getElementById(id);

function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => el.classList.add('hidden'), 3200);
}

async function apiFetch(url, options = {}) {
  const headers = {
    'Content-Type': 'application/json',
    ...(options.headers || {}),
  };
  if (state.token) {
    headers.Authorization = `Bearer ${state.token}`;
  }
  const res = await fetch(url, { ...options, headers });
  if (res.status === 401 && state.token) {
    signOut();
    throw new Error('Session expired. Please sign in again.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function openSidebar() {
  $('inspectorPanel').classList.remove('open');
  $('sidebarPanel').classList.add('open');
  $('drawerBackdrop').classList.remove('hidden');
}

function openInspector() {
  $('sidebarPanel').classList.remove('open');
  $('inspectorPanel').classList.add('open');
  $('drawerBackdrop').classList.remove('hidden');
}

function closeDrawers() {
  $('sidebarPanel').classList.remove('open');
  $('inspectorPanel').classList.remove('open');
  $('drawerBackdrop').classList.add('hidden');
}

function signOut() {
  closeDrawers();
  state.token = '';
  state.user = null;
  state.conversations = [];
  state.activeConversationId = null;
  state.messages = [];
  localStorage.removeItem(TOKEN_KEY);
  $('appShell').classList.add('hidden');
  $('authGate').classList.remove('hidden');
}

function setAuthMode(mode) {
  state.authMode = mode;
  $('tabLogin').classList.toggle('active', mode === 'login');
  $('tabRegister').classList.toggle('active', mode === 'register');
  $('nameFieldGroup').classList.toggle('hidden', mode === 'login');
  $('authName').required = mode === 'register';
  $('authSubmitBtn').textContent = mode === 'login' ? 'Sign In' : 'Create Account';
  $('authError').classList.add('hidden');
}

async function handleAuthSubmit(e) {
  e.preventDefault();
  const errEl = $('authError');
  errEl.classList.add('hidden');

  const email = $('authEmail').value.trim();
  const password = $('authPassword').value;
  const name = $('authName').value.trim();

  try {
    const endpoint = state.authMode === 'register' ? '/api/auth/register' : '/api/auth/login';
    const payload = state.authMode === 'register' ? { email, password, name } : { email, password };
    const data = await apiFetch(endpoint, { method: 'POST', body: JSON.stringify(payload) });

    state.token = data.token;
    state.user = data.user;
    localStorage.setItem(TOKEN_KEY, data.token);
    await enterWorkspace();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
}

async function enterWorkspace() {
  $('authGate').classList.add('hidden');
  $('appShell').classList.remove('hidden');

  $('userName').textContent = state.user.name;
  $('userEmail').textContent = state.user.email;
  $('userAvatar').textContent = (state.user.name || 'U').slice(0, 1).toUpperCase();

  await Promise.all([loadHealth(), loadConversations(), loadMemories()]);
}

async function loadHealth() {
  try {
    const h = await fetch('/api/health').then((r) => r.json());
    $('statStorage').textContent = h.storageMode === 'postgres-pgvector' ? 'Neon pgvector' : h.storageMode;
    $('statCache').textContent = `${h.cache.backend} (${Math.round(h.cache.hitRate * 100)}%)`;
    $('statWorker').textContent = `${h.worker.mode} (${h.worker.pending})`;
    $('cacheBadge').textContent = h.cache.backend === 'redis' ? 'Redis Cache' : 'LRU Cache';
    $('modelBadge').textContent =
      state.provider === 'gemini'
        ? h.llm.geminiConfigured
          ? h.llm.geminiChatModel
          : 'Gemini (Key Needed)'
        : h.llm.selfHostedModel;
  } catch {
    // ignore transient poll errors
  }
}

async function loadConversations() {
  const data = await apiFetch(`/api/users/${state.user.id}/conversations`);
  state.conversations = data.conversations || [];
  renderConversations();
  if (!state.activeConversationId && state.conversations.length > 0) {
    await selectConversation(state.conversations[0].id);
  }
}

function renderConversations() {
  const list = $('conversationList');
  if (state.conversations.length === 0) {
    list.innerHTML = `<div class="empty-list">No conversations yet. Click "+ New Chat" to begin.</div>`;
    return;
  }
  list.innerHTML = '';
  for (const c of state.conversations) {
    const btn = document.createElement('button');
    btn.className = `conv-item ${c.id === state.activeConversationId ? 'active' : ''}`;
    btn.type = 'button';
    btn.innerHTML = `
      <div class="conv-title">${escapeHtml(c.title)}</div>
      <div class="conv-date">${new Date(c.updatedAt).toLocaleString()}</div>
    `;
    btn.addEventListener('click', () => selectConversation(c.id));
    list.appendChild(btn);
  }
}

async function selectConversation(conversationId) {
  state.activeConversationId = conversationId;
  renderConversations();
  closeDrawers();
  const data = await apiFetch(`/api/users/${state.user.id}/conversations/${conversationId}/messages`);
  $('activeConvTitle').textContent = data.conversation.title;
  state.messages = data.messages || [];
  renderMessages();
}

async function createNewConversation() {
  const data = await apiFetch(`/api/users/${state.user.id}/conversations`, {
    method: 'POST',
    body: JSON.stringify({ title: 'New Conversation' }),
  });
  state.activeConversationId = data.conversation.id;
  state.messages = [];
  $('activeConvTitle').textContent = data.conversation.title;
  closeDrawers();
  await loadConversations();
  renderMessages();
}

function renderMessages() {
  const container = $('messagesContainer');
  if (state.messages.length === 0) {
    container.innerHTML = `
      <div class="empty-chat">
        <img src="/logo.jpeg" alt="MemoChat" class="empty-logo" />
        <h3>Start a Persistent Memory Conversation</h3>
        <p>Every message is grounded in your personal vector memories and structured knowledge graph, then processed asynchronously in the background.</p>
      </div>
    `;
    return;
  }
  container.innerHTML = '';
  for (const m of state.messages) {
    const row = document.createElement('div');
    row.className = `msg-row ${m.role}${m.isError ? ' error' : ''}`;
    const metaParts = [];
    if (m.provider) metaParts.push(`<span>${escapeHtml(m.provider)}</span>`);
    if (m.latencyMs) metaParts.push(`<span>${m.latencyMs}ms</span>`);
    if (m.retrievedMemoryIds && m.retrievedMemoryIds.length > 0) {
      metaParts.push(`<span>${m.retrievedMemoryIds.length} memories injected</span>`);
    }
    const bubbleHtml =
      m.role === 'assistant' && !m.isError ? formatMarkdown(m.content) : escapeHtml(m.content);
    row.innerHTML = `
      <div class="msg-bubble">${bubbleHtml}</div>
      ${metaParts.length ? `<div class="msg-meta">${metaParts.join('')}</div>` : ''}
    `;
    container.appendChild(row);
  }
  container.scrollTop = container.scrollHeight;
}

async function handleChatSubmit(e) {
  e.preventDefault();
  if (state.sending) return;
  const input = $('chatInput');
  const message = input.value.trim();
  if (!message) return;

  input.value = '';
  state.sending = true;
  $('sendBtn').disabled = true;

  state.messages.push({ role: 'user', content: message });
  const assistantDraft = { role: 'assistant', content: 'Thinking...', retrievedMemoryIds: [] };
  state.messages.push(assistantDraft);
  renderMessages();

  try {
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${state.token}`,
      },
      body: JSON.stringify({
        conversationId: state.activeConversationId || undefined,
        message,
        provider: state.provider,
        stream: true,
      }),
    });

    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      throw new Error(errJson.error || `Chat failed (${res.status})`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    assistantDraft.content = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split('\n\n');
      buffer = blocks.pop() || '';

      for (const block of blocks) {
        const lines = block.split('\n');
        let eventName = 'message';
        let dataStr = '';
        for (const line of lines) {
          if (line.startsWith('event:')) eventName = line.slice(6).trim();
          if (line.startsWith('data:')) dataStr += line.slice(5).trim();
        }
        if (!dataStr) continue;
        const payload = JSON.parse(dataStr);

        if (eventName === 'meta') {
          state.activeConversationId = payload.conversationId;
          assistantDraft.retrievedMemoryIds = (payload.retrievedMemories || []).map((r) => r.memory.id);
          $('chatStatusLine').textContent = `Injected ${payload.retrievedMemories?.length || 0} memories & ${
            payload.retrievedEntities?.length || 0
          } graph entities (${payload.cacheHit ? 'Cache HIT' : 'DB Sync'})`;
        } else if (eventName === 'token') {
          assistantDraft.content += payload.token || '';
          renderMessages();
        } else if (eventName === 'done') {
          assistantDraft.provider = payload.providerUsed;
          assistantDraft.latencyMs = payload.latencyMs;
          renderMessages();
          await loadConversations();
          setTimeout(() => {
            loadMemories();
            loadHealth();
          }, 1200);
        } else if (eventName === 'error') {
          assistantDraft.content = `Error (${payload.code || 'LLM'}): ${payload.message}`;
          assistantDraft.isError = true;
          renderMessages();
        }
      }
    }
  } catch (err) {
    assistantDraft.content = err.message;
    assistantDraft.isError = true;
    renderMessages();
  } finally {
    state.sending = false;
    $('sendBtn').disabled = false;
  }
}

async function loadMemories() {
  if (!state.user) return;
  const includeInactive = $('includeInactiveToggle').checked;
  const data = await apiFetch(
    `/api/users/${state.user.id}/memories?includeInactive=${includeInactive}`
  );
  state.memories = data.memories || [];
  state.entities = data.entities || [];
  state.auditLogs = data.auditLogs || [];

  $('memCount').textContent = String(state.memories.length);
  const mobileMemCount = $('mobileMemCount');
  if (mobileMemCount) mobileMemCount.textContent = String(state.memories.length);
  $('entityCount').textContent = String(state.entities.length);

  renderMemories();
  renderEntities();
  renderAudit();
}

function renderMemories() {
  const list = $('memoriesList');
  if (state.memories.length === 0) {
    list.innerHTML = `<div class="empty-list">No persistent memories stored yet.</div>`;
    return;
  }
  list.innerHTML = '';
  for (const m of state.memories) {
    const card = document.createElement('div');
    card.className = `mem-card ${m.status !== 'active' ? 'inactive' : ''}`;
    card.innerHTML = `
      <div class="mem-card-top">
        <div class="tag-row">
          <span class="tag tag-green">${escapeHtml(m.category)}</span>
          <span class="tag tag-gold">${escapeHtml(m.memoryType || 'semantic')}</span>
          ${m.status !== 'active' ? `<span class="tag tag-muted">${escapeHtml(m.status)}</span>` : ''}
        </div>
        <span style="font-size:0.72rem;color:var(--ink-muted)">imp ${Number(m.importance).toFixed(2)}</span>
      </div>
      <div class="mem-content">${escapeHtml(m.content)}</div>
      <div class="mem-footer">
        <span>Accessed ${m.accessCount || 0}x</span>
        <div class="mem-actions">
          ${
            m.status === 'active'
              ? `<button class="icon-action" data-edit="${m.id}">Edit</button>
                 <button class="icon-action delete" data-del="${m.id}">Delete</button>`
              : ''
          }
        </div>
      </div>
    `;
    const editBtn = card.querySelector('[data-edit]');
    const delBtn = card.querySelector('[data-del]');
    if (editBtn) {
      editBtn.addEventListener('click', async () => {
        const updated = prompt('Edit memory content:', m.content);
        if (!updated || updated.trim() === m.content) return;
        await apiFetch(`/api/users/${state.user.id}/memories/${m.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ content: updated.trim() }),
        });
        showToast('Memory updated & re-embedded');
        await loadMemories();
      });
    }
    if (delBtn) {
      delBtn.addEventListener('click', async () => {
        await apiFetch(`/api/users/${state.user.id}/memories/${m.id}`, { method: 'DELETE' });
        showToast('Memory removed');
        await loadMemories();
      });
    }
    list.appendChild(card);
  }
}

function renderEntities() {
  const list = $('entitiesList');
  if (state.entities.length === 0) {
    list.innerHTML = `<div class="empty-list">No knowledge graph triplets extracted yet.</div>`;
    return;
  }
  list.innerHTML = '';
  for (const e of state.entities) {
    const card = document.createElement('div');
    card.className = 'mem-card';
    card.innerHTML = `
      <div class="entity-triplet">(${escapeHtml(e.subject)}) --[${escapeHtml(e.predicate)}]--> (${escapeHtml(e.object)})</div>
      <div class="mem-footer">
        <span>Confidence ${(Number(e.confidence) * 100).toFixed(0)}%</span>
        <button class="icon-action delete" type="button">Expire</button>
      </div>
    `;
    card.querySelector('button').addEventListener('click', async () => {
      await apiFetch(`/api/users/${state.user.id}/entities/${e.id}`, { method: 'DELETE' });
      showToast('Entity triplet expired');
      await loadMemories();
    });
    list.appendChild(card);
  }
}

function renderAudit() {
  const list = $('auditList');
  if (state.auditLogs.length === 0) {
    list.innerHTML = `<div class="empty-list">No audit events recorded yet.</div>`;
    return;
  }
  list.innerHTML = '';
  for (const log of state.auditLogs) {
    const card = document.createElement('div');
    card.className = 'mem-card';
    card.innerHTML = `
      <div class="mem-card-top">
        <span class="tag tag-gold">${escapeHtml(log.action)}</span>
        <span style="font-size:0.7rem;color:var(--ink-muted)">${new Date(log.createdAt).toLocaleTimeString()}</span>
      </div>
      <div class="mem-content" style="font-size:0.78rem;font-family:'JetBrains Mono',monospace;">
        ${escapeHtml(JSON.stringify(log.details))}
      </div>
    `;
    list.appendChild(card);
  }
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatMarkdown(str) {
  return escapeHtml(str)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|\s)\*([^*]+)\*(?=\s|[.,!?:;]|$)/g, '$1<em>$2</em>');
}

// Event Wiring
$('openSidebarBtn').addEventListener('click', openSidebar);
$('closeSidebarBtn').addEventListener('click', closeDrawers);
$('openInspectorBtn').addEventListener('click', openInspector);
$('closeInspectorBtn').addEventListener('click', closeDrawers);
$('drawerBackdrop').addEventListener('click', closeDrawers);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeDrawers();
});

$('tabLogin').addEventListener('click', () => setAuthMode('login'));
$('tabRegister').addEventListener('click', () => setAuthMode('register'));
$('authForm').addEventListener('submit', handleAuthSubmit);
$('logoutBtn').addEventListener('click', signOut);
$('newChatBtn').addEventListener('click', createNewConversation);
$('chatForm').addEventListener('submit', handleChatSubmit);
$('includeInactiveToggle').addEventListener('change', loadMemories);

$('chatInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    $('chatForm').requestSubmit();
  }
});

document.querySelectorAll('.seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.provider = btn.dataset.provider;
    document.querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
    loadHealth();
  });
});

document.querySelectorAll('.insp-tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    const target = tab.dataset.tab;
    document.querySelectorAll('.insp-tab').forEach((t) => t.classList.toggle('active', t === tab));
    $('tabPanelMemories').classList.toggle('hidden', target !== 'memories');
    $('tabPanelEntities').classList.toggle('hidden', target !== 'entities');
    $('tabPanelAudit').classList.toggle('hidden', target !== 'audit');
  });
});

$('toggleAddMemBtn').addEventListener('click', () => {
  $('addMemoryForm').classList.toggle('hidden');
});

$('addMemoryForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const content = $('newMemContent').value.trim();
  if (!content) return;
  await apiFetch(`/api/users/${state.user.id}/memories`, {
    method: 'POST',
    body: JSON.stringify({
      content,
      category: $('newMemCategory').value,
      memoryType: $('newMemType').value,
    }),
  });
  $('newMemContent').value = '';
  $('addMemoryForm').classList.add('hidden');
  showToast('Persistent memory saved');
  await loadMemories();
});

$('compactBtn').addEventListener('click', async () => {
  try {
    const res = await apiFetch(`/api/users/${state.user.id}/memories/compact`, {
      method: 'POST',
      body: JSON.stringify({ provider: state.provider, force: true }),
    });
    const c = res.compaction;
    showToast(`Compacted ${c.episodicCompacted} episodic -> ${c.semanticCreated} semantic`);
    await loadMemories();
  } catch (err) {
    showToast(err.message);
  }
});

$('gdprPurgeBtn').addEventListener('click', async () => {
  if (!confirm('GDPR Article 17 Erasure: Permanently delete your account, conversations, memories, and knowledge graph?')) {
    return;
  }
  await apiFetch('/api/auth/me', { method: 'DELETE' });
  showToast('All user data permanently purged');
  signOut();
});

// Boot
async function boot() {
  if (!state.token) {
    $('authGate').classList.remove('hidden');
    return;
  }
  try {
    const data = await apiFetch('/api/auth/me');
    state.user = data.user;
    await enterWorkspace();
  } catch {
    signOut();
  }
}

boot();
