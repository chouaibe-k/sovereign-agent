const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Use isolated temporary data directory for tests
const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'sovereign-agent-test-'));
const tmpData = path.join(tmpBase, 'data');
const tmpWorkspace = path.join(tmpBase, 'workspace');
fs.mkdirSync(tmpWorkspace, { recursive: true });
process.env.SOVEREIGN_DATA_DIR = tmpData;

const { createAppServer } = require('../server');

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve(server.address().port);
    });
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

function parseSseFrames(text) {
  return text
    .split('\n\n')
    .map((block) => {
      let event = 'message';
      let data = '';
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data += line.slice(5).trim();
      }
      if (!data) return null;
      return { event, data: JSON.parse(data) };
    })
    .filter(Boolean);
}

async function runTests() {
  let mockTurn = 0;

  // Mock OpenAI-compatible SSE server that drives a multi-step tool loop
  const mockLlm = http.createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'mock-coder-7b' }] }));
      return;
    }

    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const body = JSON.parse(raw);
        mockTurn++;

        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache'
        });

        const sendChunk = (delta, finishReason = null) => {
          res.write(
            `data: ${JSON.stringify({
              choices: [{ index: 0, delta, finish_reason: finishReason }]
            })}\n\n`
          );
        };

        const hasToolMsg = body.messages.some((m) => m.role === 'tool');

        if (!hasToolMsg && body.tools) {
          // Step 1: emit reasoning + native tool call to write_file & run_shell
          sendChunk({ reasoning_content: 'Planning to create hello.js and run it.' });
          sendChunk({
            tool_calls: [
              {
                index: 0,
                id: 'call_write_1',
                type: 'function',
                function: {
                  name: 'write_file',
                  arguments: JSON.stringify({
                    path: 'hello.js',
                    content: 'console.log("SOVEREIGN_OK_42");\n'
                  })
                }
              },
              {
                index: 1,
                id: 'call_shell_1',
                type: 'function',
                function: {
                  name: 'run_shell',
                  arguments: JSON.stringify({ command: 'node hello.js' })
                }
              }
            ]
          });
          sendChunk({}, 'tool_calls');
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        // Step 2: verify tool results arrived and reply
        const shellResult = body.messages.find((m) => m.role === 'tool' && m.name === 'run_shell');
        const reply = shellResult?.content?.includes('SOVEREIGN_OK_42')
          ? 'Verified: created `hello.js` and observed `SOVEREIGN_OK_42`.'
          : `Tool result received: ${shellResult?.content || 'none'}`;
        sendChunk({ content: reply });
        sendChunk({}, 'stop');
        res.write('data: [DONE]\n\n');
        res.end();
      });
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });

  const mockPort = await listen(mockLlm);
  const appServer = createAppServer({ host: '127.0.0.1' });
  const appPort = await listen(appServer);
  const baseUrl = `http://127.0.0.1:${appPort}`;

  try {
    // 1. Static UI served
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('SovereignAgent'));

    // 2. Health endpoint
    const health = await fetch(`${baseUrl}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.port, appPort);

    // 3. Configure custom provider pointing to mock LLM + temp workspace
    const cfg = await fetch(`${baseUrl}/api/config`).then((r) => r.json());
    const customProv = cfg.providers.find((p) => p.id === 'custom');
    customProv.baseUrl = `http://127.0.0.1:${mockPort}/v1`;
    customProv.defaultModel = 'mock-coder-7b';

    const savedCfg = await fetch(`${baseUrl}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        activeProvider: 'custom',
        activeModel: 'mock-coder-7b',
        workspaceDir: tmpWorkspace,
        executionMode: 'auto',
        providers: cfg.providers
      })
    }).then((r) => r.json());
    assert.equal(savedCfg.activeProvider, 'custom');

    // 4. Fetch provider models dynamically
    const modelsRes = await fetch(`${baseUrl}/api/providers/custom/models`).then((r) => r.json());
    assert.equal(modelsRes.reachable, true);
    assert.equal(modelsRes.models[0].id, 'mock-coder-7b');

    // 5. System prompt & memory round-trip
    await fetch(`${baseUrl}/api/system-prompt`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Custom user rules active.' })
    });
    const sp = await fetch(`${baseUrl}/api/system-prompt`).then((r) => r.json());
    assert.equal(sp.content, 'Custom user rules active.');

    // 6. Create session & run full autonomous multi-step tool loop
    const session = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Test Run' })
    }).then((r) => r.json());

    const chatRes = await fetch(`${baseUrl}/api/sessions/${session.id}/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Create hello.js and run it.' })
    });
    assert.equal(chatRes.status, 200);
    const sseText = await chatRes.text();
    const events = parseSseFrames(sseText);

    assert.ok(events.some((e) => e.event === 'thinking_delta'));
    assert.ok(events.some((e) => e.event === 'tool_call' && e.data.name === 'write_file'));
    assert.ok(events.some((e) => e.event === 'tool_call' && e.data.name === 'run_shell'));
    const shellToolResult = events.find((e) => e.event === 'tool_result' && e.data.name === 'run_shell');
    assert.ok(shellToolResult && shellToolResult.data.ok === true);
    assert.ok(shellToolResult.data.output.includes('SOVEREIGN_OK_42'));
    assert.ok(events.some((e) => e.event === 'run_complete'));

    // Verify file actually written to workspace
    const written = fs.readFileSync(path.join(tmpWorkspace, 'hello.js'), 'utf8');
    assert.ok(written.includes('SOVEREIGN_OK_42'));

    // 7. Verify PIN authentication locks API and cookie unlocks it
    await fetch(`${baseUrl}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accessPin: '7391' })
    });

    const lockedRes = await fetch(`${baseUrl}/api/sessions`);
    assert.equal(lockedRes.status, 401);

    const badPinRes = await fetch(`${baseUrl}/api/auth/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '0000' })
    });
    assert.equal(badPinRes.status, 401);

    const goodPinRes = await fetch(`${baseUrl}/api/auth/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '7391' })
    });
    assert.equal(goodPinRes.status, 200);
    const setCookie = goodPinRes.headers.get('set-cookie');
    assert.ok(setCookie && setCookie.includes('sovereign_auth='));

    const unlockedRes = await fetch(`${baseUrl}/api/sessions`, {
      headers: { Cookie: setCookie.split(';')[0] }
    });
    assert.equal(unlockedRes.status, 200);

    // Clear PIN for subsequent tests
    await fetch(`${baseUrl}/api/config`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Cookie: setCookie.split(';')[0]
      },
      body: JSON.stringify({ accessPin: '', executionMode: 'confirm_write' })
    });

    // 8. Test human-in-the-loop approval flow (confirm_write)
    const approvalSession = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Approval Test' })
    }).then((r) => r.json());

    const approvalChatRes = await fetch(`${baseUrl}/api/sessions/${approvalSession.id}/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Run approval test' })
    });
    assert.equal(approvalChatRes.status, 200);

    const reader = approvalChatRes.body.getReader();
    const decoder = new TextDecoder();
    let sseBuf = '';
    let approvalsSeen = 0;
    let deniedResultSeen = false;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      sseBuf += decoder.decode(value, { stream: true });
      const frames = sseBuf.split('\n\n');
      sseBuf = frames.pop() || '';
      for (const frame of frames) {
        const parsed = parseSseFrames(`${frame}\n\n`)[0];
        if (!parsed) continue;
        if (parsed.event === 'approval_required') {
          approvalsSeen++;
          // Approve first tool, deny second tool
          const decision = approvalsSeen === 1 ? 'approve' : 'deny';
          const decRes = await fetch(`${baseUrl}/api/approvals/${parsed.data.approvalId}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ decision })
          });
          assert.equal(decRes.status, 200);
        }
        if (parsed.event === 'tool_result' && parsed.data.summary === 'Denied by user') {
          deniedResultSeen = true;
        }
      }
    }
    assert.equal(approvalsSeen, 2);
    assert.equal(deniedResultSeen, true);

    // 9. Test simultaneous multi-device live sync (/api/sync/events)
    await fetch(`${baseUrl}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ executionMode: 'auto' })
    });

    const syncController = new AbortController();
    const syncRes = await fetch(`${baseUrl}/api/sync/events?clientId=phone-device-1`, {
      signal: syncController.signal
    });
    assert.equal(syncRes.status, 200);

    const receivedSyncEvents = [];
    const syncReader = syncRes.body.getReader();
    const syncDecoder = new TextDecoder();
    let syncBuf = '';

    const pumpSync = (async () => {
      try {
        while (true) {
          const { done, value } = await syncReader.read();
          if (done) break;
          syncBuf += syncDecoder.decode(value, { stream: true });
          const blocks = syncBuf.split('\n\n');
          syncBuf = blocks.pop() || '';
          for (const b of blocks) {
            const parsed = parseSseFrames(`${b}\n\n`)[0];
            if (parsed) receivedSyncEvents.push(parsed);
          }
        }
      } catch {
        // Expected on abort
      }
    })();

    // Give sync stream a moment to register
    await new Promise((r) => setTimeout(r, 120));

    // Mutate rules + create session + run chat from PC client
    await fetch(`${baseUrl}/api/system-prompt`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Synced rules across PC and Android!' })
    });

    const syncedSession = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Synced Chat' })
    }).then((r) => r.json());

    const pcChatRes = await fetch(`${baseUrl}/api/sessions/${syncedSession.id}/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Sync-Client-Id': 'pc-browser-1'
      },
      body: JSON.stringify({ message: 'Hello from PC!' })
    });
    assert.equal(pcChatRes.status, 200);
    await pcChatRes.text();

    await new Promise((r) => setTimeout(r, 120));
    syncController.abort();
    await pumpSync;

    assert.ok(receivedSyncEvents.some((e) => e.event === 'sync_hello'));
    assert.ok(
      receivedSyncEvents.some(
        (e) => e.event === 'rules_updated' && e.data.content.includes('Synced rules across PC and Android!')
      )
    );
    assert.ok(receivedSyncEvents.some((e) => e.event === 'sessions_changed' && e.data.action === 'created'));
    assert.ok(
      receivedSyncEvents.some(
        (e) => e.event === 'agent_event' && e.data.event === 'user_message' && e.data.data.content === 'Hello from PC!'
      )
    );
    assert.ok(
      receivedSyncEvents.some(
        (e) => e.event === 'agent_event' && e.data.event === 'tool_result' && e.data.data.name === 'run_shell'
      )
    );
    assert.ok(
      receivedSyncEvents.some(
        (e) => e.event === 'agent_event' && e.data.event === 'run_complete'
      )
    );

    // 10. Test standalone phone <-> PC two-way snapshot and session upsert
    const snap = await fetch(`${baseUrl}/api/sync/snapshot`).then((r) => r.json());
    assert.ok(snap.config && Array.isArray(snap.sessions) && snap.sessions.length >= 1);
    assert.ok(snap.systemPrompt.includes('Synced rules across PC and Android!'));

    const phoneCreatedId = 'phone-standalone-session-1';
    const upsertRes = await fetch(`${baseUrl}/api/sessions/${phoneCreatedId}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'X-Sync-Client-Id': 'android-standalone-1'
      },
      body: JSON.stringify({
        id: phoneCreatedId,
        title: 'Created Offline on Phone',
        messages: [{ role: 'user', content: 'Standalone mobile task' }],
        timeline: [{ id: 't1', type: 'user', content: 'Standalone mobile task' }]
      })
    });
    assert.equal(upsertRes.status, 200);
    const loadedBack = await fetch(`${baseUrl}/api/sessions/${phoneCreatedId}`).then((r) => r.json());
    assert.equal(loadedBack.title, 'Created Offline on Phone');
    assert.equal(loadedBack.messages.length, 1);

    console.log('ALL SOVEREIGN AGENT TESTS PASSED! (10/10 suites)');
  } finally {
    await close(appServer);
    await close(mockLlm);
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
