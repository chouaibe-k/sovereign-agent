const crypto = require('node:crypto');
const os = require('node:os');
const { loadConfig, getProvider, loadSystemPrompt, loadMemory } = require('./config');
const { streamChatCompletion } = require('./providers');
const { TOOL_SCHEMAS, buildPromptToolsInstructions, isWriteTool, executeTool } = require('./tools');
const { loadSession, saveSession } = require('./sessions');

// Track active runs so they can be stopped immediately
const activeRuns = new Map(); // sessionId -> { controller }
// Track pending tool approvals
const pendingApprovals = new Map(); // approvalId -> { resolve, sessionId }

function parseFallbackToolCalls(text) {
  if (!text || !text.includes('<tool_call>')) return [];
  const calls = [];
  const regex = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi;
  let match;
  while ((match = regex.exec(text)) !== null) {
    const raw = match[1].trim();
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.name === 'string') {
        calls.push({
          id: `call_${crypto.randomUUID().slice(0, 8)}`,
          type: 'function',
          function: {
            name: parsed.name,
            arguments:
              typeof parsed.arguments === 'string'
                ? parsed.arguments
                : JSON.stringify(parsed.arguments || {})
          }
        });
      }
    } catch {
      // Ignore malformed JSON block
    }
  }
  return calls;
}

function stripFallbackToolCallTags(text) {
  return String(text || '')
    .replace(/<tool_call>\s*[\s\S]*?\s*<\/tool_call>/gi, '')
    .trim();
}

function buildRuntimeSystemPrompt(config, workspaceDir, usePromptTools) {
  const userRules = loadSystemPrompt().trim();
  const memory = loadMemory().trim();

  const shellLabel =
    config.shellPreference === 'auto'
      ? process.platform === 'win32'
        ? 'PowerShell (Windows)'
        : 'Bash'
      : config.shellPreference;

  const envBlock = `
## Runtime Environment
- Operating System: ${os.type()} ${os.release()} (${process.platform} / ${process.arch})
- Hostname: ${os.hostname()}
- Active Workspace: ${workspaceDir}
- Filesystem Scope: ${config.allowOutsideWorkspace ? 'Unrestricted (full local machine access)' : `Scoped to ${workspaceDir}`}
- Default Shell: ${shellLabel}
- Current Local Time: ${new Date().toString()}
`;

  const memoryBlock = memory
    ? `\n## Persistent Local Memory (data/memory.md)\n${memory.slice(0, 8000)}\n`
    : '';

  const fallbackBlock = usePromptTools ? `\n${buildPromptToolsInstructions()}\n` : '';

  return `${userRules}\n${envBlock}${memoryBlock}${fallbackBlock}`.trim();
}

function needsApproval(executionMode, toolName, sessionAutoApproved) {
  if (sessionAutoApproved) return false;
  if (executionMode === 'auto') return false;
  if (executionMode === 'confirm_all') return true;
  if (executionMode === 'confirm_write') return isWriteTool(toolName);
  return false;
}

function waitForApproval(approvalId, sessionId, signal) {
  return new Promise((resolve) => {
    const onAbort = () => {
      pendingApprovals.delete(approvalId);
      resolve({ decision: 'abort' });
    };
    if (signal) {
      if (signal.aborted) return resolve({ decision: 'abort' });
      signal.addEventListener('abort', onAbort, { once: true });
    }
    pendingApprovals.set(approvalId, {
      sessionId,
      resolve: (payload) => {
        if (signal) signal.removeEventListener('abort', onAbort);
        pendingApprovals.delete(approvalId);
        resolve(payload);
      }
    });
  });
}

function resolveApproval(approvalId, decision) {
  const entry = pendingApprovals.get(approvalId);
  if (!entry) return false;
  entry.resolve({ decision });
  return true;
}

function stopSessionRun(sessionId) {
  const run = activeRuns.get(sessionId);
  if (run) {
    run.controller.abort();
    activeRuns.delete(sessionId);
  }
  for (const [id, entry] of pendingApprovals.entries()) {
    if (entry.sessionId === sessionId) {
      entry.resolve({ decision: 'abort' });
      pendingApprovals.delete(id);
    }
  }
  return Boolean(run);
}

function isUnsupportedToolsError(err) {
  const msg = `${err.message || ''} ${err.rawBody || ''}`.toLowerCase();
  return (
    err.status === 400 &&
    (msg.includes('does not support tools') ||
      msg.includes('tool_calls') ||
      msg.includes('tools is not supported') ||
      msg.includes('function calling') ||
      msg.includes('unsupported parameter: tools'))
  );
}

