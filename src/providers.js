const crypto = require('node:crypto');

function trimTrailingSlash(url) {
  return String(url || '').replace(/\/+$/, '');
}

function buildHeaders(provider) {
  const headers = {
    'Content-Type': 'application/json'
  };
  if (provider.apiKey && provider.apiKey.trim()) {
    headers.Authorization = `Bearer ${provider.apiKey.trim()}`;
  }
  if (provider.id === 'openrouter') {
    headers['HTTP-Referer'] = 'http://localhost:4321';
    headers['X-Title'] = 'SovereignAgent';
  }
  return headers;
}

async function listOllamaModels(nativeUrl = 'http://127.0.0.1:11434') {
  const base = trimTrailingSlash(nativeUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3500);
  try {
    const res = await fetch(`${base}/api/tags`, { signal: controller.signal });
    if (!res.ok) {
      throw new Error(`Ollama returned HTTP ${res.status}`);
    }
    const data = await res.json();
    const models = (data.models || []).map((m) => ({
      id: m.name,
      name: m.name,
      size: m.size || 0,
      parameterSize: m.details?.parameter_size || '',
      quantization: m.details?.quantization_level || '',
      family: m.details?.family || '',
      modifiedAt: m.modified_at || ''
    }));
    return { reachable: true, models };
  } catch (err) {
    return { reachable: false, models: [], error: err.message };
  } finally {
    clearTimeout(timer);
  }
}

async function pullOllamaModel(nativeUrl, modelName, onProgress, signal) {
  const base = trimTrailingSlash(nativeUrl || 'http://127.0.0.1:11434');
  const res = await fetch(`${base}/api/pull`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: modelName, stream: true }),
    signal
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Ollama pull failed (${res.status}): ${text || res.statusText}`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const chunk = JSON.parse(trimmed);
        if (chunk.error) {
          throw new Error(chunk.error);
        }
        if (onProgress) onProgress(chunk);
      } catch (err) {
        if (err.message && !trimmed.startsWith('{')) continue;
        if (trimmed.startsWith('{')) throw err;
      }
    }
  }
}

async function listProviderModels(provider) {
  if (!provider) return { reachable: false, models: [], error: 'Provider not found' };

  if (provider.id === 'ollama' || provider.nativeUrl) {
    const ollamaResult = await listOllamaModels(
      provider.nativeUrl || trimTrailingSlash(provider.baseUrl).replace(/\/v1$/, '')
    );
    if (ollamaResult.reachable) {
      return ollamaResult;
    }
    if (provider.id === 'ollama') {
      return ollamaResult;
    }
  }

  const base = trimTrailingSlash(provider.baseUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(`${base}/models`, {
      headers: buildHeaders(provider),
      signal: controller.signal
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      return {
        reachable: false,
        models: provider.defaultModel ? [{ id: provider.defaultModel, name: provider.defaultModel }] : [],
        error: `HTTP ${res.status}: ${body.slice(0, 160)}`
      };
    }
    const json = await res.json();
    const rawList = Array.isArray(json.data) ? json.data : Array.isArray(json.models) ? json.models : [];
    const models = rawList
      .map((item) => ({
        id: item.id || item.name,
        name: item.name || item.id,
        contextLength: item.context_length || null
      }))
      .filter((m) => m.id)
      .slice(0, 250);
    return { reachable: true, models };
  } catch (err) {
    return {
      reachable: false,
      models: provider.defaultModel ? [{ id: provider.defaultModel, name: provider.defaultModel }] : [],
      error: err.message
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Stream a chat completion from any OpenAI-compatible API (Ollama, LM Studio, OpenRouter, DeepSeek, Groq, OpenAI, llama.cpp, vLLM).
 * Supports incremental content, reasoning_content/reasoning, and native tool_calls.
 */
async function streamChatCompletion({
  provider,
  model,
  messages,
  tools,
  temperature = 0.2,
  signal,
  onToken,
  onThinking
}) {
  const base = trimTrailingSlash(provider.baseUrl);
  const endpoint = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;

  const body = {
    model,
    messages,
    temperature,
    stream: true
  };

  if (Array.isArray(tools) && tools.length > 0) {
    body.tools = tools;
    body.tool_choice = 'auto';
  }

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: buildHeaders(provider),
    body: JSON.stringify(body),
    signal
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    const err = new Error(`Provider error (${res.status}): ${errText.slice(0, 500) || res.statusText}`);
    err.status = res.status;
    err.rawBody = errText;
    throw err;
  }

  const contentType = res.headers.get('content-type') || '';

  // Handle non-streaming JSON fallback gracefully if a local proxy ignores stream: true
  if (contentType.includes('application/json')) {
    const json = await res.json();
    const choice = json.choices?.[0];
    const msg = choice?.message || {};
    const content = msg.content || '';
    const reasoning = msg.reasoning_content || msg.reasoning || '';
    if (reasoning && onThinking) onThinking(reasoning);
    if (content && onToken) onToken(content);
    const toolCalls = (msg.tool_calls || []).map((tc) => ({
      id: tc.id || `call_${crypto.randomUUID().slice(0, 8)}`,
      type: 'function',
      function: {
        name: tc.function?.name || '',
        arguments:
          typeof tc.function?.arguments === 'string'
            ? tc.function.arguments
            : JSON.stringify(tc.function?.arguments || {})
      }
    }));
    return {
      content,
      thinking: reasoning,
      toolCalls,
      finishReason: choice?.finish_reason || 'stop',
      usage: json.usage || null
    };
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  let thinking = '';
  let finishReason = null;
  let usage = null;
  const toolCallMap = new Map();

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith(':')) continue;
      if (!line.startsWith('data:')) continue;

      const payload = line.slice(5).trim();
      if (payload === '[DONE]') continue;

      let parsed;
      try {
        parsed = JSON.parse(payload);
      } catch {
        continue;
      }

      if (parsed.error) {
        const msg = typeof parsed.error === 'string' ? parsed.error : parsed.error.message || JSON.stringify(parsed.error);
        throw new Error(`Stream error: ${msg}`);
      }

      if (parsed.usage) {
        usage = parsed.usage;
      }

      const choice = parsed.choices?.[0];
      if (!choice) continue;

      if (choice.finish_reason) {
        finishReason = choice.finish_reason;
      }

      const delta = choice.delta || {};

      const reasoningDelta = delta.reasoning_content || delta.reasoning || '';
      if (reasoningDelta) {
        thinking += reasoningDelta;
        if (onThinking) onThinking(reasoningDelta);
      }

      if (typeof delta.content === 'string' && delta.content.length > 0) {
        content += delta.content;
        if (onToken) onToken(delta.content);
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = typeof tc.index === 'number' ? tc.index : toolCallMap.size;
          if (!toolCallMap.has(idx)) {
            toolCallMap.set(idx, {
              id: tc.id || `call_${crypto.randomUUID().slice(0, 8)}`,
              type: 'function',
              function: {
                name: '',
                arguments: ''
              }
            });
          }
          const existing = toolCallMap.get(idx);
          if (tc.id) existing.id = tc.id;
          if (tc.function?.name) {
            existing.function.name += tc.function.name;
          }
          if (typeof tc.function?.arguments === 'string') {
            existing.function.arguments += tc.function.arguments;
          }
        }
      }
    }
  }

  const toolCalls = Array.from(toolCallMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, tc]) => tc)
    .filter((tc) => tc.function.name);

  return {
    content,
    thinking,
    toolCalls,
    finishReason: finishReason || 'stop',
    usage
  };
}

module.exports = {
  listOllamaModels,
  pullOllamaModel,
  listProviderModels,
  streamChatCompletion
};
