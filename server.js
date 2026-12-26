const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const pkg = require('./package.json');
const versionMeta = require('./version.json');
const {
  APP_ROOT,
  loadConfig,
  saveConfig,
  getProvider,
  loadSystemPrompt,
  saveSystemPrompt,
  loadMemory,
  saveMemory
} = require('./src/config');
const { listOllamaModels, pullOllamaModel, listProviderModels } = require('./src/providers');
const {
  createSession,
  loadSession,
  listSessions,
  loadAllSessionsFull,
  upsertSession,
  updateSessionMeta,
  deleteSession
} = require('./src/sessions');
const { runAgentTurn, stopSessionRun, resolveApproval } = require('./src/agent');
const sync = require('./src/sync');

const PUBLIC_DIR = path.join(APP_ROOT, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json'
};

function parseCliArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--host' && argv[i + 1]) {
      out.host = argv[++i];
    } else if (arg === '--port' && argv[i + 1]) {
      out.port = Number(argv[++i]);
    } else if (arg === '--lan') {
      out.host = '0.0.0.0';
    }
  }
  return out;
}

function getLanAddresses() {
  const ifaces = os.networkInterfaces();
  const ips = [];
  for (const [name, list] of Object.entries(ifaces)) {
    for (const info of list || []) {
      if (info.family === 'IPv4' && !info.internal) {
        ips.push({ iface: name, address: info.address });
      }
    }
  }
  return ips;
}

function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function startSse(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.flushHeaders?.();
  return (event, data) => {
    if (res.writableEnded) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const map = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    map[k] = decodeURIComponent(v);
  }
  return map;
}

function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function pinDigest(pin) {
  return crypto.createHash('sha256').update(`sovereign-pin:${pin}`).digest('hex');
}

function isAuthorized(req, config) {
  const pin = String(config.accessPin || '').trim();
  if (!pin) return true;
  const headerPin = req.headers['x-agent-pin'];
  if (headerPin && timingSafeEqualStr(headerPin, pin)) return true;
  const cookies = parseCookies(req);
  if (cookies.sovereign_auth && timingSafeEqualStr(cookies.sovereign_auth, pinDigest(pin))) {
    return true;
  }
  return false;
}

function serveStatic(req, res, pathname) {
  const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const fullPath = path.resolve(PUBLIC_DIR, relPath);
  if (!fullPath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  if (!fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  const ext = path.extname(fullPath).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': 'no-cache'
  });
  fs.createReadStream(fullPath).pipe(res);
}

async function checkForUpdates() {
  const urls = [
    {
      url: 'https://api.github.com/repos/chouaibe-k/sovereign-agent/contents/version.json?ref=main',
      headers: {
        Accept: 'application/vnd.github.raw+json',
        'Cache-Control': 'no-cache',
        'User-Agent': 'SovereignAgent'
      }
    },
    {
      url: 'https://raw.githubusercontent.com/chouaibe-k/sovereign-agent/main/version.json',
      headers: { 'Cache-Control': 'no-cache', 'User-Agent': 'SovereignAgent' }
    }
  ];

  let latest = null;
  await Promise.all(
    urls.map(async ({ url, headers }) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4500);
      try {
        const res = await fetch(url, { headers, signal: controller.signal });
        if (!res.ok) return;
        const json = await res.json();
        if (json && typeof json.versionCode === 'number') {
          if (!latest || json.versionCode > latest.versionCode) {
            latest = json;
          }
        }
      } catch {
        // Offline or repo not pushed yet
      } finally {
        clearTimeout(timer);
      }
    })
  );

  return {
    currentVersion: versionMeta.versionName || pkg.version,
    currentCode: versionMeta.versionCode || 1,
    latestVersion: latest?.versionName || versionMeta.versionName || pkg.version,
    latestCode: latest?.versionCode || versionMeta.versionCode || 1,
    updateAvailable: Boolean(latest && latest.versionCode > (versionMeta.versionCode || 1)),
    releaseNotes: latest?.releaseNotes || '',
    repoUrl: 'https://github.com/chouaibe-k/sovereign-agent'
  };
}