function safeParseArgs(rawArgs) {
  if (!rawArgs) return {};
  if (typeof rawArgs === 'object') return rawArgs;
  try {
    return JSON.parse(rawArgs);
  } catch {
    return { _raw: rawArgs };
  }
}

async function runAgentTurn({
  sessionId,
  userMessage,
  providerId,
  modelOverride,
  workspaceOverride,
  emit
}) {
  const session = loadSession(sessionId);
  if (!session) throw new Error('Session not found');

  // Stop any existing run on this session first
  if (activeRuns.has(sessionId)) {
    stopSessionRun(sessionId);
  }

  const controller = new AbortController();
  activeRuns.set(sessionId, { controller });

  const config = loadConfig();
  const provider = getProvider(config, providerId || session.provider || config.activeProvider);
  const model = modelOverride || session.model || provider.defaultModel || config.activeModel;
  const workspaceDir = workspaceOverride || session.workspaceDir || config.workspaceDir;

  session.provider = provider.id;
  session.model = model;
  session.workspaceDir = workspaceDir;

  // Auto-title new session from first user prompt
  if (session.messages.length === 0 && (!session.title || session.title === 'New Session')) {
    session.title = userMessage.replace(/\s+/g, ' ').trim().slice(0, 64) || 'New Session';
  }

  // Append user message
  session.messages.push({ role: 'user', content: userMessage });
  session.timeline.push({
    id: crypto.randomUUID(),
    type: 'user',
    content: userMessage,
    timestamp: new Date().toISOString()
  });
  saveSession(session);

  emit('run_start', {
    sessionId: session.id,
    title: session.title,
    provider: provider.id,
    providerName: provider.name,
    model,
    workspaceDir
  });

  let usePromptTools = config.toolCallingMode === 'prompt';
  let sessionAutoApproved = false;
  const maxSteps = config.maxSteps || 25;

  try {
    for (let step = 1; step <= maxSteps; step++) {
      if (controller.signal.aborted) {
        emit('run_aborted', { step });
        break;
      }

      const stepId = crypto.randomUUID();
      emit('step_start', { step, maxSteps, stepId, provider: provider.name, model });

      const systemPrompt = buildRuntimeSystemPrompt(config, workspaceDir, usePromptTools);
      const llmMessages = [
        { role: 'system', content: systemPrompt },
        ...session.messages
      ];

      let result;
      try {
        result = await streamChatCompletion({
          provider,
          model,
          messages: llmMessages,
          tools: usePromptTools ? undefined : TOOL_SCHEMAS,
          temperature: config.temperature,
          signal: controller.signal,
          onThinking: (delta) => emit('thinking_delta', { stepId, delta }),
          onToken: (delta) => emit('token_delta', { stepId, delta })
        });
      } catch (err) {
        if (controller.signal.aborted) {
          emit('run_aborted', { step });
          break;
        }
        // Automatically retry in prompt-based tool mode if local model rejects native tools
        if (!usePromptTools && config.toolCallingMode === 'auto' && isUnsupportedToolsError(err)) {
          usePromptTools = true;
          emit('status', {
            message: `${model} does not support native tool API; switched automatically to XML tool-calling mode.`
          });
          step--;
          continue;
        }
        throw err;
      }

      let toolCalls = result.toolCalls || [];
      let assistantText = result.content || '';
      const usedFallbackProtocol = toolCalls.length === 0 && assistantText.includes('<tool_call>');

      if (usedFallbackProtocol) {
        toolCalls = parseFallbackToolCalls(assistantText);
        assistantText = stripFallbackToolCallTags(assistantText);
      }

      if (result.thinking && result.thinking.trim()) {
        session.timeline.push({
          id: crypto.randomUUID(),
          type: 'thinking',
          content: result.thinking,
          step,
          timestamp: new Date().toISOString()
        });
      }

      if (assistantText.trim()) {
        session.timeline.push({
          id: stepId,
          type: 'assistant',
          content: assistantText,
          model,
          step,
          timestamp: new Date().toISOString()
        });
      }

      // Store assistant turn in LLM history
      if (toolCalls.length > 0 && !usedFallbackProtocol && !usePromptTools) {
        session.messages.push({
          role: 'assistant',
          content: assistantText || null,
          tool_calls: toolCalls
        });
      } else {
        session.messages.push({
          role: 'assistant',
          content: result.content || ''
        });
      }

      emit('step_message_done', {
        stepId,
        step,
        content: assistantText,
        thinking: result.thinking || '',
        toolCallCount: toolCalls.length
      });

      saveSession(session);

      // No tool calls -> agent completed its answer
      if (toolCalls.length === 0) {
        emit('run_complete', {
          sessionId: session.id,
          title: session.title,
          stepsUsed: step
        });
        break;
      }

      // Execute each requested tool call in sequence
      const fallbackToolOutputs = [];

      for (const tc of toolCalls) {
        if (controller.signal.aborted) break;

        const toolName = tc.function.name;
        const toolArgs = safeParseArgs(tc.function.arguments);
        const callUiId = tc.id || crypto.randomUUID();

        emit('tool_call', {
          id: callUiId,
          name: toolName,
          arguments: toolArgs,
          step
        });

        let approved = true;
        if (needsApproval(config.executionMode, toolName, sessionAutoApproved)) {
          const approvalId = crypto.randomUUID();
          emit('approval_required', {
            approvalId,
            toolCallId: callUiId,
            name: toolName,
            arguments: toolArgs
          });

          const response = await waitForApproval(approvalId, sessionId, controller.signal);
          if (response.decision === 'abort') {
            emit('run_aborted', { step });
            approved = false;
            break;
          }
          if (response.decision === 'approve_session') {
            sessionAutoApproved = true;
            approved = true;
          } else if (response.decision === 'approve') {
            approved = true;
          } else {
            approved = false;
          }
        }

        let toolResult;
        if (!approved) {
          toolResult = {
            ok: false,
            summary: 'Denied by user',
            output: `Tool execution "${toolName}" was denied by the user.`
          };
        } else {
          try {
            toolResult = await executeTool(toolName, toolArgs, {
              workspaceDir,
              allowOutsideWorkspace: config.allowOutsideWorkspace,
              shellPreference: config.shellPreference,
              shellTimeoutMs: config.shellTimeoutMs,
              signal: controller.signal,
              onOutput: (streamName, chunk) => {
                emit('tool_output', {
                  id: callUiId,
                  stream: streamName,
                  chunk
                });
              }
            });
          } catch (err) {
            toolResult = {
              ok: false,
              summary: `Error: ${err.message}`,
              output: `Tool error (${toolName}): ${err.message}`
            };
          }
        }

        emit('tool_result', {
          id: callUiId,
          name: toolName,
          ok: toolResult.ok,
          summary: toolResult.summary,
          output: toolResult.output
        });

        session.timeline.push({
          id: callUiId,
          type: 'tool',
          name: toolName,
          arguments: toolArgs,
          ok: toolResult.ok,
          summary: toolResult.summary,
          output: toolResult.output,
          step,
          timestamp: new Date().toISOString()
        });

        if (usedFallbackProtocol || usePromptTools) {
          fallbackToolOutputs.push(
            `<tool_result name="${toolName}" ok="${toolResult.ok}">\n${toolResult.output}\n</tool_result>`
          );
        } else {
          session.messages.push({
            role: 'tool',
            tool_call_id: tc.id,
            name: toolName,
            content: toolResult.output
          });
        }

        saveSession(session);
      }

      if ((usedFallbackProtocol || usePromptTools) && fallbackToolOutputs.length > 0) {
        session.messages.push({
          role: 'user',
          content: fallbackToolOutputs.join('\n\n')
        });
        saveSession(session);
      }

      if (step === maxSteps) {
        emit('status', {
          message: `Reached step limit (${maxSteps}). Send "continue" to keep going or raise Max Steps in Settings.`
        });
        emit('run_complete', {
          sessionId: session.id,
          title: session.title,
          stepsUsed: step,
          reachedLimit: true
        });
      }
    }
  } catch (err) {
    if (controller.signal.aborted) {
      emit('run_aborted', {});
    } else {
      const errorMsg = err.message || String(err);
      session.timeline.push({
        id: crypto.randomUUID(),
        type: 'error',
        content: errorMsg,
        timestamp: new Date().toISOString()
      });
      saveSession(session);
      emit('error', { message: errorMsg });
    }
  } finally {
    if (activeRuns.get(sessionId)?.controller === controller) {
      activeRuns.delete(sessionId);
    }
  }
}

module.exports = {
  runAgentTurn,
  stopSessionRun,
  resolveApproval
};
