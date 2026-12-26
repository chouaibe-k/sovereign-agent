const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { SESSIONS_DIR, ensureDataDirs } = require('./config');

function sessionFilePath(id) {
  const safe = String(id).replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safe) throw new Error('Invalid session id');
  return path.join(SESSIONS_DIR, `${safe}.json`);
}

function createSession({ title = 'New Session', provider, model, workspaceDir } = {}) {
  ensureDataDirs();
  const now = new Date().toISOString();
  const session = {
    id: crypto.randomUUID(),
    title,
    provider: provider || null,
    model: model || null,
    workspaceDir: workspaceDir || null,
    createdAt: now,
    updatedAt: now,
    messages: [], // OpenAI-style conversation messages + UI timeline events
    timeline: []  // Structured events for clean UI replay (user, assistant, thinking, tool_call, tool_result, error)
  };
  saveSession(session);
  return session;
}

function saveSession(session) {
  ensureDataDirs();
  session.updatedAt = new Date().toISOString();
  const filePath = sessionFilePath(session.id);
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(session, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
  return session;
}

function loadSession(id) {
  ensureDataDirs();
  const filePath = sessionFilePath(id);
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function listSessions() {
  ensureDataDirs();
  const files = fs.readdirSync(SESSIONS_DIR).filter((f) => f.endsWith('.json'));
  const items = [];
  for (const file of files) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(SESSIONS_DIR, file), 'utf8'));
      items.push({
        id: data.id,
        title: data.title || 'Untitled Session',
        provider: data.provider || null,
        model: data.model || null,
        workspaceDir: data.workspaceDir || null,
        messageCount: Array.isArray(data.messages) ? data.messages.length : 0,
        createdAt: data.createdAt,
        updatedAt: data.updatedAt
      });
    } catch {
      // Ignore corrupt session files
    }
  }
  items.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  return items;
}

function updateSessionMeta(id, patch) {
  const session = loadSession(id);
  if (!session) return null;
  if (typeof patch.title === 'string' && patch.title.trim()) {
    session.title = patch.title.trim().slice(0, 120);
  }
  if (typeof patch.provider === 'string') {
    session.provider = patch.provider;
  }
  if (typeof patch.model === 'string') {
    session.model = patch.model;
  }
  if (typeof patch.workspaceDir === 'string') {
    session.workspaceDir = patch.workspaceDir;
  }
  return saveSession(session);
}

function loadAllSessionsFull() {
  ensureDataDirs();
  const files = fs.readdirSync(SESSIONS_DIR).filter((f) => f.endsWith('.json'));
  const items = [];
  for (const file of files) {
    try {
      items.push(JSON.parse(fs.readFileSync(path.join(SESSIONS_DIR, file), 'utf8')));
    } catch {
      // Ignore corrupt files
    }
  }
  items.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  return items;
}

function upsertSession(id, incoming) {
  ensureDataDirs();
  const existing = loadSession(id);
  const now = new Date().toISOString();
  const merged = {
    ...(existing || {}),
    ...(incoming || {}),
    id,
    title: String(incoming?.title || existing?.title || 'New Session').slice(0, 120),
    messages: Array.isArray(incoming?.messages) ? incoming.messages : existing?.messages || [],
    timeline: Array.isArray(incoming?.timeline) ? incoming.timeline : existing?.timeline || [],
    createdAt: incoming?.createdAt || existing?.createdAt || now,
    updatedAt: incoming?.updatedAt || now
  };
  const filePath = sessionFilePath(id);
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(merged, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
  return merged;
}

function deleteSession(id) {
  ensureDataDirs();
  const filePath = sessionFilePath(id);
  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
    return true;
  }
  return false;
}

module.exports = {
  createSession,
  saveSession,
  loadSession,
  listSessions,
  loadAllSessionsFull,
  upsertSession,
  updateSessionMeta,
  deleteSession
};