function createAppServer(options = {}) {
  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const pathname = urlObj.pathname;
      const method = req.method || 'GET';

      // Static frontend assets
      if (!pathname.startsWith('/api/')) {
        if (method !== 'GET' && method !== 'HEAD') {
          res.writeHead(405);
          res.end('Method Not Allowed');
          return;
        }
        serveStatic(req, res, pathname);
        return;
      }

      const config = loadConfig();

      // Auth status & login routes (accessible before auth)
      if (pathname === '/api/auth/status' && method === 'GET') {
        const pinRequired = Boolean(String(config.accessPin || '').trim());
        sendJson(res, 200, {
          pinRequired,
          authenticated: isAuthorized(req, config)
        });
        return;
      }

      if (pathname === '/api/auth/verify' && method === 'POST') {
        const body = await readJsonBody(req);
        const pin = String(config.accessPin || '').trim();
        if (!pin || timingSafeEqualStr(body.pin || '', pin)) {
          const cookieVal = pin ? pinDigest(pin) : '';
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Set-Cookie': `sovereign_auth=${encodeURIComponent(cookieVal)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`
          });
          res.end(JSON.stringify({ ok: true }));
        } else {
          sendJson(res, 401, { ok: false, error: 'Invalid PIN' });
        }
        return;
      }

      // Discovery / health endpoint (returns minimal info if PIN-locked so Android Wi-Fi scanner finds your PC)
      if (pathname === '/api/health' && method === 'GET') {
        const pinRequired = Boolean(String(config.accessPin || '').trim());
        const authed = isAuthorized(req, config);
        const addr = server.address();
        const activePort = typeof addr === 'object' && addr ? addr.port : config.port;
        const activeHost = options.host || config.bindHost || '127.0.0.1';
        if (!authed) {
          sendJson(res, 200, {
            ok: true,
            app: 'SovereignAgent',
            version: versionMeta.versionName || pkg.version,
            hostname: os.hostname(),
            platform: process.platform,
            port: activePort,
            pinRequired,
            connectedDevices: sync.getClientCount()
          });
          return;
        }
        const ollamaProvider = getProvider(config, 'ollama');
        const ollama = await listOllamaModels(ollamaProvider?.nativeUrl || 'http://127.0.0.1:11434');
        sendJson(res, 200, {
          ok: true,
          app: 'SovereignAgent',
          version: versionMeta.versionName || pkg.version,
          platform: process.platform,
          arch: process.arch,
          osRelease: os.release(),
          hostname: os.hostname(),
          nodeVersion: process.version,
          bindHost: activeHost,
          port: activePort,
          pinRequired,
          lanIps: getLanAddresses(),
          connectedDevices: sync.getClientCount(),
          ollamaReachable: ollama.reachable,
          ollamaModelCount: ollama.models.length
        });
        return;
      }

      // Enforce PIN if configured
      if (!isAuthorized(req, config)) {
        sendJson(res, 401, { error: 'Authentication required', pinRequired: true });
        return;
      }

      // Real-time multi-device sync SSE stream (PC + Android live simultaneous sync)
      if (pathname === '/api/sync/events' && method === 'GET') {
        const clientId = urlObj.searchParams.get('clientId') || '';
        sync.registerClient(res, clientId);
        return;
      }

      // Full snapshot for standalone phone <-> PC two-way state sync
      if (pathname === '/api/sync/snapshot' && method === 'GET') {
        sendJson(res, 200, {
          config,
          systemPrompt: loadSystemPrompt(),
          memory: loadMemory(),
          sessions: loadAllSessionsFull()
        });
        return;
      }

      if (pathname === '/api/update-check' && method === 'GET') {
        const info = await checkForUpdates();
        sendJson(res, 200, info);
        return;
      }

      // Config CRUD
      if (pathname === '/api/config' && method === 'GET') {
        sendJson(res, 200, config);
        return;
      }

      if (pathname === '/api/config' && method === 'PUT') {
        const body = await readJsonBody(req);
        const updated = saveConfig(body);
        sync.broadcast('config_updated', updated);
        sendJson(res, 200, updated);
        return;
      }

      // System Prompt (SOUL / Rules)
      if (pathname === '/api/system-prompt' && method === 'GET') {
        sendJson(res, 200, { content: loadSystemPrompt() });
        return;
      }

      if (pathname === '/api/system-prompt' && method === 'PUT') {
        const body = await readJsonBody(req);
        const content = saveSystemPrompt(body.content ?? '');
        sync.broadcast('rules_updated', { content });
        sendJson(res, 200, { ok: true, content });
        return;
      }

      // Persistent Memory
      if (pathname === '/api/memory' && method === 'GET') {
        sendJson(res, 200, { content: loadMemory() });
        return;
      }

      if (pathname === '/api/memory' && method === 'PUT') {
        const body = await readJsonBody(req);
        const content = saveMemory(body.content ?? '');
        sync.broadcast('memory_updated', { content });
        sendJson(res, 200, { ok: true, content });
        return;
      }

      // Dynamic provider model listing
      const modelsMatch = pathname.match(/^\/api\/providers\/([^/]+)\/models$/);
      if (modelsMatch && method === 'GET') {
        const providerId = decodeURIComponent(modelsMatch[1]);
        const provider = config.providers.find((p) => p.id === providerId);
        if (!provider) {
          sendJson(res, 404, { error: 'Provider not found' });
          return;
        }
        const result = await listProviderModels(provider);
        sendJson(res, 200, result);
        return;
      }

      // Pull Ollama model with streaming progress
      if (pathname === '/api/ollama/pull' && method === 'POST') {
        const body = await readJsonBody(req);
        const modelName = String(body.model || '').trim();
        if (!modelName) {
          sendJson(res, 400, { error: 'model name is required' });
          return;
        }
        const ollamaProvider = getProvider(config, 'ollama');
        const emit = startSse(res);
        const controller = new AbortController();
        res.on('close', () => {
          if (!res.writableEnded) controller.abort();
        });
        try {
          await pullOllamaModel(
            ollamaProvider?.nativeUrl || 'http://127.0.0.1:11434',
            modelName,
            (progress) => emit('progress', progress),
            controller.signal
          );
          emit('done', { ok: true, model: modelName });
          sync.broadcast('ollama_updated', { model: modelName });
        } catch (err) {
          emit('error', { message: err.message });
        } finally {
          res.end();
        }
        return;
      }

      // Sessions CRUD
      if (pathname === '/api/sessions' && method === 'GET') {
        sendJson(res, 200, { sessions: listSessions() });
        return;
      }

      if (pathname === '/api/sessions' && method === 'POST') {
        const body = await readJsonBody(req);
        const session = createSession({
          title: body.title || 'New Session',
          provider: body.provider || config.activeProvider,
          model: body.model || config.activeModel,
          workspaceDir: body.workspaceDir || config.workspaceDir
        });
        sync.broadcast('sessions_changed', { action: 'created', sessionId: session.id, session });
        sendJson(res, 201, session);
        return;
      }

      const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
      if (sessionMatch) {
        const sessionId = decodeURIComponent(sessionMatch[1]);
        if (method === 'GET') {
          const session = loadSession(sessionId);
          if (!session) return sendJson(res, 404, { error: 'Session not found' });
          sendJson(res, 200, session);
          return;
        }
        if (method === 'PUT') {
          const body = await readJsonBody(req, 8 * 1024 * 1024);
          const originClientId = String(req.headers['x-sync-client-id'] || '').trim();
          const upserted = upsertSession(sessionId, body);
          sync.broadcast(
            'session_synced',
            { sessionId, session: upserted },
            { excludeClientId: originClientId || undefined }
          );
          sync.broadcast(
            'sessions_changed',
            { action: 'updated', sessionId, session: upserted },
            { excludeClientId: originClientId || undefined }
          );
          sendJson(res, 200, upserted);
          return;
        }
        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          const updated = updateSessionMeta(sessionId, body);
          if (!updated) return sendJson(res, 404, { error: 'Session not found' });
          sync.broadcast('sessions_changed', { action: 'updated', sessionId, session: updated });
          sendJson(res, 200, updated);
          return;
        }
        if (method === 'DELETE') {
          stopSessionRun(sessionId);
          const deleted = deleteSession(sessionId);
          if (deleted) {
            sync.broadcast('sessions_changed', { action: 'deleted', sessionId });
          }
          sendJson(res, deleted ? 200 : 404, { ok: deleted });
          return;
        }
      }

      // Chat stream endpoint (simultaneously broadcasts every event to all connected PC & Android clients)
      const chatMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/chat$/);
      if (chatMatch && method === 'POST') {
        const sessionId = decodeURIComponent(chatMatch[1]);
        const body = await readJsonBody(req);
        const message = String(body.message || '').trim();
        if (!message) {
          sendJson(res, 400, { error: 'message is required' });
          return;
        }
        if (!loadSession(sessionId)) {
          sendJson(res, 404, { error: 'Session not found' });
          return;
        }

        const originClientId = String(req.headers['x-sync-client-id'] || '').trim();
        const directEmit = startSse(res);
        res.on('close', () => {
          if (!res.writableEnded) {
            stopSessionRun(sessionId);
          }
        });

        // Notify all other connected devices immediately of the user prompt
        sync.broadcast(
          'agent_event',
          { sessionId, event: 'user_message', data: { content: message, timestamp: new Date().toISOString() } },
          { excludeClientId: originClientId || undefined }
        );

        const emit = (eventName, payload) => {
          directEmit(eventName, payload);
          sync.broadcast(
            'agent_event',
            { sessionId, event: eventName, data: payload },
            { excludeClientId: originClientId || undefined }
          );
        };

        try {
          await runAgentTurn({
            sessionId,
            userMessage: message,
            providerId: body.provider,
            modelOverride: body.model,
            workspaceOverride: body.workspaceDir,
            emit
          });
          sync.broadcast('sessions_changed', { action: 'updated', sessionId });
        } catch (err) {
          emit('error', { message: err.message });
        } finally {
          if (!res.writableEnded) res.end();
        }
        return;
      }

      // Stop active agent run
      const stopMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/stop$/);
      if (stopMatch && method === 'POST') {
        const sessionId = decodeURIComponent(stopMatch[1]);
        const stopped = stopSessionRun(sessionId);
        sendJson(res, 200, { ok: true, stopped });
        return;
      }

      // Tool approval decision
      const approvalMatch = pathname.match(/^\/api\/approvals\/([^/]+)$/);
      if (approvalMatch && method === 'POST') {
        const approvalId = decodeURIComponent(approvalMatch[1]);
        const body = await readJsonBody(req);
        const decision = body.decision || 'deny';
        const ok = resolveApproval(approvalId, decision);
        if (ok) {
          sync.broadcast('approval_resolved', { approvalId, decision });
        }
        sendJson(res, ok ? 200 : 404, { ok });
        return;
      }

      sendJson(res, 404, { error: 'API route not found' });
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, { error: err.message || 'Internal server error' });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  return server;
}

if (require.main === module) {
  const cli = parseCliArgs(process.argv.slice(2));
  const config = loadConfig();
  const host = cli.host || process.env.HOST || config.bindHost || '127.0.0.1';
  const port = cli.port || Number(process.env.PORT) || config.port || 4321;

  const server = createAppServer({ host });
  server.listen(port, host, () => {
    const lanIps = getLanAddresses();
    console.log('');
    console.log(`  SovereignAgent v${versionMeta.versionName || pkg.version}`);
    console.log(`  Local:   http://127.0.0.1:${port}`);
    if (host === '0.0.0.0' && lanIps.length > 0) {
      for (const ip of lanIps) {
        console.log(`  Phone:   http://${ip.address}:${port}  (${ip.iface})`);
      }
    } else {
      console.log(`  Phone:   Run with --lan (or set Bind Host to 0.0.0.0 in Settings) for Wi-Fi access`);
    }
    console.log(`  Data:    ${path.join(APP_ROOT, 'data')}`);
    console.log('');
  });
}

module.exports = { createAppServer };
