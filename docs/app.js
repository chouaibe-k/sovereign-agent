(() => {
  const state = {
    clientId: (typeof crypto !== 'undefined' && crypto.randomUUID)
      ? crypto.randomUUID()
      : `client-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    syncSource: null,
    syncConnectedOnce: false,
    browserStandalone: false,
    config: null,
    health: null,
    sessions: [],
    currentSessionId: null,
    currentSession: null,
    running: false,
    abortController: null,
    streamNodes: new Map() // stepId/toolId -> DOM references
  };

  const els = {
    sidebar: document.getElementById('sidebar'),
    sidebarBackdrop: document.getElementById('sidebar-backdrop'),
    sidebarOpenBtn: document.getElementById('sidebar-open-btn'),
    sidebarCloseBtn: document.getElementById('sidebar-close-btn'),
    hostBadge: document.getElementById('host-badge'),
    newSessionBtn: document.getElementById('new-session-btn'),
    sessionList: document.getElementById('session-list'),
    openRulesBtn: document.getElementById('open-rules-btn'),
    openSettingsBtn: document.getElementById('open-settings-btn'),
    syncStatusPill: document.getElementById('sync-status-pill'),
    ollamaStatusPill: document.getElementById('ollama-status-pill'),
    updatePill: document.getElementById('update-pill'),

    providerSelect: document.getElementById('provider-select'),
    modelInput: document.getElementById('model-input'),
    modelDatalist: document.getElementById('model-datalist'),
    refreshModelsBtn: document.getElementById('refresh-models-btn'),
    workspacePill: document.getElementById('workspace-pill'),
    workspacePillText: document.getElementById('workspace-pill-text'),
    modePill: document.getElementById('mode-pill'),
    modePillText: document.getElementById('mode-pill-text'),

    timeline: document.getElementById('timeline'),
    emptyState: document.getElementById('empty-state'),
    runStatusBar: document.getElementById('run-status-bar'),
    runStatusText: document.getElementById('run-status-text'),
    stopRunBtn: document.getElementById('stop-run-btn'),
    composerForm: document.getElementById('composer-form'),
    composerInput: document.getElementById('composer-input'),
    sendBtn: document.getElementById('send-btn'),

    settingsDialog: document.getElementById('settings-dialog'),
    providersEditorList: document.getElementById('providers-editor-list'),
    ollamaRefreshBtn: document.getElementById('ollama-refresh-btn'),
    ollamaInstalledList: document.getElementById('ollama-installed-list'),
    ollamaPullInput: document.getElementById('ollama-pull-input'),
    ollamaPullBtn: document.getElementById('ollama-pull-btn'),
    ollamaPullProgress: document.getElementById('ollama-pull-progress'),
    ollamaPullFill: document.getElementById('ollama-pull-fill'),
    ollamaPullText: document.getElementById('ollama-pull-text'),
    cfgWorkspace: document.getElementById('cfg-workspace'),
    cfgExecutionMode: document.getElementById('cfg-execution-mode'),
    cfgShell: document.getElementById('cfg-shell'),
    cfgToolMode: document.getElementById('cfg-tool-mode'),
    cfgMaxSteps: document.getElementById('cfg-max-steps'),
    cfgTemperature: document.getElementById('cfg-temperature'),
    cfgTimeout: document.getElementById('cfg-timeout'),
    cfgTheme: document.getElementById('cfg-theme'),
    cfgAllowOutside: document.getElementById('cfg-allow-outside'),
    cfgBindHost: document.getElementById('cfg-bind-host'),
    cfgPort: document.getElementById('cfg-port'),
    cfgPin: document.getElementById('cfg-pin'),
    lanUrlsList: document.getElementById('lan-urls-list'),
    saveSettingsBtn: document.getElementById('save-settings-btn'),
    settingsSaveStatus: document.getElementById('settings-save-status'),

    rulesDialog: document.getElementById('rules-dialog'),
    systemPromptEditor: document.getElementById('system-prompt-editor'),
    memoryEditor: document.getElementById('memory-editor'),
    saveRulesBtn: document.getElementById('save-rules-btn'),
    rulesSaveStatus: document.getElementById('rules-save-status'),

    pinDialog: document.getElementById('pin-dialog'),
    pinForm: document.getElementById('pin-form'),
    pinInput: document.getElementById('pin-input'),
    pinError: document.getElementById('pin-error')
  };

  /* -------------------- Theme Management (modern color-scheme) -------------------- */

  function applyThemePreference(pref) {
    const meta = document.querySelector('meta[name="color-scheme"]');
    if (!meta) return;
    if (pref === 'light' || pref === 'dark') {
      meta.content = pref;
      try {
        localStorage.setItem('color-scheme', pref);
      } catch {}
    } else {
      meta.content = 'light dark';
      try {
        localStorage.removeItem('color-scheme');
      } catch {}
    }
  }

  function getSavedTheme() {
    try {
      const val = localStorage.getItem('color-scheme');
      return val === 'light' || val === 'dark' ? val : 'system';
    } catch {
      return 'system';
    }
  }

  window.addEventListener('storage', (e) => {
    if (e.key === 'color-scheme') {
      applyThemePreference(getSavedTheme());
    }
  });

  /* -------------------- API Helpers -------------------- */

  async function api(path, opts = {}) {
    if (state.browserStandalone && window.SovereignBrowserEngine) {
      return window.SovereignBrowserEngine.request(path, opts);
    }
    const headers = { ...(opts.headers || {}) };
    if (opts.body !== undefined && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
    const res = await fetch(path, {
      ...opts,
      headers
    });
    if (res.status === 401) {
      openPinDialog();
      throw new Error('Authentication required');
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
  }

  /* -------------------- Safe Pure-DOM Markdown Renderer -------------------- */

  function appendInlineMarkdown(parent, text) {
    // Parse `code`, **bold**, *italic*, [label](https://...) safely via DOM nodes
    const tokenRegex = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*\n]+\*|\[[^\]]+\]\(https?:\/\/[^)\s]+\))/g;
    let lastIndex = 0;
    let match;

    while ((match = tokenRegex.exec(text)) !== null) {
      if (match.index > lastIndex) {
        parent.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
      }
      const token = match[0];
      if (token.startsWith('`') && token.endsWith('`')) {
        const code = document.createElement('code');
        code.textContent = token.slice(1, -1);
        parent.appendChild(code);
      } else if (token.startsWith('**') && token.endsWith('**')) {
        const strong = document.createElement('strong');
        strong.textContent = token.slice(2, -2);
        parent.appendChild(strong);
      } else if (token.startsWith('*') && token.endsWith('*')) {
        const em = document.createElement('em');
        em.textContent = token.slice(1, -1);
        parent.appendChild(em);
      } else if (token.startsWith('[')) {
        const linkMatch = token.match(/^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/);
        if (linkMatch) {
          const a = document.createElement('a');
          a.textContent = linkMatch[1];
          a.href = linkMatch[2];
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          parent.appendChild(a);
        } else {
          parent.appendChild(document.createTextNode(token));
        }
      }
      lastIndex = tokenRegex.lastIndex;
    }

    if (lastIndex < text.length) {
      parent.appendChild(document.createTextNode(text.slice(lastIndex)));
    }
  }

  function renderMarkdownInto(container, markdown) {
    container.replaceChildren();
    const text = String(markdown || '');
    const lines = text.split(/\r?\n/);

    let i = 0;
    while (i < lines.length) {
      const line = lines[i];

      // Fenced code block
      const fenceMatch = line.match(/^```([\w.+-]*)\s*$/);
      if (fenceMatch) {
        const lang = fenceMatch[1] || 'code';
        const codeLines = [];
        i++;
        while (i < lines.length && !lines[i].startsWith('```')) {
          codeLines.push(lines[i]);
          i++;
        }
        i++; // skip closing fence

        const wrap = document.createElement('div');
        wrap.className = 'code-block-wrap';

        const header = document.createElement('div');
        header.className = 'code-block-header';
        const langSpan = document.createElement('span');
        langSpan.textContent = lang;
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'code-copy-btn';
        copyBtn.textContent = 'Copy';
        const codeText = codeLines.join('\n');
        copyBtn.addEventListener('click', () => {
          navigator.clipboard?.writeText(codeText).then(() => {
            copyBtn.textContent = 'Copied';
            setTimeout(() => (copyBtn.textContent = 'Copy'), 1500);
          });
        });
        header.append(langSpan, copyBtn);

        const pre = document.createElement('pre');
        const codeEl = document.createElement('code');
        codeEl.textContent = codeText;
        pre.appendChild(codeEl);

        wrap.append(header, pre);
        container.appendChild(wrap);
        continue;
      }

      // Blank line
      if (!line.trim()) {
        i++;
        continue;
      }

      // Headings
      const headingMatch = line.match(/^(#{1,4})\s+(.+)$/);
      if (headingMatch) {
        const level = Math.min(4, headingMatch[1].length);
        const h = document.createElement(`h${level}`);
        appendInlineMarkdown(h, headingMatch[2]);
        container.appendChild(h);
        i++;
        continue;
      }

      // Blockquote
      if (line.startsWith('> ')) {
        const bq = document.createElement('blockquote');
        const bqLines = [];
        while (i < lines.length && lines[i].startsWith('> ')) {
          bqLines.push(lines[i].slice(2));
          i++;
        }
        appendInlineMarkdown(bq, bqLines.join('\n'));
        container.appendChild(bq);
        continue;
      }

      // Unordered list
      if (/^\s*[-*]\s+/.test(line)) {
        const ul = document.createElement('ul');
        while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
          const li = document.createElement('li');
          appendInlineMarkdown(li, lines[i].replace(/^\s*[-*]\s+/, ''));
          ul.appendChild(li);
          i++;
        }
        container.appendChild(ul);
        continue;
      }

      // Ordered list
      if (/^\s*\d+\.\s+/.test(line)) {
        const ol = document.createElement('ol');
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          const li = document.createElement('li');
          appendInlineMarkdown(li, lines[i].replace(/^\s*\d+\.\s+/, ''));
          ol.appendChild(li);
          i++;
        }
        container.appendChild(ol);
        continue;
      }

      // Paragraph
      const pLines = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !lines[i].startsWith('```') &&
        !/^(#{1,4})\s+/.test(lines[i]) &&
        !lines[i].startsWith('> ') &&
        !/^\s*[-*]\s+/.test(lines[i]) &&
        !/^\s*\d+\.\s+/.test(lines[i])
      ) {
        pLines.push(lines[i]);
        i++;
      }
      const p = document.createElement('p');
      pLines.forEach((pl, idx) => {
        if (idx > 0) p.appendChild(document.createElement('br'));
        appendInlineMarkdown(p, pl);
      });
      container.appendChild(p);
    }
  }

  /* -------------------- Timeline Rendering -------------------- */

  function scrollToBottom() {
    els.timeline.scrollTop = els.timeline.scrollHeight;
  }

  function hideEmptyState() {
    if (els.emptyState) els.emptyState.hidden = true;
  }

  function showEmptyState() {
    if (els.emptyState) els.emptyState.hidden = false;
  }

  function appendUserBubble(content) {
    hideEmptyState();
    const wrap = document.createElement('div');
    wrap.className = 'msg msg-user';
    const bubble = document.createElement('div');
    bubble.className = 'msg-bubble';
    bubble.textContent = content;
    wrap.appendChild(bubble);
    els.timeline.appendChild(wrap);
    scrollToBottom();
    return wrap;
  }

  function createThinkingCard(initialText = '') {
    hideEmptyState();
    const details = document.createElement('details');
    details.className = 'thinking-card';
    const summary = document.createElement('summary');
    summary.textContent = 'Reasoning / Thinking';
    const body = document.createElement('div');
    body.className = 'thinking-body';
    body.textContent = initialText;
    details.append(summary, body);
    els.timeline.appendChild(details);
    scrollToBottom();
    return { details, body };
  }

  function createAssistantCard(modelName = '') {
    hideEmptyState();
    const card = document.createElement('article');
    card.className = 'msg msg-assistant';

    const header = document.createElement('div');
    header.className = 'msg-header';
    const roleLabel = document.createElement('span');
    roleLabel.textContent = 'SovereignAgent';
    const modelTag = document.createElement('span');
    modelTag.className = 'msg-model-tag';
    modelTag.textContent = modelName;
    header.append(roleLabel, modelTag);

    const body = document.createElement('div');
    body.className = 'md-content';

    card.append(header, body);
    els.timeline.appendChild(card);
    scrollToBottom();
    return { card, body, raw: '' };
  }

  function summarizeToolArgs(name, args) {
    if (!args || typeof args !== 'object') return '';
    if (name === 'run_shell') return args.command || '';
    if (name === 'read_file' || name === 'write_file' || name === 'edit_file') return args.path || '';
    if (name === 'list_directory') return args.path || '.';
    if (name === 'search_files') return `"${args.query || ''}" in ${args.path || '.'}`;
    if (name === 'web_fetch') return args.url || '';
    if (name === 'memory_save') return (args.note || '').slice(0, 80);
    return JSON.stringify(args).slice(0, 80);
  }

  function createToolCard({ id, name, arguments: args, ok, summary, output, running = false }) {
    hideEmptyState();
    const details = document.createElement('details');
    details.className = 'tool-card';
    details.open = running || ok === false;

    const sumEl = document.createElement('summary');
    sumEl.className = 'tool-card-summary';

    const badge = document.createElement('span');
    badge.className = 'tool-badge';
    badge.textContent = name;

    const preview = document.createElement('span');
    preview.className = 'tool-arg-preview';
    preview.textContent = summarizeToolArgs(name, args);

    const stateEl = document.createElement('span');
    stateEl.className = `tool-state ${running ? 'is-running' : ok ? 'is-ok' : 'is-fail'}`;
    stateEl.textContent = running ? 'Running…' : summary || (ok ? 'Done' : 'Failed');

    sumEl.append(badge, preview, stateEl);

    const body = document.createElement('div');
    body.className = 'tool-card-body';

    const argsTitle = document.createElement('div');
    argsTitle.className = 'tool-section-title';
    argsTitle.textContent = 'Arguments';
    const argsPre = document.createElement('pre');
    argsPre.className = 'tool-pre';
    argsPre.textContent = JSON.stringify(args || {}, null, 2);

    const outTitle = document.createElement('div');
    outTitle.className = 'tool-section-title';
    outTitle.textContent = 'Output';
    const outPre = document.createElement('pre');
    outPre.className = 'tool-pre';
    outPre.textContent = output || (running ? '' : '(no output)');

    body.append(argsTitle, argsPre, outTitle, outPre);
    details.append(sumEl, body);
    els.timeline.appendChild(details);
    scrollToBottom();

    return { details, stateEl, outPre, body };
  }

  function appendStatusNotice(message) {
    hideEmptyState();
    const div = document.createElement('div');
    div.className = 'msg-status';
    div.textContent = message;
    els.timeline.appendChild(div);
    scrollToBottom();
  }

  function appendErrorNotice(message) {
    hideEmptyState();
    const div = document.createElement('div');
    div.className = 'msg-error';
    div.textContent = `Error: ${message}`;
    els.timeline.appendChild(div);
    scrollToBottom();
  }

  function renderSessionTimeline(session) {
    // Keep emptyState element, remove all other timeline children
    Array.from(els.timeline.children).forEach((child) => {
      if (child !== els.emptyState) child.remove();
    });

    const items = session?.timeline || [];
    if (items.length === 0) {
      showEmptyState();
      return;
    }

    hideEmptyState();
    for (const item of items) {
      if (item.type === 'user') {
        appendUserBubble(item.content);
      } else if (item.type === 'thinking') {
        createThinkingCard(item.content);
      } else if (item.type === 'assistant') {
        const card = createAssistantCard(item.model || session.model || '');
        renderMarkdownInto(card.body, item.content);
      } else if (item.type === 'tool') {
        createToolCard(item);
      } else if (item.type === 'error') {
        appendErrorNotice(item.content);
      }
    }
    scrollToBottom();
  }

  /* -------------------- Session Sidebar -------------------- */

  function renderSessionList() {
    els.sessionList.replaceChildren();
    for (const s of state.sessions) {
      const row = document.createElement('div');
      row.className = `session-item${s.id === state.currentSessionId ? ' is-active' : ''}`;

      const mainBtn = document.createElement('button');
      mainBtn.type = 'button';
      mainBtn.className = 'session-item-main';
      mainBtn.addEventListener('click', () => {
        selectSession(s.id);
        closeMobileSidebar();
      });

      const title = document.createElement('span');
      title.className = 'session-item-title';
      title.textContent = s.title || 'New Session';

      const meta = document.createElement('span');
      meta.className = 'session-item-meta';
      meta.textContent = `${s.model || 'default'} • ${s.messageCount || 0} msgs`;

      mainBtn.append(title, meta);

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'session-delete-btn';
      delBtn.setAttribute('aria-label', `Delete session ${s.title}`);
      delBtn.textContent = '×';
      delBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        await deleteSessionById(s.id);
      });

      row.append(mainBtn, delBtn);
      els.sessionList.appendChild(row);
    }
  }

  async function refreshSessions() {
    const data = await api('/api/sessions');
    state.sessions = data.sessions || [];
    renderSessionList();
  }

  async function selectSession(id) {
    const session = await api(`/api/sessions/${encodeURIComponent(id)}`);
    state.currentSessionId = session.id;
    state.currentSession = session;
    if (session.provider && els.providerSelect.querySelector(`option[value="${session.provider}"]`)) {
      els.providerSelect.value = session.provider;
    }
    if (session.model) {
      els.modelInput.value = session.model;
    }
    updateWorkspacePill(session.workspaceDir || state.config?.workspaceDir || '');
    renderSessionTimeline(session);
    renderSessionList();
  }

  async function createNewSession() {
    const provider = els.providerSelect.value || state.config?.activeProvider || 'ollama';
    const model = els.modelInput.value.trim() || state.config?.activeModel || '';
    const session = await api('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({
        title: 'New Session',
        provider,
        model,
        workspaceDir: state.config?.workspaceDir
      })
    });
    await refreshSessions();
    await selectSession(session.id);
    els.composerInput.focus();
  }

  async function deleteSessionById(id) {
    await api(`/api/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
    await refreshSessions();
    if (state.currentSessionId === id) {
      if (state.sessions.length > 0) {
        await selectSession(state.sessions[0].id);
      } else {
        await createNewSession();
      }
    }
  }

  /* -------------------- Provider & Model Controls -------------------- */

  function populateProviderSelect() {
    if (!state.config) return;
    els.providerSelect.replaceChildren();
    for (const p of state.config.providers) {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.name;
      els.providerSelect.appendChild(opt);
    }
    els.providerSelect.value = state.currentSession?.provider || state.config.activeProvider;
    els.modelInput.value = state.currentSession?.model || state.config.activeModel;
  }

  async function fetchModelsForProvider(providerId) {
    try {
      const result = await api(`/api/providers/${encodeURIComponent(providerId)}/models`);
      els.modelDatalist.replaceChildren();
      for (const m of result.models || []) {
        const opt = document.createElement('option');
        opt.value = m.id;
        els.modelDatalist.appendChild(opt);
      }
      if (providerId === 'ollama') {
        updateOllamaStatusPill(result.reachable, result.models?.length || 0);
      }
      return result;
    } catch {
      return { reachable: false, models: [] };
    }
  }

  function updateOllamaStatusPill(reachable, count) {
    if (reachable) {
      els.ollamaStatusPill.className = 'status-tag is-online';
      els.ollamaStatusPill.textContent = `Ollama ready (${count} model${count === 1 ? '' : 's'})`;
    } else {
      els.ollamaStatusPill.className = 'status-tag';
      els.ollamaStatusPill.textContent = 'Ollama offline';
    }
  }

  function updateWorkspacePill(dir) {
    if (!dir) {
      els.workspacePillText.textContent = 'Workspace';
      return;
    }
    const parts = dir.split(/[\\/]/).filter(Boolean);
    const tail = parts.slice(-2).join('/');
    const short = dir.startsWith('/') ? `/${tail}` : tail || dir;
    els.workspacePillText.textContent = short;
    els.workspacePill.title = `Active Workspace: ${dir}\nClick to change`;
  }

  function updateModePill(mode) {
    if (mode === 'auto') {
      els.modePill.className = 'meta-pill mode-auto';
      els.modePillText.textContent = 'Auto';
      els.modePill.title = 'Autonomous mode: agent executes all tools automatically (click to switch)';
    } else if (mode === 'confirm_write') {
      els.modePill.className = 'meta-pill mode-confirm';
      els.modePillText.textContent = 'Confirm Writes';
      els.modePill.title = 'Confirm shell commands and file edits before running (click to switch)';
    } else {
      els.modePill.className = 'meta-pill mode-confirm';
      els.modePillText.textContent = 'Confirm All';
      els.modePill.title = 'Confirm every tool call before running (click to switch)';
    }
  }

  /* -------------------- Chat Streaming & Approvals -------------------- */

  function setRunningUI(running, statusText = 'Agent is working…') {
    state.running = running;
    els.runStatusBar.hidden = !running;
    els.runStatusText.textContent = statusText;
    els.sendBtn.disabled = running;
  }

  async function sendApproval(approvalId, decision, barEl) {
    try {
      await api(`/api/approvals/${encodeURIComponent(approvalId)}`, {
        method: 'POST',
        body: JSON.stringify({ decision })
      });
      barEl.remove();
    } catch (err) {
      appendErrorNotice(err.message);
    }
  }

  async function submitMessage(text) {
    const trimmed = text.trim();
    if (!trimmed || state.running) return;

    if (!state.currentSessionId) {
      await createNewSession();
    }

    const providerId = els.providerSelect.value;
    const model = els.modelInput.value.trim();

    // Persist chosen provider/model as defaults
    if (state.config && (state.config.activeProvider !== providerId || state.config.activeModel !== model)) {
      state.config = await api('/api/config', {
        method: 'PUT',
        body: JSON.stringify({ activeProvider: providerId, activeModel: model })
      }).catch(() => state.config);
    }

    appendUserBubble(trimmed);
    els.composerInput.value = '';
    autoResizeTextarea();

    state.streamNodes.clear();
    const controller = new AbortController();
    state.abortController = controller;
    setRunningUI(true, `Connecting to ${providerId} (${model})…`);

    try {
      if (state.browserStandalone && window.SovereignBrowserEngine) {
        await window.SovereignBrowserEngine.runChat({
          sessionId: state.currentSessionId,
          message: trimmed,
          providerId,
          modelOverride: model,
          onEvent: (ev, payload) => handleStreamEvent(ev, payload)
        });
        return;
      }

      const res = await fetch(`/api/sessions/${encodeURIComponent(state.currentSessionId)}/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Sync-Client-Id': state.clientId
        },
        body: JSON.stringify({
          message: trimmed,
          provider: providerId,
          model,
          workspaceDir: state.currentSession?.workspaceDir || state.config?.workspaceDir
        }),
        signal: controller.signal
      });

      if (res.status === 401) {
        openPinDialog();
        setRunningUI(false);
        return;
      }

      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        throw new Error(err.error || `HTTP ${res.status}`);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const frames = buffer.split('\n\n');
        buffer = frames.pop() || '';

        for (const frame of frames) {
          let eventName = 'message';
          let dataStr = '';
          for (const line of frame.split('\n')) {
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataStr += line.slice(5).trim();
          }
          if (!dataStr) continue;
          let payload;
          try {
            payload = JSON.parse(dataStr);
          } catch {
            continue;
          }
          handleStreamEvent(eventName, payload);
        }
      }
    } catch (err) {
      if (err.name !== 'AbortError') {
        appendErrorNotice(err.message);
      }
    } finally {
      setRunningUI(false);
      state.abortController = null;
      await refreshSessions().catch(() => {});
    }
  }

  function handleStreamEvent(event, data) {
    switch (event) {
      case 'run_start': {
        els.runStatusText.textContent = `${data.providerName} (${data.model}) — starting…`;
        break;
      }
      case 'step_start': {
        els.runStatusText.textContent = `Step ${data.step}/${data.maxSteps} — thinking (${data.model})…`;
        state.streamNodes.set(`step:${data.stepId}`, {
          model: data.model,
          thinkingNode: null,
          assistantNode: null
        });
        break;
      }
      case 'thinking_delta': {
        const slot = state.streamNodes.get(`step:${data.stepId}`);
        if (!slot) break;
        if (!slot.thinkingNode) {
          slot.thinkingNode = createThinkingCard('');
        }
        slot.thinkingNode.body.textContent += data.delta;
        scrollToBottom();
        break;
      }
      case 'token_delta': {
        const slot = state.streamNodes.get(`step:${data.stepId}`);
        if (!slot) break;
        if (!slot.assistantNode) {
          slot.assistantNode = createAssistantCard(slot.model || '');
        }
        slot.assistantNode.raw += data.delta;
        renderMarkdownInto(slot.assistantNode.body, slot.assistantNode.raw);
        scrollToBottom();
        break;
      }
      case 'step_message_done': {
        const slot = state.streamNodes.get(`step:${data.stepId}`);
        if (slot?.assistantNode && typeof data.content === 'string') {
          if (!data.content.trim()) {
            slot.assistantNode.card.remove();
          } else {
            renderMarkdownInto(slot.assistantNode.body, data.content);
          }
        }
        break;
      }
      case 'tool_call': {
        els.runStatusText.textContent = `Step ${data.step} — running ${data.name}…`;
        const card = createToolCard({
          id: data.id,
          name: data.name,
          arguments: data.arguments,
          running: true
        });
        state.streamNodes.set(`tool:${data.id}`, card);
        break;
      }
      case 'approval_required': {
        els.runStatusText.textContent = `Waiting for your approval: ${data.name}`;
        const card = state.streamNodes.get(`tool:${data.toolCallId}`);
        if (!card) break;
        card.details.open = true;
        card.stateEl.textContent = 'Awaiting approval';

        const bar = document.createElement('div');
        bar.className = 'approval-bar';
        bar.dataset.approvalId = data.approvalId;
        const label = document.createElement('span');
        label.textContent = `Allow ${data.name}?`;
        const actions = document.createElement('div');
        actions.className = 'approval-actions';

        const approveBtn = document.createElement('button');
        approveBtn.type = 'button';
        approveBtn.className = 'btn btn-primary btn-xs';
        approveBtn.textContent = 'Approve';
        approveBtn.addEventListener('click', () => sendApproval(data.approvalId, 'approve', bar));

        const approveAllBtn = document.createElement('button');
        approveAllBtn.type = 'button';
        approveAllBtn.className = 'btn btn-secondary btn-xs';
        approveAllBtn.textContent = 'Auto-Approve Session';
        approveAllBtn.addEventListener('click', () => sendApproval(data.approvalId, 'approve_session', bar));

        const denyBtn = document.createElement('button');
        denyBtn.type = 'button';
        denyBtn.className = 'btn btn-danger btn-xs';
        denyBtn.textContent = 'Deny';
        denyBtn.addEventListener('click', () => sendApproval(data.approvalId, 'deny', bar));

        actions.append(approveBtn, approveAllBtn, denyBtn);
        bar.append(label, actions);
        card.details.appendChild(bar);
        scrollToBottom();
        break;
      }
      case 'tool_output': {
        const card = state.streamNodes.get(`tool:${data.id}`);
        if (!card) break;
        card.outPre.textContent += data.chunk;
        card.outPre.scrollTop = card.outPre.scrollHeight;
        break;
      }
      case 'tool_result': {
        const card = state.streamNodes.get(`tool:${data.id}`);
        if (!card) break;
        card.stateEl.className = `tool-state ${data.ok ? 'is-ok' : 'is-fail'}`;
        card.stateEl.textContent = data.summary || (data.ok ? 'Done' : 'Failed');
        card.outPre.textContent = data.output || '(no output)';
        if (data.ok) card.details.open = false;
        break;
      }
      case 'status': {
        appendStatusNotice(data.message);
        break;
      }
      case 'run_aborted': {
        appendStatusNotice('Stopped by user.');
        break;
      }
      case 'error': {
        appendErrorNotice(data.message || 'Unknown error');
        break;
      }
      case 'run_complete': {
        break;
      }
    }
  }

  /* -------------------- Settings, Ollama, Rules & LAN Modals -------------------- */

  function renderProvidersEditor() {
    els.providersEditorList.replaceChildren();
    for (const p of state.config.providers) {
      const card = document.createElement('div');
      card.className = 'provider-card';
      card.dataset.providerId = p.id;

      const head = document.createElement('div');
      head.className = 'provider-card-head';
      const title = document.createElement('span');
      title.className = 'provider-card-title';
      title.textContent = p.name;
      const badge = document.createElement('span');
      badge.className = 'provider-badge';
      badge.textContent = p.isLocal ? 'Local / Private' : 'Cloud API';
      head.append(title, badge);

      const grid = document.createElement('div');
      grid.className = 'provider-grid';

      const makeField = (labelText, fieldName, value, type = 'text', placeholder = '') => {
        const wrap = document.createElement('div');
        wrap.className = 'field-group';
        const lbl = document.createElement('label');
        const inputId = `prov-${p.id}-${fieldName}`;
        lbl.htmlFor = inputId;
        lbl.textContent = labelText;
        const input = document.createElement('input');
        input.id = inputId;
        input.className = 'field-input mono';
        input.type = type;
        input.value = value || '';
        input.placeholder = placeholder;
        input.dataset.field = fieldName;
        wrap.append(lbl, input);
        return wrap;
      };

      grid.append(
        makeField('Base URL', 'baseUrl', p.baseUrl, 'text', 'https://.../v1'),
        makeField('API Key', 'apiKey', p.apiKey, 'password', p.isLocal ? 'optional for local' : 'sk-...'),
        makeField('Default Model', 'defaultModel', p.defaultModel, 'text', 'model-id')
      );

      card.append(head, grid);
      els.providersEditorList.appendChild(card);
    }
  }

  async function refreshOllamaPanel() {
    els.ollamaInstalledList.replaceChildren();
    const loading = document.createElement('p');
    loading.className = 'panel-hint';
    loading.textContent = 'Checking local Ollama daemon…';
    els.ollamaInstalledList.appendChild(loading);

    const res = await fetchModelsForProvider('ollama');
    els.ollamaInstalledList.replaceChildren();

    if (!res.reachable) {
      const msg = document.createElement('div');
      msg.className = 'msg-status';
      msg.textContent =
        'Ollama is not running on http://127.0.0.1:11434 yet. Install Ollama from ollama.com (or run "winget install Ollama.Ollama") and start it to run 100% local open-weight models.';
      els.ollamaInstalledList.appendChild(msg);
      return;
    }

    if (!res.models || res.models.length === 0) {
      const msg = document.createElement('p');
      msg.className = 'panel-hint';
      msg.textContent = 'Ollama is running! Pull a model below (e.g. qwen2.5-coder:7b) to start chatting locally.';
      els.ollamaInstalledList.appendChild(msg);
      return;
    }

    for (const m of res.models) {
      const row = document.createElement('div');
      row.className = 'ollama-model-row';

      const info = document.createElement('div');
      const nameEl = document.createElement('div');
      nameEl.className = 'ollama-model-name';
      nameEl.textContent = m.id;
      const metaEl = document.createElement('div');
      metaEl.className = 'ollama-model-meta';
      const gb = m.size ? `${(m.size / (1024 ** 3)).toFixed(1)} GB` : '';
      metaEl.textContent = [m.parameterSize, m.quantization, gb].filter(Boolean).join(' • ');
      info.append(nameEl, metaEl);

      const useBtn = document.createElement('button');
      useBtn.type = 'button';
      useBtn.className = 'btn btn-secondary btn-sm';
      useBtn.textContent = 'Use Model';
      useBtn.addEventListener('click', () => {
        els.providerSelect.value = 'ollama';
        els.modelInput.value = m.id;
        els.settingsDialog.close();
      });

      row.append(info, useBtn);
      els.ollamaInstalledList.appendChild(row);
    }
  }

  async function pullOllamaModelUI(modelName) {
    const tag = String(modelName || '').trim();
    if (!tag) return;

    els.ollamaPullBtn.disabled = true;
    els.ollamaPullProgress.hidden = false;
    els.ollamaPullFill.style.width = '0%';
    els.ollamaPullText.textContent = `Pulling ${tag}…`;

    try {
      const res = await fetch('/api/ollama/pull', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: tag })
      });
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const frames = buf.split('\n\n');
        buf = frames.pop() || '';
        for (const frame of frames) {
          let ev = 'message';
          let dataStr = '';
          for (const line of frame.split('\n')) {
            if (line.startsWith('event:')) ev = line.slice(6).trim();
            else if (line.startsWith('data:')) dataStr += line.slice(5).trim();
          }
          if (!dataStr) continue;
          const payload = JSON.parse(dataStr);
          if (ev === 'progress') {
            if (payload.total && payload.completed) {
              const pct = Math.min(100, Math.round((payload.completed / payload.total) * 100));
              els.ollamaPullFill.style.width = `${pct}%`;
              els.ollamaPullText.textContent = `${payload.status || 'Downloading'} (${pct}%)`;
            } else {
              els.ollamaPullText.textContent = payload.status || 'Working…';
            }
          } else if (ev === 'error') {
            els.ollamaPullText.textContent = `Error: ${payload.message}`;
          } else if (ev === 'done') {
            els.ollamaPullFill.style.width = '100%';
            els.ollamaPullText.textContent = `Installed ${tag}!`;
            await refreshOllamaPanel();
          }
        }
      }
    } catch (err) {
      els.ollamaPullText.textContent = `Pull failed: ${err.message}`;
    } finally {
      els.ollamaPullBtn.disabled = false;
    }
  }

  function renderLanUrls() {
    els.lanUrlsList.replaceChildren();
    const port = state.health?.port || state.config?.port || 4321;
    const ips = state.health?.lanIps || [];
    const urls = [`http://127.0.0.1:${port}`, ...ips.map((x) => `http://${x.address}:${port} (${x.iface})`)];

    for (const label of urls) {
      const row = document.createElement('div');
      row.className = 'lan-url-row';
      const span = document.createElement('span');
      span.textContent = label;
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn btn-secondary btn-xs';
      copyBtn.textContent = 'Copy';
      const bareUrl = label.split(' ')[0];
      copyBtn.addEventListener('click', () => {
        navigator.clipboard?.writeText(bareUrl).then(() => {
          copyBtn.textContent = 'Copied';
          setTimeout(() => (copyBtn.textContent = 'Copy'), 1500);
        });
      });
      row.append(span, copyBtn);
      els.lanUrlsList.appendChild(row);
    }
  }

  async function openSettingsModal() {
    state.config = await api('/api/config');
    renderProvidersEditor();
    els.cfgWorkspace.value = state.config.workspaceDir || '';
    els.cfgExecutionMode.value = state.config.executionMode || 'auto';
    els.cfgShell.value = state.config.shellPreference || 'auto';
    els.cfgToolMode.value = state.config.toolCallingMode || 'auto';
    els.cfgMaxSteps.value = state.config.maxSteps || 25;
    els.cfgTemperature.value = state.config.temperature ?? 0.2;
    els.cfgTimeout.value = Math.round((state.config.shellTimeoutMs || 120000) / 1000);
    els.cfgTheme.value = getSavedTheme();
    els.cfgAllowOutside.checked = Boolean(state.config.allowOutsideWorkspace);
    els.cfgBindHost.value = state.config.bindHost || '127.0.0.1';
    els.cfgPort.value = state.config.port || 4321;
    els.cfgPin.value = state.config.accessPin || '';
    els.settingsSaveStatus.textContent = '';

    renderLanUrls();
    els.settingsDialog.showModal();
    refreshOllamaPanel();
  }

  async function saveSettingsFromModal() {
    const updatedProviders = state.config.providers.map((p) => {
      const card = els.providersEditorList.querySelector(`.provider-card[data-provider-id="${p.id}"]`);
      if (!card) return p;
      return {
        ...p,
        baseUrl: card.querySelector('[data-field="baseUrl"]').value.trim(),
        apiKey: card.querySelector('[data-field="apiKey"]').value.trim(),
        defaultModel: card.querySelector('[data-field="defaultModel"]').value.trim()
      };
    });

    const payload = {
      providers: updatedProviders,
      workspaceDir: els.cfgWorkspace.value.trim() || state.config.workspaceDir,
      executionMode: els.cfgExecutionMode.value,
      shellPreference: els.cfgShell.value,
      toolCallingMode: els.cfgToolMode.value,
      maxSteps: Number(els.cfgMaxSteps.value) || 25,
      temperature: Number(els.cfgTemperature.value),
      shellTimeoutMs: (Number(els.cfgTimeout.value) || 120) * 1000,
      allowOutsideWorkspace: els.cfgAllowOutside.checked,
      bindHost: els.cfgBindHost.value,
      port: Number(els.cfgPort.value) || 4321,
      accessPin: els.cfgPin.value.trim()
    };

    applyThemePreference(els.cfgTheme.value);
    state.config = await api('/api/config', {
      method: 'PUT',
      body: JSON.stringify(payload)
    });

    populateProviderSelect();
    updateWorkspacePill(state.currentSession?.workspaceDir || state.config.workspaceDir);
    updateModePill(state.config.executionMode);
    els.settingsSaveStatus.textContent = 'Saved!';
    setTimeout(() => {
      if (els.settingsDialog.open) els.settingsDialog.close();
    }, 350);
  }

  async function openRulesModal() {
    const [sp, mem] = await Promise.all([api('/api/system-prompt'), api('/api/memory')]);
    els.systemPromptEditor.value = sp.content || '';
    els.memoryEditor.value = mem.content || '';
    els.rulesSaveStatus.textContent = '';
    els.rulesDialog.showModal();
  }

  async function saveRulesModal() {
    await Promise.all([
      api('/api/system-prompt', {
        method: 'PUT',
        body: JSON.stringify({ content: els.systemPromptEditor.value })
      }),
      api('/api/memory', {
        method: 'PUT',
        body: JSON.stringify({ content: els.memoryEditor.value })
      })
    ]);
    els.rulesSaveStatus.textContent = 'Saved to local disk!';
    setTimeout(() => {
      if (els.rulesDialog.open) els.rulesDialog.close();
    }, 350);
  }

  function openPinDialog() {
    if (!els.pinDialog.open) {
      els.pinError.hidden = true;
      els.pinInput.value = '';
      els.pinDialog.showModal();
      els.pinInput.focus();
    }
  }

  /* -------------------- Mobile Sidebar Drawer -------------------- */

  function openMobileSidebar() {
    els.sidebar.classList.add('is-open');
    els.sidebarBackdrop.hidden = false;
    els.sidebarOpenBtn.setAttribute('aria-expanded', 'true');
  }

  function closeMobileSidebar() {
    els.sidebar.classList.remove('is-open');
    els.sidebarBackdrop.hidden = true;
    els.sidebarOpenBtn.setAttribute('aria-expanded', 'false');
  }

  /* -------------------- Composer Auto-Resize & IME-Safe Enter -------------------- */

  function autoResizeTextarea() {
    els.composerInput.style.height = 'auto';
    els.composerInput.style.height = `${Math.min(180, els.composerInput.scrollHeight)}px`;
  }

  /* -------------------- Event Listeners -------------------- */

  els.sidebarOpenBtn.addEventListener('click', openMobileSidebar);
  els.sidebarCloseBtn.addEventListener('click', closeMobileSidebar);
  els.sidebarBackdrop.addEventListener('click', closeMobileSidebar);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && els.sidebar.classList.contains('is-open')) {
      closeMobileSidebar();
    }
  });

  els.newSessionBtn.addEventListener('click', () => {
    createNewSession();
    closeMobileSidebar();
  });

  els.openSettingsBtn.addEventListener('click', () => {
    closeMobileSidebar();
    openSettingsModal();
  });

  els.openRulesBtn.addEventListener('click', () => {
    closeMobileSidebar();
    openRulesModal();
  });

  document.querySelectorAll('[data-close-dialog]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.getElementById(btn.dataset.closeDialog)?.close();
    });
  });

  // Settings tabs
  document.querySelectorAll('[data-tab]').forEach((tabBtn) => {
    tabBtn.addEventListener('click', () => {
      document.querySelectorAll('[data-tab]').forEach((b) => {
        const active = b === tabBtn;
        b.classList.toggle('is-active', active);
        b.setAttribute('aria-selected', String(active));
      });
      document.querySelectorAll('#settings-dialog .tab-panel').forEach((panel) => {
        panel.hidden = panel.id !== tabBtn.dataset.tab;
      });
    });
  });

  // Rules tabs
  document.querySelectorAll('[data-rules-tab]').forEach((tabBtn) => {
    tabBtn.addEventListener('click', () => {
      document.querySelectorAll('[data-rules-tab]').forEach((b) => {
        const active = b === tabBtn;
        b.classList.toggle('is-active', active);
        b.setAttribute('aria-selected', String(active));
      });
      document.querySelectorAll('#rules-dialog .tab-panel').forEach((panel) => {
        panel.hidden = panel.id !== tabBtn.dataset.rulesTab;
      });
    });
  });

  els.saveSettingsBtn.addEventListener('click', saveSettingsFromModal);
  els.saveRulesBtn.addEventListener('click', saveRulesModal);
  els.ollamaRefreshBtn.addEventListener('click', refreshOllamaPanel);
  els.ollamaPullBtn.addEventListener('click', () => pullOllamaModelUI(els.ollamaPullInput.value));

  document.querySelectorAll('[data-pull]').forEach((chip) => {
    chip.addEventListener('click', () => {
      els.ollamaPullInput.value = chip.dataset.pull;
      pullOllamaModelUI(chip.dataset.pull);
    });
  });

  els.providerSelect.addEventListener('change', async () => {
    const providerId = els.providerSelect.value;
    const provider = state.config?.providers.find((p) => p.id === providerId);
    if (provider?.defaultModel) {
      els.modelInput.value = provider.defaultModel;
    }
    const res = await fetchModelsForProvider(providerId);
    if (providerId === 'ollama' && res.models?.length && !res.models.some((m) => m.id === els.modelInput.value)) {
      els.modelInput.value = res.models[0].id;
    }
  });

  els.refreshModelsBtn.addEventListener('click', () => {
    fetchModelsForProvider(els.providerSelect.value);
  });

  els.workspacePill.addEventListener('click', async () => {
    const current = state.currentSession?.workspaceDir || state.config?.workspaceDir || '';
    const next = window.prompt('Set active working directory for this session:', current);
    if (next && next.trim()) {
      const dir = next.trim();
      if (state.currentSessionId) {
        state.currentSession = await api(`/api/sessions/${encodeURIComponent(state.currentSessionId)}`, {
          method: 'PATCH',
          body: JSON.stringify({ workspaceDir: dir })
        });
      }
      updateWorkspacePill(dir);
    }
  });

  els.modePill.addEventListener('click', async () => {
    const order = ['auto', 'confirm_write', 'confirm_all'];
    const current = state.config?.executionMode || 'auto';
    const next = order[(order.indexOf(current) + 1) % order.length];
    state.config = await api('/api/config', {
      method: 'PUT',
      body: JSON.stringify({ executionMode: next })
    });
    updateModePill(next);
  });

  els.stopRunBtn.addEventListener('click', async () => {
    if (state.currentSessionId) {
      await api(`/api/sessions/${encodeURIComponent(state.currentSessionId)}/stop`, { method: 'POST' }).catch(() => {});
    }
    state.abortController?.abort();
  });

  els.composerInput.addEventListener('input', autoResizeTextarea);

  // IME-safe Enter-to-submit (modern-web-guidance)
  els.composerInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      if (event.isComposing || event.keyCode === 229) {
        return;
      }
      els.composerForm.requestSubmit();
    }
  });

  els.composerForm.addEventListener('submit', (event) => {
    event.preventDefault();
    submitMessage(els.composerInput.value);
  });

  document.querySelectorAll('.quick-prompt').forEach((btn) => {
    btn.addEventListener('click', () => {
      const prompt = btn.dataset.prompt || '';
      els.composerInput.value = prompt;
      autoResizeTextarea();
      els.composerForm.requestSubmit();
    });
  });

  els.pinForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    els.pinError.hidden = true;
    const res = await fetch('/api/auth/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: els.pinInput.value })
    });
    if (res.ok) {
      els.pinDialog.close();
      bootstrap();
    } else {
      els.pinError.textContent = 'Incorrect PIN. Try again.';
      els.pinError.hidden = false;
    }
  });

  /* -------------------- Real-Time Multi-Device Sync -------------------- */

  function updateSyncPill(online, count = 1) {
    if (!els.syncStatusPill) return;
    if (online) {
      els.syncStatusPill.className = 'status-tag is-online';
      els.syncStatusPill.textContent =
        count > 1 ? `Live Sync (${count} devices)` : 'Live Sync ready';
    } else {
      els.syncStatusPill.className = 'status-tag';
      els.syncStatusPill.textContent = 'Reconnecting sync…';
    }
  }

  function connectSyncStream() {
    if (state.browserStandalone) {
      if (els.syncStatusPill) {
        els.syncStatusPill.className = 'status-tag is-online';
        els.syncStatusPill.textContent = 'Browser Standalone';
      }
      return;
    }
    if (state.syncSource) {
      try {
        state.syncSource.close();
      } catch {}
    }

    const src = new EventSource(`/api/sync/events?clientId=${encodeURIComponent(state.clientId)}`);
    state.syncSource = src;

    src.addEventListener('sync_hello', async (ev) => {
      const data = JSON.parse(ev.data || '{}');
      updateSyncPill(true, data.count || 1);
      if (state.syncConnectedOnce && state.currentSessionId && !state.running) {
        // Resync active conversation & list after a mobile sleep/network reconnect
        await refreshSessions().catch(() => {});
        await selectSession(state.currentSessionId).catch(() => {});
      }
      state.syncConnectedOnce = true;
    });

    src.addEventListener('sync_clients', (ev) => {
      const data = JSON.parse(ev.data || '{}');
      updateSyncPill(true, data.count || 1);
    });

    src.addEventListener('config_updated', (ev) => {
      const cfg = JSON.parse(ev.data || '{}');
      if (!cfg || !cfg.providers) return;
      state.config = cfg;
      populateProviderSelect();
      updateModePill(cfg.executionMode);
      updateWorkspacePill(state.currentSession?.workspaceDir || cfg.workspaceDir);
    });

    src.addEventListener('rules_updated', (ev) => {
      const data = JSON.parse(ev.data || '{}');
      if (els.rulesDialog.open && document.activeElement !== els.systemPromptEditor) {
        els.systemPromptEditor.value = data.content || '';
      }
    });

    src.addEventListener('memory_updated', (ev) => {
      const data = JSON.parse(ev.data || '{}');
      if (els.rulesDialog.open && document.activeElement !== els.memoryEditor) {
        els.memoryEditor.value = data.content || '';
      }
    });

    src.addEventListener('ollama_updated', () => {
      fetchModelsForProvider('ollama');
      if (els.settingsDialog.open) refreshOllamaPanel();
    });

    src.addEventListener('sessions_changed', async (ev) => {
      const data = JSON.parse(ev.data || '{}');
      await refreshSessions().catch(() => {});
      if (data.action === 'deleted' && data.sessionId === state.currentSessionId) {
        if (state.sessions.length > 0) {
          await selectSession(state.sessions[0].id).catch(() => {});
        } else {
          await createNewSession().catch(() => {});
        }
      } else if (data.action === 'updated' && data.sessionId === state.currentSessionId && data.session?.workspaceDir) {
        if (state.currentSession) state.currentSession.workspaceDir = data.session.workspaceDir;
        updateWorkspacePill(data.session.workspaceDir);
      }
    });

    src.addEventListener('session_synced', (ev) => {
      const data = JSON.parse(ev.data || '{}');
      if (data.sessionId === state.currentSessionId && !state.running && data.session) {
        state.currentSession = data.session;
        renderSessionTimeline(data.session);
      }
      refreshSessions().catch(() => {});
    });

    src.addEventListener('approval_resolved', (ev) => {
      const data = JSON.parse(ev.data || '{}');
      if (!data.approvalId) return;
      const bar = document.querySelector(`.approval-bar[data-approval-id="${CSS.escape(data.approvalId)}"]`);
      if (bar) bar.remove();
    });

    src.addEventListener('agent_event', (ev) => {
      const payload = JSON.parse(ev.data || '{}');
      if (!payload || payload.sessionId !== state.currentSessionId) {
        if (payload?.event === 'run_start' || payload?.event === 'run_complete') {
          refreshSessions().catch(() => {});
        }
        return;
      }

      if (payload.event === 'user_message') {
        state.streamNodes.clear();
        appendUserBubble(payload.data?.content || '');
        setRunningUI(true, 'Synced run started from another device…');
        return;
      }

      if (payload.event === 'run_start') {
        setRunningUI(true, `${payload.data?.providerName || 'Agent'} (${payload.data?.model || ''}) — starting…`);
      }

      handleStreamEvent(payload.event, payload.data || {});

      if (payload.event === 'run_complete' || payload.event === 'run_aborted' || payload.event === 'error') {
        setRunningUI(false);
        refreshSessions().catch(() => {});
      }
    });

    src.onerror = () => {
      updateSyncPill(false);
    };
  }

  /* -------------------- Bootstrap -------------------- */

  async function checkUpdates() {
    try {
      const info = await api('/api/update-check');
      if (info.updateAvailable) {
        els.updatePill.textContent = `Update v${info.latestVersion}`;
        els.updatePill.classList.add('has-update');
        els.updatePill.title = info.releaseNotes || 'New version available on GitHub';
      } else {
        els.updatePill.textContent = `v${info.currentVersion}`;
      }
    } catch {
      // Offline
    }
  }

  async function bootstrap() {
    try {
      let backendAvailable = false;
      const isStaticHost =
        window.location.protocol === 'file:' ||
        window.location.hostname.endsWith('.github.io');

      if (!isStaticHost) {
        try {
          const probe = await fetch('/api/auth/status');
          const ct = probe.headers.get('content-type') || '';
          if (probe.ok && ct.includes('application/json')) {
            const authRes = await probe.json();
            backendAvailable = true;
            if (authRes.pinRequired && !authRes.authenticated) {
              openPinDialog();
              return;
            }
          }
        } catch {
          backendAvailable = false;
        }
      }

      if (!backendAvailable && window.SovereignBrowserEngine) {
        state.browserStandalone = true;
      }

      const [config, health] = await Promise.all([api('/api/config'), api('/api/health')]);
      state.config = config;
      state.health = health;

      els.hostBadge.textContent = `${health.hostname} • ${health.platform}`;
      updateOllamaStatusPill(health.ollamaReachable, health.ollamaModelCount);
      updateWorkspacePill(config.workspaceDir);
      updateModePill(config.executionMode);
      populateProviderSelect();

      await refreshSessions();
      if (state.sessions.length > 0) {
        await selectSession(state.sessions[0].id);
      } else {
        await createNewSession();
      }

      connectSyncStream();
      fetchModelsForProvider(els.providerSelect.value);
      checkUpdates();
    } catch (err) {
      if (err.message !== 'Authentication required') {
        appendErrorNotice(`Failed to initialize dashboard: ${err.message}`);
      }
    }
  }

  bootstrap();
})();
