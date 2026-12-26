const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const APP_ROOT = path.resolve(__dirname, '..');
const DATA_DIR = process.env.SOVEREIGN_DATA_DIR
  ? path.resolve(process.env.SOVEREIGN_DATA_DIR)
  : path.join(APP_ROOT, 'data');

const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
const SYSTEM_PROMPT_PATH = path.join(DATA_DIR, 'system-prompt.md');
const MEMORY_PATH = path.join(DATA_DIR, 'memory.md');
const SESSIONS_DIR = path.join(DATA_DIR, 'sessions');

const DEFAULT_SYSTEM_PROMPT = `You are SovereignAgent, a private, self-hosted autonomous AI agent running directly on the user's own machine.

## Core Principles
1. **User Sovereignty**: You operate strictly under the user's instructions, rules, and local configuration. You have no third-party platform agendas.
2. **Action-Oriented & Autonomous**: When the user asks you to build, fix, inspect, automate, or debug something, use your local tools (\`run_shell\`, \`read_file\`, \`write_file\`, \`edit_file\`, \`list_directory\`, \`search_files\`, \`web_fetch\`, \`memory_save\`) directly instead of only giving instructions.
3. **Verify Your Work**: After editing code or running commands, check outputs, run tests or linters where relevant, and confirm things actually work.
4. **Be Direct & Concise**: Communicate clearly without filler. Show exact paths, commands run, and key results.
5. **Use Persistent Memory**: Save important long-term facts about the user's projects, preferences, or environment using \`memory_save\` when helpful.
`;

const DEFAULT_MEMORY = `# Persistent Agent Memory

Store durable user preferences, project paths, workflows, and key facts here.
The agent can read and update this file automatically using \`memory_save\`.
`;

function createDefaultProviders() {
  return [
    {
      id: 'ollama',
      name: 'Ollama (Local)',
      baseUrl: 'http://127.0.0.1:11434/v1',
      nativeUrl: 'http://127.0.0.1:11434',
      apiKey: 'ollama',
      defaultModel: 'qwen2.5-coder:7b',
      isLocal: true,
      notes: 'Runs open-weight models 100% locally on your own hardware.'
    },
    {
      id: 'lmstudio',
      name: 'LM Studio (Local)',
      baseUrl: 'http://127.0.0.1:1234/v1',
      nativeUrl: '',
      apiKey: 'lm-studio',
      defaultModel: 'local-model',
      isLocal: true,
      notes: 'Connects to LM Studio local OpenAI-compatible server.'
    },
    {
      id: 'openrouter',
      name: 'OpenRouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      nativeUrl: '',
      apiKey: '',
      defaultModel: 'deepseek/deepseek-chat-v3-0324',
      isLocal: false,
      notes: 'Access hundreds of open and frontier models with one API key.'
    },
    {
      id: 'deepseek',
      name: 'DeepSeek API',
      baseUrl: 'https://api.deepseek.com/v1',
      nativeUrl: '',
      apiKey: '',
      defaultModel: 'deepseek-chat',
      isLocal: false,
      notes: 'Direct DeepSeek Chat & Reasoner API.'
    },
    {
      id: 'groq',
      name: 'Groq',
      baseUrl: 'https://api.groq.com/openai/v1',
      nativeUrl: '',
      apiKey: '',
      defaultModel: 'llama-3.3-70b-versatile',
      isLocal: false,
      notes: 'Ultra-fast inference for Llama, Qwen, and Mixtral.'
    },
    {
      id: 'openai',
      name: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
      nativeUrl: '',
      apiKey: '',
      defaultModel: 'gpt-4.1',
      isLocal: false,
      notes: 'Direct OpenAI API.'
    },
    {
      id: 'custom',
      name: 'Custom OpenAI-Compatible',
      baseUrl: 'http://127.0.0.1:8080/v1',
      nativeUrl: '',
      apiKey: '',
      defaultModel: 'default',
      isLocal: true,
      notes: 'llama.cpp server, vLLM, KoboldCpp, Together, Fireworks, or any OpenAI-compatible endpoint.'
    }
  ];
}

function createDefaultConfig() {
  return {
    activeProvider: 'ollama',
    activeModel: 'qwen2.5-coder:7b',
    temperature: 0.2,
    maxSteps: 25,
    toolCallingMode: 'auto', // 'auto' | 'native' | 'prompt'
    executionMode: 'auto',   // 'auto' | 'confirm_write' | 'confirm_all'
    workspaceDir: os.homedir(),
    allowOutsideWorkspace: true,
    shellPreference: 'auto', // 'auto' | 'powershell' | 'cmd' | 'bash'
    shellTimeoutMs: 120000,
    bindHost: '127.0.0.1',
    port: 4321,
    accessPin: '',
    providers: createDefaultProviders()
  };
}

