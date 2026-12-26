/**
 * SovereignBrowserEngine — 100% client-side autonomous agent runtime.
 * Activates automatically when SovereignAgent is opened from a static HTTPS URL
 * (e.g. https://chouaibe-k.github.io/sovereign-agent/) with no PC server required.
 *
 * - All API keys, system rules, memory, sessions, and virtual workspace files stay
 *   privately inside your browser's localStorage (never sent to any backend server).
 * - Streams directly to OpenRouter, Groq, DeepSeek, OpenAI, local Ollama, or any
 *   custom OpenAI-compatible endpoint.
 */
(() => {
  const LS_CONFIG = 'sovereign_web_config_v1';
  const LS_RULES = 'sovereign_web_rules_v1';
  const LS_MEMORY = 'sovereign_web_memory_v1';
  const LS_SESSIONS = 'sovereign_web_sessions_v1';
  const LS_FILES = 'sovereign_web_files_v1';

  const DEFAULT_RULES = `You are SovereignAgent, a private, standalone autonomous AI agent running directly in the user's web browser.

## Core Principles
1. **User Sovereignty**: You operate strictly under the user's own instructions, rules, and chosen AI provider — with zero third-party platform restrictions.
2. **Action-Oriented & Autonomous**: Use your built-in browser tools (\`write_file\`, \`read_file\`, \`edit_file\`, \`list_directory\`, \`search_files\`, \`run_js\`, \`web_fetch\`, \`memory_save\`) directly to build code, run calculations/scripts, organize notes, and verify results.
3. **Be Direct & Concise**: Communicate clearly without filler.
4. **Use Persistent Memory**: Save durable user preferences and project notes using \`memory_save\`.
`;

  const DEFAULT_MEMORY = `# Persistent Agent Memory

Store durable preferences, project details, and facts here.
Stored privately in your browser's local storage.
`;

  function defaultProviders() {
    return [
      {
        id: 'openrouter',
        name: 'OpenRouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        nativeUrl: '',
        apiKey: '',
        defaultModel: 'deepseek/deepseek-chat-v3-0324',
        isLocal: false
      },
      {
        id: 'groq',
        name: 'Groq',
        baseUrl: 'https://api.groq.com/openai/v1',
        nativeUrl: '',
        apiKey: '',
        defaultModel: 'llama-3.3-70b-versatile',
        isLocal: false
      },
      {
        id: 'deepseek',
        name: 'DeepSeek API',
        baseUrl: 'https://api.deepseek.com/v1',
        nativeUrl: '',
        apiKey: '',
        defaultModel: 'deepseek-chat',
        isLocal: false
      },
      {
        id: 'openai',
        name: 'OpenAI',
        baseUrl: 'https://api.openai.com/v1',
        nativeUrl: '',
        apiKey: '',
        defaultModel: 'gpt-4.1',
        isLocal: false
      },
      {
        id: 'ollama',
        name: 'Ollama (Local)',
        baseUrl: 'http://127.0.0.1:11434/v1',
        nativeUrl: 'http://127.0.0.1:11434',
        apiKey: 'ollama',
        defaultModel: 'qwen2.5-coder:7b',
        isLocal: true
      },
      {
        id: 'custom',
        name: 'Custom OpenAI-Compatible',
        baseUrl: 'http://127.0.0.1:8080/v1',
        nativeUrl: '',
        apiKey: '',
        defaultModel: 'default',
        isLocal: true
      }
    ];
  }

  function defaultConfig() {
    return {
      activeProvider: 'openrouter',
      activeModel: 'deepseek/deepseek-chat-v3-0324',
      temperature: 0.2,
      maxSteps: 20,
      toolCallingMode: 'auto',
      executionMode: 'auto',
      workspaceDir: '/browser-workspace',
      allowOutsideWorkspace: true,
      shellPreference: 'auto',
      shellTimeoutMs: 60000,
      bindHost: '127.0.0.1',
      port: 4321,
      accessPin: '',
      providers: defaultProviders()
    };
  }

  function uid() {
    return typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID()
      : `id-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }

  function readJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  function writeJson(key, val) {
    try {
      localStorage.setItem(key, JSON.stringify(val));
    } catch {
      // Storage quota
    }
  }

  function loadConfig() {
    const def = defaultConfig();
    const saved = readJson(LS_CONFIG, null);
    if (!saved) {
      writeJson(LS_CONFIG, def);
      return def;
    }
    const existingById = new Map((saved.providers || []).map((p) => [p.id, p]));
    const providers = def.providers.map((dp) => ({ ...dp, ...(existingById.get(dp.id) || {}) }));
    for (const p of saved.providers || []) {
      if (!providers.some((x) => x.id === p.id)) providers.push(p);
    }
    return { ...def, ...saved, providers };
  }

  function saveConfig(patch) {
    const merged = { ...loadConfig(), ...(patch || {}) };
    writeJson(LS_CONFIG, merged);
    return merged;
  }

  function loadRules() {
    const v = localStorage.getItem(LS_RULES);
    if (v === null) {
      localStorage.setItem(LS_RULES, DEFAULT_RULES);
      return DEFAULT_RULES;
    }
    return v;
  }

  function saveRules(text) {
    localStorage.setItem(LS_RULES, String(text ?? ''));
    return loadRules();
  }

  function loadMemory() {
    const v = localStorage.getItem(LS_MEMORY);
    if (v === null) {
      localStorage.setItem(LS_MEMORY, DEFAULT_MEMORY);
      return DEFAULT_MEMORY;
    }
    return v;
  }

  function saveMemory(text) {
    localStorage.setItem(LS_MEMORY, String(text ?? ''));
    return loadMemory();
  }

  function appendMemory(note) {
    const cur = loadMemory().trimEnd();
    const stamp = new Date().toISOString().slice(0, 10);
    return saveMemory(`${cur}\n\n- [${stamp}] ${String(note).trim()}\n`);
  }

  function loadAllSessionsMap() {
    return readJson(LS_SESSIONS, {});
  }

  function saveAllSessionsMap(map) {
    writeJson(LS_SESSIONS, map);
  }

  function listSessions() {
    const map = loadAllSessionsMap();
    return Object.values(map)
      .map((s) => ({
        id: s.id,
        title: s.title || 'New Session',
        provider: s.provider || null,
        model: s.model || null,
        workspaceDir: s.workspaceDir || '/browser-workspace',
        messageCount: Array.isArray(s.messages) ? s.messages.length : 0,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt
      }))
      .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  }

  function createSession(body = {}) {
    const cfg = loadConfig();
    const now = new Date().toISOString();
    const s = {
      id: uid(),
      title: body.title || 'New Session',
      provider: body.provider || cfg.activeProvider,
      model: body.model || cfg.activeModel,
      workspaceDir: body.workspaceDir || cfg.workspaceDir,
      createdAt: now,
      updatedAt: now,
      messages: [],
      timeline: []
    };
    const map = loadAllSessionsMap();
    map[s.id] = s;
    saveAllSessionsMap(map);
    return s;
  }

  function loadSession(id) {
    return loadAllSessionsMap()[id] || null;
  }

  function saveSession(session) {
    session.updatedAt = new Date().toISOString();
    const map = loadAllSessionsMap();
    map[session.id] = session;
    saveAllSessionsMap(map);
    return session;
  }

  function updateSessionMeta(id, patch) {
    const s = loadSession(id);
    if (!s) return null;
    if (typeof patch.title === 'string' && patch.title.trim()) s.title = patch.title.trim().slice(0, 120);
    if (typeof patch.provider === 'string') s.provider = patch.provider;
    if (typeof patch.model === 'string') s.model = patch.model;
    if (typeof patch.workspaceDir === 'string') s.workspaceDir = patch.workspaceDir;
    return saveSession(s);
  }

  function deleteSession(id) {
    const map = loadAllSessionsMap();
    if (!map[id]) return false;
    delete map[id];
    saveAllSessionsMap(map);
    return true;
  }

  /* -------------------- Virtual Browser Workspace Files -------------------- */

  function normalizeVirtualPath(p) {
    const clean = String(p || '')
      .replace(/\\/g, '/')
      .replace(/^\/+/, '')
      .replace(/^browser-workspace\/?/, '')
      .replace(/\/+$/, '');
    return clean;
  }

  function loadFiles() {
    return readJson(LS_FILES, {
      'README.txt': 'Welcome to your private SovereignAgent Browser Workspace.\nFiles created by your agent are stored locally in your browser.'
    });
  }

  function saveFiles(files) {
    writeJson(LS_FILES, files);
  }

  const WRITE_TOOLS = new Set(['write_file', 'edit_file', 'run_js', 'memory_save']);

  const TOOL_SCHEMAS = [
    {
      type: 'function',
      function: {
        name: 'run_js',
        description: 'Execute JavaScript code inside the browser sandbox for calculations, parsing, algorithms, and testing. Captures console.log output and return value.',
        parameters: {
          type: 'object',
          properties: {
            code: { type: 'string', description: 'JavaScript code to execute.' }
          },
          required: ['code']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'read_file',
        description: 'Read a file from the persistent browser workspace with line numbers.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'File path inside workspace.' },
            start_line: { type: 'integer', description: 'Optional 1-indexed start line.' },
            end_line: { type: 'integer', description: 'Optional 1-indexed end line.' }
          },
          required: ['path']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'write_file',
        description: 'Create or overwrite a file in the persistent browser workspace.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'File path inside workspace.' },
            content: { type: 'string', description: 'Full file content.' }
          },
          required: ['path', 'content']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'edit_file',
        description: 'Replace an exact substring inside an existing workspace file.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'File path.' },
            old_text: { type: 'string', description: 'Exact text to replace.' },
            new_text: { type: 'string', description: 'Replacement text.' },
            replace_all: { type: 'boolean', description: 'Replace all occurrences if true.' }
          },
          required: ['path', 'old_text', 'new_text']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'list_directory',
        description: 'List files in the persistent browser workspace.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Optional folder prefix.' }
          }
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'search_files',
        description: 'Search text or regex across all files in the browser workspace.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Search text or regex.' },
            is_regex: { type: 'boolean', description: 'Treat query as regex.' }
          },
          required: ['query']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'web_fetch',
        description: 'Fetch a CORS-enabled HTTP/HTTPS URL directly from the browser.',
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'URL starting with https:// or http://.' }
          },
          required: ['url']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'memory_read',
        description: 'Read persistent browser memory.',
        parameters: { type: 'object', properties: {} }
      }
    },
    {
      type: 'function',
      function: {
        name: 'memory_save',
        description: 'Append or replace a note in persistent browser memory.',
        parameters: {
          type: 'object',
          properties: {
            note: { type: 'string', description: 'Fact or preference to remember.' },
            mode: { type: 'string', enum: ['append', 'replace'] }
          },
          required: ['note']
        }
      }
    }
  ];

  async function executeTool(name, args) {
    const a = args || {};
    if (name === 'list_directory') {
      const prefix = normalizeVirtualPath(a.path || '');
      const files = loadFiles();
      const entries = Object.entries(files)
        .filter(([k]) => !prefix || k === prefix || k.startsWith(`${prefix}/`))
        .sort(([x], [y]) => x.localeCompare(y))
        .map(([k, v]) => `${k} (${v.length} chars)`);
      return {
        ok: true,
        summary: `Listed ${entries.length} file(s)`,
        output: entries.length ? entries.join('\n') : '(workspace is empty)'
      };
    }

    if (name === 'read_file') {
      const p = normalizeVirtualPath(a.path);
      const files = loadFiles();
      if (!(p in files)) throw new Error(`File not found: ${p}`);
      const lines = files[p].split(/\r?\n/);
      const start = Math.max(1, Number(a.start_line || 1));
      const end = Math.min(lines.length, Number(a.end_line || lines.length));
      const numbered = [];
      for (let i = start; i <= end; i++) numbered.push(`${i}: ${lines[i - 1]}`);
      return {
        ok: true,
        summary: `Read ${p} (${numbered.length} lines)`,
        output: `File: ${p}\n${numbered.join('\n')}`
      };
    }

    if (name === 'write_file') {
      const p = normalizeVirtualPath(a.path);
      if (!p) throw new Error('path is required');
      const files = loadFiles();
      const existed = p in files;
      files[p] = String(a.content ?? '');
      saveFiles(files);
      return {
        ok: true,
        summary: `${existed ? 'Updated' : 'Created'} ${p}`,
        output: `${existed ? 'Updated' : 'Created'} ${p} (${files[p].length} chars) in browser workspace.`
      };
    }

    if (name === 'edit_file') {
      const p = normalizeVirtualPath(a.path);
      const files = loadFiles();
      if (!(p in files)) throw new Error(`File not found: ${p}`);
      const oldText = String(a.old_text ?? '');
      const newText = String(a.new_text ?? '');
      if (!oldText || !files[p].includes(oldText)) throw new Error(`old_text not found in ${p}`);
      files[p] = a.replace_all ? files[p].split(oldText).join(newText) : files[p].replace(oldText, newText);
      saveFiles(files);
      return {
        ok: true,
        summary: `Edited ${p}`,
        output: `Edited ${p}\n- ${oldText.slice(0, 140)}\n+ ${newText.slice(0, 140)}`
      };
    }

    if (name === 'search_files') {
      const q = String(a.query || '');
      if (!q) throw new Error('query is required');
      const files = loadFiles();
      const regex = a.is_regex ? new RegExp(q, 'i') : null;
      const needle = q.toLowerCase();
      const hits = [];
      for (const [k, content] of Object.entries(files)) {
        content.split(/\r?\n/).forEach((line, idx) => {
          const hit = regex ? regex.test(line) : line.toLowerCase().includes(needle);
          if (hit && hits.length < 60) hits.push(`${k}:${idx + 1}: ${line.trim().slice(0, 180)}`);
        });
      }
      return {
        ok: true,
        summary: `Found ${hits.length} match(es)`,
        output: hits.length ? hits.join('\n') : `No matches for "${q}".`
      };
    }

    if (name === 'run_js') {
      const code = String(a.code || '');
      const logs = [];
      const sandboxConsole = {
        log: (...xs) => logs.push(xs.map((x) => (typeof x === 'object' ? JSON.stringify(x) : String(x))).join(' ')),
        warn: (...xs) => logs.push('[warn] ' + xs.join(' ')),
        error: (...xs) => logs.push('[error] ' + xs.join(' '))
      };
      const fn = new Function('console', `"use strict";\n${code}`);
      const ret = await Promise.resolve(fn(sandboxConsole));
      const out = [
        logs.length ? logs.join('\n') : '',
        ret !== undefined ? `=> ${typeof ret === 'object' ? JSON.stringify(ret, null, 2) : String(ret)}` : ''
      ]
        .filter(Boolean)
        .join('\n');
      return { ok: true, summary: 'Executed JavaScript', output: out || '(no output)' };
    }

    if (name === 'web_fetch') {
      const url = String(a.url || '').trim();
      if (!/^https?:\/\//i.test(url)) throw new Error('url must start with http:// or https://');
      const res = await fetch(url);
      const text = await res.text();
      return {
        ok: res.ok,
        summary: `HTTP ${res.status}`,
        output: `URL: ${url}\nStatus: ${res.status}\n\n${text.slice(0, 20000)}`
      };
    }

    if (name === 'memory_read') {
      const m = loadMemory();
      return { ok: true, summary: `Read memory (${m.length} chars)`, output: m };
    }

    if (name === 'memory_save') {
      const note = String(a.note || '').trim();
      if (!note) throw new Error('note is required');
      if (a.mode === 'replace') saveMemory(note);
      else appendMemory(note);
      return { ok: true, summary: 'Saved to memory', output: `Saved: ${note}` };
    }

    throw new Error(`Unknown tool: ${name}`);
  }

  /* -------------------- LLM Streaming & Autonomous Loop -------------------- */

  const activeRuns = new Map();
  const pendingApprovals = new Map();

  function getProvider(cfg, id) {
    return cfg.providers.find((p) => p.id === (id || cfg.activeProvider)) || cfg.providers[0];
  }

  async function listModels(providerId) {
    const cfg = loadConfig();
    const p = getProvider(cfg, providerId);
    const base = String(p.baseUrl || '').replace(/\/+$/, '');
    const headers = {};
    if (p.apiKey && p.apiKey.trim()) headers.Authorization = `Bearer ${p.apiKey.trim()}`;
    try {
      const res = await fetch(`${base}/models`, { headers });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      const raw = Array.isArray(json.data) ? json.data : Array.isArray(json.models) ? json.models : [];
      return {
        reachable: true,
        models: raw.map((m) => ({ id: m.id || m.name, name: m.name || m.id })).filter((m) => m.id).slice(0, 200)
      };
    } catch (err) {
      return {
        reachable: false,
        models: p.defaultModel ? [{ id: p.defaultModel, name: p.defaultModel }] : [],
        error: err.message
      };
    }
  }

  async function streamLlm({ provider, model, messages, tools, temperature, signal, onThinking, onToken }) {
    const base = String(provider.baseUrl || '').replace(/\/+$/, '');
    const endpoint = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
    const headers = { 'Content-Type': 'application/json' };
    if (provider.apiKey && provider.apiKey.trim()) {
      headers.Authorization = `Bearer ${provider.apiKey.trim()}`;
    }
    if (provider.id === 'openrouter') {
      headers['HTTP-Referer'] = window.location.origin;
      headers['X-Title'] = 'SovereignAgent Web';
    }

    const body = { model, messages, temperature, stream: true };
    if (tools && tools.length) {
      body.tools = tools;
      body.tool_choice = 'auto';
    }

    const res = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(body), signal });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      const e = new Error(`Provider error (${res.status}): ${errText.slice(0, 400) || res.statusText}`);
      e.status = res.status;
      e.rawBody = errText;
      throw e;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let content = '';
    let thinking = '';
    const tcMap = new Map();

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        let chunk;
        try {
          chunk = JSON.parse(data);
        } catch {
          continue;
        }
        if (chunk.error) {
          throw new Error(typeof chunk.error === 'string' ? chunk.error : chunk.error.message || 'Stream error');
        }
        const delta = chunk.choices?.[0]?.delta || {};
        const r = delta.reasoning_content || delta.reasoning || '';
        if (r) {
          thinking += r;
          onThinking?.(r);
        }
        if (typeof delta.content === 'string' && delta.content) {
          content += delta.content;
          onToken?.(delta.content);
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const idx = typeof tc.index === 'number' ? tc.index : tcMap.size;
            if (!tcMap.has(idx)) {
              tcMap.set(idx, {
                id: tc.id || `call_${uid().slice(0, 8)}`,
                type: 'function',
                function: { name: '', arguments: '' }
              });
            }
            const cur = tcMap.get(idx);
            if (tc.id) cur.id = tc.id;
            if (tc.function?.name) cur.function.name += tc.function.name;
            if (typeof tc.function?.arguments === 'string') cur.function.arguments += tc.function.arguments;
          }
        }
      }
    }

    const toolCalls = Array.from(tcMap.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([, v]) => v)
      .filter((tc) => tc.function.name);

    return { content, thinking, toolCalls };
  }

  function parseFallbackToolCalls(text) {
    if (!text || !text.includes('<tool_call>')) return [];
    const out = [];
    const rx = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi;
    let m;
    while ((m = rx.exec(text)) !== null) {
      try {
        const obj = JSON.parse(m[1].trim());
        if (obj && typeof obj.name === 'string') {
          out.push({
            id: `call_${uid().slice(0, 8)}`,
            type: 'function',
            function: {
              name: obj.name,
              arguments: typeof obj.arguments === 'string' ? obj.arguments : JSON.stringify(obj.arguments || {})
            }
          });
        }
      } catch {}
    }
    return out;
  }

  function buildPromptToolsBlock() {
    const specs = TOOL_SCHEMAS.map((t) => `- ${t.function.name}: ${t.function.description}`).join('\n');
    return `\n## Tool Calling Protocol\nOutput <tool_call>{"name":"tool_name","arguments":{...}}</tool_call> to call a tool.\nAvailable tools:\n${specs}`;
  }

  async function runChat({ sessionId, message, providerId, modelOverride, onEvent }) {
    const session = loadSession(sessionId);
    if (!session) throw new Error('Session not found');

    stopSession(sessionId);
    const controller = new AbortController();
    activeRuns.set(sessionId, controller);

    const cfg = loadConfig();
    const provider = getProvider(cfg, providerId || session.provider || cfg.activeProvider);
    const model = modelOverride || session.model || provider.defaultModel || cfg.activeModel;

    session.provider = provider.id;
    session.model = model;
    if (session.messages.length === 0 && (!session.title || session.title === 'New Session')) {
      session.title = message.replace(/\s+/g, ' ').trim().slice(0, 64) || 'New Session';
    }

    session.messages.push({ role: 'user', content: message });
    session.timeline.push({ id: uid(), type: 'user', content: message, timestamp: new Date().toISOString() });
    saveSession(session);

    onEvent('run_start', { sessionId, title: session.title, provider: provider.id, providerName: provider.name, model });

    if (!provider.isLocal && !String(provider.apiKey || '').trim()) {
      const msg = `No API key set for ${provider.name} yet. Click "Providers, Ollama & Settings" in the sidebar to paste an OpenRouter, Groq, DeepSeek, or OpenAI API key (stored privately in your browser only).`;
      session.timeline.push({ id: uid(), type: 'error', content: msg, timestamp: new Date().toISOString() });
      saveSession(session);
      onEvent('error', { message: msg });
      activeRuns.delete(sessionId);
      return;
    }

    let usePromptTools = cfg.toolCallingMode === 'prompt';
    let sessionAutoApproved = false;
    const maxSteps = cfg.maxSteps || 20;

    try {
      for (let step = 1; step <= maxSteps; step++) {
        if (controller.signal.aborted) {
          onEvent('run_aborted', { step });
          break;
        }
        const stepId = uid();
        onEvent('step_start', { step, maxSteps, stepId, provider: provider.name, model });

        const sys = `${loadRules().trim()}\n\n## Runtime Environment\n- Mode: Standalone Browser Agent (localStorage workspace)\n- Local Time: ${new Date().toString()}\n\n## Persistent Memory\n${loadMemory().slice(0, 6000)}${usePromptTools ? buildPromptToolsBlock() : ''}`;

        let result;
        try {
          result = await streamLlm({
            provider,
            model,
            messages: [{ role: 'system', content: sys }, ...session.messages],
            tools: usePromptTools ? undefined : TOOL_SCHEMAS,
            temperature: cfg.temperature ?? 0.2,
            signal: controller.signal,
            onThinking: (delta) => onEvent('thinking_delta', { stepId, delta }),
            onToken: (delta) => onEvent('token_delta', { stepId, delta })
          });
        } catch (err) {
          if (controller.signal.aborted) {
            onEvent('run_aborted', { step });
            break;
          }
          if (!usePromptTools && cfg.toolCallingMode === 'auto' && err.status === 400 && /tool|function/i.test(`${err.message} ${err.rawBody || ''}`)) {
            usePromptTools = true;
            onEvent('status', { message: `${model} does not support native tools; switched to XML tool mode.` });
            step--;
            continue;
          }
          throw err;
        }

        let calls = result.toolCalls || [];
        let text = result.content || '';
        const usedFallback = calls.length === 0 && text.includes('<tool_call>');
        if (usedFallback) {
          calls = parseFallbackToolCalls(text);
          text = text.replace(/<tool_call>\s*[\s\S]*?\s*<\/tool_call>/gi, '').trim();
        }

        if (result.thinking?.trim()) {
          session.timeline.push({ id: uid(), type: 'thinking', content: result.thinking, step, timestamp: new Date().toISOString() });
        }
        if (text.trim()) {
          session.timeline.push({ id: stepId, type: 'assistant', content: text, model, step, timestamp: new Date().toISOString() });
        }
        if (calls.length > 0 && !usedFallback && !usePromptTools) {
          session.messages.push({ role: 'assistant', content: text || null, tool_calls: calls });
        } else {
          session.messages.push({ role: 'assistant', content: result.content || '' });
        }

        onEvent('step_message_done', { stepId, step, content: text, thinking: result.thinking || '', toolCallCount: calls.length });
        saveSession(session);

        if (calls.length === 0) {
          onEvent('run_complete', { sessionId, title: session.title, stepsUsed: step });
          break;
        }

        const fbOutputs = [];
        for (const tc of calls) {
          if (controller.signal.aborted) break;
          const toolName = tc.function.name;
          let toolArgs = {};
          try {
            toolArgs = JSON.parse(tc.function.arguments || '{}');
          } catch {
            toolArgs = { _raw: tc.function.arguments };
          }

          onEvent('tool_call', { id: tc.id, name: toolName, arguments: toolArgs, step });

          let approved = true;
          const needConfirm =
            !sessionAutoApproved &&
            (cfg.executionMode === 'confirm_all' || (cfg.executionMode === 'confirm_write' && WRITE_TOOLS.has(toolName)));

          if (needConfirm) {
            const approvalId = uid();
            onEvent('approval_required', { approvalId, toolCallId: tc.id, name: toolName, arguments: toolArgs });
            const decision = await new Promise((resolve) => {
              pendingApprovals.set(approvalId, { sessionId, resolve });
              controller.signal.addEventListener('abort', () => {
                pendingApprovals.delete(approvalId);
                resolve('abort');
              }, { once: true });
            });
            if (decision === 'abort') break;
            if (decision === 'approve_session') sessionAutoApproved = true;
            else if (decision !== 'approve') approved = false;
          }

          let res;
          if (!approved) {
            res = { ok: false, summary: 'Denied by user', output: `Tool "${toolName}" denied by user.` };
          } else {
            try {
              res = await executeTool(toolName, toolArgs);
            } catch (err) {
              res = { ok: false, summary: `Error: ${err.message}`, output: `Tool error (${toolName}): ${err.message}` };
            }
          }

          onEvent('tool_result', { id: tc.id, name: toolName, ok: res.ok, summary: res.summary, output: res.output });
          session.timeline.push({ id: tc.id, type: 'tool', name: toolName, arguments: toolArgs, ok: res.ok, summary: res.summary, output: res.output, step, timestamp: new Date().toISOString() });

          if (usedFallback || usePromptTools) {
            fbOutputs.push(`<tool_result name="${toolName}" ok="${res.ok}">\n${res.output}\n</tool_result>`);
          } else {
            session.messages.push({ role: 'tool', tool_call_id: tc.id, name: toolName, content: res.output });
          }
          saveSession(session);
        }

        if ((usedFallback || usePromptTools) && fbOutputs.length) {
          session.messages.push({ role: 'user', content: fbOutputs.join('\n\n') });
          saveSession(session);
        }

        if (step === maxSteps) {
          onEvent('run_complete', { sessionId, title: session.title, stepsUsed: step, reachedLimit: true });
        }
      }
    } catch (err) {
      if (controller.signal.aborted) {
        onEvent('run_aborted', {});
      } else {
        const msg = err.message || String(err);
        session.timeline.push({ id: uid(), type: 'error', content: msg, timestamp: new Date().toISOString() });
        saveSession(session);
        onEvent('error', { message: msg });
      }
    } finally {
      activeRuns.delete(sessionId);
    }
  }

  function stopSession(sessionId) {
    const c = activeRuns.get(sessionId);
    if (c) {
      c.abort();
      activeRuns.delete(sessionId);
    }
    for (const [id, entry] of pendingApprovals.entries()) {
      if (entry.sessionId === sessionId) {
        entry.resolve('abort');
        pendingApprovals.delete(id);
      }
    }
    return Boolean(c);
  }

  function resolveApproval(approvalId, decision) {
    const entry = pendingApprovals.get(approvalId);
    if (!entry) return false;
    pendingApprovals.delete(approvalId);
    entry.resolve(decision);
    return true;
  }

  window.SovereignBrowserEngine = {
    async request(path, opts = {}) {
      const method = (opts.method || 'GET').toUpperCase();
      const body = opts.body ? JSON.parse(opts.body) : {};

      if (path === '/api/health') {
        return {
          ok: true,
          version: '1.2.0',
          hostname: 'Browser Standalone',
          platform: 'web',
          port: 0,
          lanIps: [],
          ollamaReachable: false,
          ollamaModelCount: 0
        };
      }
      if (path === '/api/update-check') {
        return { currentVersion: '1.2.0', latestVersion: '1.2.0', updateAvailable: false };
      }
      if (path === '/api/config' && method === 'GET') return loadConfig();
      if (path === '/api/config' && method === 'PUT') return saveConfig(body);
      if (path === '/api/system-prompt' && method === 'GET') return { content: loadRules() };
      if (path === '/api/system-prompt' && method === 'PUT') return { ok: true, content: saveRules(body.content) };
      if (path === '/api/memory' && method === 'GET') return { content: loadMemory() };
      if (path === '/api/memory' && method === 'PUT') return { ok: true, content: saveMemory(body.content) };
      if (path === '/api/sessions' && method === 'GET') return { sessions: listSessions() };
      if (path === '/api/sessions' && method === 'POST') return createSession(body);

      const mModels = path.match(/^\/api\/providers\/([^/]+)\/models$/);
      if (mModels) return listModels(decodeURIComponent(mModels[1]));

      const mStop = path.match(/^\/api\/sessions\/([^/]+)\/stop$/);
      if (mStop && method === 'POST') return { ok: true, stopped: stopSession(decodeURIComponent(mStop[1])) };

      const mApprove = path.match(/^\/api\/approvals\/([^/]+)$/);
      if (mApprove && method === 'POST') return { ok: resolveApproval(decodeURIComponent(mApprove[1]), body.decision || 'deny') };

      const mSess = path.match(/^\/api\/sessions\/([^/]+)$/);
      if (mSess) {
        const id = decodeURIComponent(mSess[1]);
        if (method === 'GET') {
          const s = loadSession(id);
          if (!s) throw new Error('Session not found');
          return s;
        }
        if (method === 'PATCH') return updateSessionMeta(id, body);
        if (method === 'DELETE') return { ok: deleteSession(id) };
      }
      throw new Error(`Unsupported browser route: ${method} ${path}`);
    },
    runChat,
    stopSession
  };
})();