function ensureDataDirs() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });

  if (!fs.existsSync(CONFIG_PATH)) {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(createDefaultConfig(), null, 2), 'utf8');
  }
  if (!fs.existsSync(SYSTEM_PROMPT_PATH)) {
    fs.writeFileSync(SYSTEM_PROMPT_PATH, DEFAULT_SYSTEM_PROMPT, 'utf8');
  }
  if (!fs.existsSync(MEMORY_PATH)) {
    fs.writeFileSync(MEMORY_PATH, DEFAULT_MEMORY, 'utf8');
  }
}

function loadConfig() {
  ensureDataDirs();
  try {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    const defaults = createDefaultConfig();

    // Merge providers so new defaults are preserved while keeping user keys/edits
    const existingById = new Map((parsed.providers || []).map((p) => [p.id, p]));
    const mergedProviders = defaults.providers.map((dp) => ({
      ...dp,
      ...(existingById.get(dp.id) || {})
    }));
    for (const p of parsed.providers || []) {
      if (!mergedProviders.some((mp) => mp.id === p.id)) {
        mergedProviders.push(p);
      }
    }

    return {
      ...defaults,
      ...parsed,
      providers: mergedProviders
    };
  } catch {
    const defaults = createDefaultConfig();
    saveConfig(defaults);
    return defaults;
  }
}

function saveConfig(nextConfig) {
  ensureDataDirs();
  const current = fs.existsSync(CONFIG_PATH)
    ? (() => {
        try {
          return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
        } catch {
          return createDefaultConfig();
        }
      })()
    : createDefaultConfig();

  const merged = {
    ...current,
    ...nextConfig
  };

  // Validate numeric bounds
  merged.temperature = Math.min(2, Math.max(0, Number(merged.temperature ?? 0.2)));
  merged.maxSteps = Math.min(100, Math.max(1, Math.round(Number(merged.maxSteps ?? 25))));
  merged.shellTimeoutMs = Math.min(600000, Math.max(5000, Math.round(Number(merged.shellTimeoutMs ?? 120000))));
  merged.port = Math.min(65535, Math.max(1024, Math.round(Number(merged.port ?? 4321))));

  if (!['auto', 'native', 'prompt'].includes(merged.toolCallingMode)) {
    merged.toolCallingMode = 'auto';
  }
  if (!['auto', 'confirm_write', 'confirm_all'].includes(merged.executionMode)) {
    merged.executionMode = 'auto';
  }
  if (!['auto', 'powershell', 'cmd', 'bash'].includes(merged.shellPreference)) {
    merged.shellPreference = 'auto';
  }

  fs.writeFileSync(CONFIG_PATH, JSON.stringify(merged, null, 2), 'utf8');
  return merged;
}

function getProvider(config, providerId) {
  const id = providerId || config.activeProvider;
  return config.providers.find((p) => p.id === id) || config.providers[0];
}

function loadSystemPrompt() {
  ensureDataDirs();
  return fs.readFileSync(SYSTEM_PROMPT_PATH, 'utf8');
}

function saveSystemPrompt(text) {
  ensureDataDirs();
  fs.writeFileSync(SYSTEM_PROMPT_PATH, String(text ?? ''), 'utf8');
  return text;
}

function loadMemory() {
  ensureDataDirs();
  return fs.readFileSync(MEMORY_PATH, 'utf8');
}

function saveMemory(text) {
  ensureDataDirs();
  fs.writeFileSync(MEMORY_PATH, String(text ?? ''), 'utf8');
  return text;
}

function appendMemory(entry) {
  ensureDataDirs();
  const current = loadMemory().trimEnd();
  const stamp = new Date().toISOString().slice(0, 10);
  const next = `${current}\n\n- [${stamp}] ${String(entry).trim()}\n`;
  fs.writeFileSync(MEMORY_PATH, next, 'utf8');
  return next;
}

module.exports = {
  APP_ROOT,
  DATA_DIR,
  SESSIONS_DIR,
  DEFAULT_SYSTEM_PROMPT,
  ensureDataDirs,
  loadConfig,
  saveConfig,
  getProvider,
  loadSystemPrompt,
  saveSystemPrompt,
  loadMemory,
  saveMemory,
  appendMemory
};
