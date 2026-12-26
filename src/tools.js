const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { loadMemory, appendMemory, saveMemory } = require('./config');

const MAX_READ_BYTES = 64 * 1024;
const MAX_SHELL_OUTPUT = 48 * 1024;
const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.next',
  'dist',
  'build',
  'out',
  '.venv',
  'venv',
  '__pycache__',
  '.cache',
  '.gradle',
  'target',
  'bin',
  'obj'
]);

const WRITE_TOOLS = new Set(['run_shell', 'write_file', 'edit_file', 'memory_save']);

const TOOL_SCHEMAS = [
  {
    type: 'function',
    function: {
      name: 'run_shell',
      description:
        'Execute a shell command directly on the host machine (PowerShell/CMD on Windows, bash on Linux/macOS). Returns stdout, stderr, and exit code.',
      parameters: {
        type: 'object',
        properties: {
          command: {
            type: 'string',
            description: 'The exact shell command to run.'
          },
          cwd: {
            type: 'string',
            description: 'Optional working directory path. Defaults to the current workspace directory.'
          },
          shell: {
            type: 'string',
            enum: ['auto', 'powershell', 'cmd', 'bash'],
            description: 'Optional shell override. Defaults to user preference.'
          },
          timeout_ms: {
            type: 'number',
            description: 'Optional timeout in milliseconds (default 120000).'
          }
        },
        required: ['command']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a text file with 1-indexed line numbers. Optionally specify start_line and end_line.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Absolute path or path relative to the workspace directory.'
          },
          start_line: {
            type: 'integer',
            description: 'Optional 1-indexed start line.'
          },
          end_line: {
            type: 'integer',
            description: 'Optional 1-indexed end line (inclusive).'
          }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create a new file or overwrite an existing file with the provided content. Creates parent directories automatically.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Absolute path or path relative to the workspace directory.'
          },
          content: {
            type: 'string',
            description: 'The complete file contents to write.'
          }
        },
        required: ['path', 'content']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: 'Edit an existing file by replacing an exact target substring with replacement content.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Absolute path or path relative to the workspace directory.'
          },
          old_text: {
            type: 'string',
            description: 'Exact text to find and replace (including indentation/whitespace).'
          },
          new_text: {
            type: 'string',
            description: 'Replacement text.'
          },
          replace_all: {
            type: 'boolean',
            description: 'If true, replace all occurrences. Otherwise old_text must match uniquely.'
          }
        },
        required: ['path', 'old_text', 'new_text']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'list_directory',
      description: 'List files and subdirectories in a folder, with sizes and types.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Directory path (defaults to workspace directory).'
          },
          recursive: {
            type: 'boolean',
            description: 'If true, list recursively up to max_depth.'
          },
          max_depth: {
            type: 'integer',
            description: 'Maximum recursion depth when recursive is true (default 3, max 6).'
          }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'search_files',
      description: 'Search text or regex across files in a directory, returning matching file paths, line numbers, and lines.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Text or regex pattern to search for.'
          },
          path: {
            type: 'string',
            description: 'Directory to search (defaults to workspace directory).'
          },
          is_regex: {
            type: 'boolean',
            description: 'Treat query as regular expression (default false).'
          },
          case_sensitive: {
            type: 'boolean',
            description: 'Case sensitive match (default false).'
          },
          file_extension: {
            type: 'string',
            description: 'Optional extension filter, e.g. ".js" or ".py".'
          },
          max_results: {
            type: 'integer',
            description: 'Maximum matches to return (default 60).'
          }
        },
        required: ['query']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'web_fetch',
      description: 'Fetch a URL directly from this machine (HTML stripped to readable text, or raw JSON/text).',
      parameters: {
        type: 'object',
        properties: {
          url: {
            type: 'string',
            description: 'The http:// or https:// URL to fetch.'
          },
          raw: {
            type: 'boolean',
            description: 'Return raw response body without HTML stripping (default false).'
          }
        },
        required: ['url']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'memory_read',
      description: 'Read the persistent local memory file.',
      parameters: {
        type: 'object',
        properties: {}
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'memory_save',
      description: 'Append a durable note to persistent local memory, or replace the entire memory document.',
      parameters: {
        type: 'object',
        properties: {
          note: {
            type: 'string',
            description: 'The fact, project detail, or preference to remember.'
          },
          mode: {
            type: 'string',
            enum: ['append', 'replace'],
            description: 'Whether to append a bullet entry (default) or replace the whole memory file.'
          }
        },
        required: ['note']
      }
    }
  }
];

function buildPromptToolsInstructions() {
  const specs = TOOL_SCHEMAS.map((t) => {
    const fn = t.function;
    const props = Object.entries(fn.parameters.properties || {})
      .map(([k, v]) => `${k}: ${v.type}${fn.parameters.required?.includes(k) ? ' (required)' : ''} - ${v.description}`)
      .join('; ');
    return `- ${fn.name}(${props}): ${fn.description}`;
  }).join('\n');

  return `
## Tool Calling Protocol (Fallback Mode)
To invoke a tool, output one or more blocks using this exact XML wrapper with valid JSON inside:
<tool_call>
{"name": "tool_name", "arguments": {"arg": "value"}}
</tool_call>

Available tools:
${specs}

Wait for the tool result before continuing. When you have the final answer for the user, respond directly in normal text without <tool_call> tags.`;
}

function resolveUserPath(inputPath, workspaceDir, allowOutsideWorkspace) {
  const baseDir = path.resolve(workspaceDir || process.cwd());
  const resolved = inputPath
    ? path.isAbsolute(inputPath)
      ? path.resolve(inputPath)
      : path.resolve(baseDir, inputPath)
    : baseDir;

  if (!allowOutsideWorkspace) {
    const rel = path.relative(baseDir, resolved);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(
        `Access denied: "${resolved}" is outside workspace "${baseDir}". Enable "Allow access outside workspace" in Settings to access paths anywhere on your machine.`
      );
    }
  }
  return resolved;
}

function pickShellCommand(command, shellPref) {
  const isWin = process.platform === 'win32';
  const pref = shellPref || 'auto';

  if (pref === 'powershell' || (pref === 'auto' && isWin)) {
    return {
      bin: isWin ? 'powershell.exe' : 'pwsh',
      args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command]
    };
  }
  if (pref === 'cmd') {
    return {
      bin: 'cmd.exe',
      args: ['/d', '/s', '/c', command]
    };
  }
  return {
    bin: isWin ? 'bash' : '/bin/bash',
    args: ['-lc', command]
  };
}

function killProcessTree(child) {
  if (!child || child.killed || !child.pid) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(child.pid), '/f', '/t'], { stdio: 'ignore' });
    } else {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // Ignore already exited
    }
  }
}

async function execRunShell(args, ctx) {
  const command = String(args.command || '').trim();
  if (!command) throw new Error('command is required');

  const cwd = resolveUserPath(args.cwd || '', ctx.workspaceDir, ctx.allowOutsideWorkspace);
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    throw new Error(`Working directory does not exist: ${cwd}`);
  }

  const timeoutMs = Math.min(600000, Math.max(2000, Number(args.timeout_ms || ctx.shellTimeoutMs || 120000)));
  const shellSpec = pickShellCommand(command, args.shell && args.shell !== 'auto' ? args.shell : ctx.shellPreference);

  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let truncated = false;
    let timedOut = false;
    let aborted = false;

    const child = spawn(shellSpec.bin, shellSpec.args, {
      cwd,
      env: process.env,
      windowsHide: true,
      detached: process.platform !== 'win32'
    });

    const onAbort = () => {
      aborted = true;
      killProcessTree(child);
    };

    if (ctx.signal) {
      if (ctx.signal.aborted) {
        onAbort();
      } else {
        ctx.signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
    }, timeoutMs);

    const appendChunk = (streamName, chunk) => {
      const text = chunk.toString('utf8');
      if (ctx.onOutput) ctx.onOutput(streamName, text);
      if (streamName === 'stdout') {
        if (stdout.length < MAX_SHELL_OUTPUT) {
          stdout += text.slice(0, MAX_SHELL_OUTPUT - stdout.length);
        } else {
          truncated = true;
        }
      } else {
        if (stderr.length < MAX_SHELL_OUTPUT) {
          stderr += text.slice(0, MAX_SHELL_OUTPUT - stderr.length);
        } else {
          truncated = true;
        }
      }
    };

    child.stdout?.on('data', (chunk) => appendChunk('stdout', chunk));
    child.stderr?.on('data', (chunk) => appendChunk('stderr', chunk));

    child.on('error', (err) => {
      clearTimeout(timer);
      if (ctx.signal) ctx.signal.removeEventListener('abort', onAbort);
      resolve({
        ok: false,
        summary: `Failed to start shell (${shellSpec.bin}): ${err.message}`,
        output: `Error: ${err.message}`
      });
    });

    child.on('close', (code, sig) => {
      clearTimeout(timer);
      if (ctx.signal) ctx.signal.removeEventListener('abort', onAbort);

      const parts = [];
      parts.push(`cwd: ${cwd}`);
      parts.push(`exit_code: ${code ?? 'null'}${sig ? ` (signal: ${sig})` : ''}`);
      if (timedOut) parts.push(`status: TIMED OUT after ${timeoutMs}ms`);
      if (aborted) parts.push('status: ABORTED by user');
      if (stdout.trim()) parts.push(`--- stdout ---\n${stdout.trimEnd()}`);
      if (stderr.trim()) parts.push(`--- stderr ---\n${stderr.trimEnd()}`);
      if (!stdout.trim() && !stderr.trim()) parts.push('(no output)');
      if (truncated) parts.push('[output truncated]');

      resolve({
        ok: !timedOut && !aborted && code === 0,
        exitCode: code,
        cwd,
        summary: `Exit ${code ?? 'err'} in ${cwd}`,
        output: parts.join('\n')
      });
    });
  });
}

function execReadFile(args, ctx) {
  const filePath = resolveUserPath(args.path, ctx.workspaceDir, ctx.allowOutsideWorkspace);
  if (!fs.existsSync(filePath)) throw new Error(`File not found: ${filePath}`);
  const stat = fs.statSync(filePath);
  if (stat.isDirectory()) throw new Error(`Path is a directory, not a file: ${filePath}`);

  const raw = fs.readFileSync(filePath, 'utf8');
  const lines = raw.split(/\r?\n/);
  const totalLines = lines.length;
  const start = Math.max(1, Number(args.start_line || 1));
  const end = Math.min(totalLines, Number(args.end_line || Math.min(totalLines, start + 399)));

  const numbered = [];
  let byteCount = 0;
  let cutOff = false;
  for (let i = start; i <= end; i++) {
    const entry = `${i}: ${lines[i - 1]}`;
    byteCount += Buffer.byteLength(entry, 'utf8') + 1;
    if (byteCount > MAX_READ_BYTES) {
      cutOff = true;
      break;
    }
    numbered.push(entry);
  }

  let header = `File: ${filePath} (lines ${start}-${start + numbered.length - 1} of ${totalLines})`;
  if (cutOff) header += ' [truncated to 64KB]';

  return {
    ok: true,
    summary: `Read ${numbered.length} lines from ${path.basename(filePath)}`,
    output: `${header}\n${numbered.join('\n')}`
  };
}

function execWriteFile(args, ctx) {
  const filePath = resolveUserPath(args.path, ctx.workspaceDir, ctx.allowOutsideWorkspace);
  const content = String(args.content ?? '');
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const existed = fs.existsSync(filePath);
  fs.writeFileSync(filePath, content, 'utf8');
  const lineCount = content.split(/\r?\n/).length;
  const bytes = Buffer.byteLength(content, 'utf8');
  return {
    ok: true,
    summary: `${existed ? 'Updated' : 'Created'} ${path.basename(filePath)} (${lineCount} lines, ${bytes} B)`,
    output: `${existed ? 'Overwrote' : 'Created'} ${filePath} (${lineCount} lines, ${bytes} bytes).`
  };
}

function execEditFile(args, ctx) {
  const filePath = resolveUserPath(args.path, ctx.workspaceDir, ctx.allowOutsideWorkspace);
  if (!fs.existsSync(filePath)) throw new Error(`File not found: ${filePath}`);

  const oldText = String(args.old_text ?? '');
  const newText = String(args.new_text ?? '');
  if (!oldText) throw new Error('old_text must be a non-empty string');

  const original = fs.readFileSync(filePath, 'utf8');
  const occurrences = original.split(oldText).length - 1;
  if (occurrences === 0) {
    throw new Error(`old_text was not found in ${filePath}. Read the file first to match exact whitespace.`);
  }
  if (occurrences > 1 && !args.replace_all) {
    throw new Error(`old_text matched ${occurrences} times in ${filePath}. Provide more context or set replace_all: true.`);
  }

  const updated = args.replace_all ? original.split(oldText).join(newText) : original.replace(oldText, newText);
  fs.writeFileSync(filePath, updated, 'utf8');

  const diffPreview = [
    `--- ${filePath}`,
    ...oldText.split(/\r?\n/).slice(0, 20).map((l) => `- ${l}`),
    ...newText.split(/\r?\n/).slice(0, 20).map((l) => `+ ${l}`)
  ].join('\n');

  return {
    ok: true,
    summary: `Edited ${path.basename(filePath)} (${args.replace_all ? occurrences : 1} replacement${occurrences > 1 && args.replace_all ? 's' : ''})`,
    output: `Successfully edited ${filePath}.\n\n${diffPreview}`
  };
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function execListDirectory(args, ctx) {
  const dirPath = resolveUserPath(args.path || '', ctx.workspaceDir, ctx.allowOutsideWorkspace);
  if (!fs.existsSync(dirPath)) throw new Error(`Directory not found: ${dirPath}`);
  const stat = fs.statSync(dirPath);
  if (!stat.isDirectory()) throw new Error(`Path is not a directory: ${dirPath}`);

  const recursive = Boolean(args.recursive);
  const maxDepth = Math.min(6, Math.max(1, Number(args.max_depth || 3)));
  const lines = [];
  const maxEntries = 250;

  function walk(current, depth, prefix) {
    if (lines.length >= maxEntries) return;
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch (err) {
      lines.push(`${prefix}[error reading: ${err.message}]`);
      return;
    }
    entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    for (const entry of entries) {
      if (lines.length >= maxEntries) return;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        lines.push(`${prefix}${entry.name}/`);
        if (recursive && depth < maxDepth && !IGNORED_DIRS.has(entry.name)) {
          walk(full, depth + 1, `${prefix}  `);
        }
      } else {
        let sizeStr = '';
        try {
          sizeStr = ` (${formatBytes(fs.statSync(full).size)})`;
        } catch {
          // ignore
        }
        lines.push(`${prefix}${entry.name}${sizeStr}`);
      }
    }
  }

  walk(dirPath, 1, '');
  if (lines.length >= maxEntries) {
    lines.push('... [truncated at 250 entries]');
  }

  return {
    ok: true,
    summary: `Listed ${lines.length} entries in ${path.basename(dirPath) || dirPath}`,
    output: `Directory: ${dirPath}\n${lines.join('\n') || '(empty)'}`
  };
}

function execSearchFiles(args, ctx) {
  const query = String(args.query || '');
  if (!query) throw new Error('query is required');

  const rootDir = resolveUserPath(args.path || '', ctx.workspaceDir, ctx.allowOutsideWorkspace);
  if (!fs.existsSync(rootDir)) throw new Error(`Path not found: ${rootDir}`);

  const maxResults = Math.min(200, Math.max(1, Number(args.max_results || 60)));
  const extFilter = args.file_extension ? String(args.file_extension).toLowerCase() : '';
  const regex = args.is_regex
    ? new RegExp(query, args.case_sensitive ? '' : 'i')
    : null;
  const needle = args.case_sensitive ? query : query.toLowerCase();

  const matches = [];
  let scannedFiles = 0;

  function scanFile(filePath) {
    if (matches.length >= maxResults) return;
    if (extFilter && !filePath.toLowerCase().endsWith(extFilter)) return;
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch {
      return;
    }
    if (stat.size > 1024 * 1024) return; // Skip files > 1MB
    let buf;
    try {
      buf = fs.readFileSync(filePath);
    } catch {
      return;
    }
    // Skip likely binary files
    if (buf.subarray(0, 512).includes(0)) return;
    scannedFiles++;

    const lines = buf.toString('utf8').split(/\r?\n/);
    const rel = path.relative(rootDir, filePath) || path.basename(filePath);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const hit = regex
        ? regex.test(line)
        : (args.case_sensitive ? line : line.toLowerCase()).includes(needle);
      if (hit) {
        matches.push(`${rel}:${i + 1}: ${line.trim().slice(0, 220)}`);
        if (matches.length >= maxResults) return;
      }
    }
  }

  function walk(dir, depth) {
    if (matches.length >= maxResults || depth > 10) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (matches.length >= maxResults) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) walk(full, depth + 1);
      } else if (entry.isFile()) {
        scanFile(full);
      }
    }
  }

  const stat = fs.statSync(rootDir);
  if (stat.isFile()) {
    scanFile(rootDir);
  } else {
    walk(rootDir, 0);
  }

  return {
    ok: true,
    summary: `Found ${matches.length} match${matches.length === 1 ? '' : 'es'} across ${scannedFiles} files`,
    output: matches.length
      ? `Search "${query}" in ${rootDir} (${matches.length} matches):\n${matches.join('\n')}`
      : `No matches found for "${query}" in ${rootDir} (scanned ${scannedFiles} files).`
  };
}

function stripHtml(html) {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<\/(p|div|h[1-6]|li|tr|br|section|article)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function execWebFetch(args, ctx) {
  const urlStr = String(args.url || '').trim();
  if (!/^https?:\/\//i.test(urlStr)) {
    throw new Error('url must start with http:// or https://');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  const onParentAbort = () => controller.abort();
  if (ctx.signal) ctx.signal.addEventListener('abort', onParentAbort, { once: true });

  try {
    const res = await fetch(urlStr, {
      headers: {
        'User-Agent': 'SovereignAgent/1.0'
      },
      signal: controller.signal
    });
    const contentType = res.headers.get('content-type') || '';
    const text = await res.text();
    const cleaned = !args.raw && contentType.includes('text/html') ? stripHtml(text) : text;
    const clipped = cleaned.slice(0, 32000);
    return {
      ok: res.ok,
      summary: `HTTP ${res.status} (${contentType.split(';')[0] || 'text'})`,
      output: `URL: ${urlStr}\nStatus: ${res.status}\nContent-Type: ${contentType}\n\n${clipped}${
        cleaned.length > 32000 ? '\n\n[truncated to 32KB]' : ''
      }`
    };
  } finally {
    clearTimeout(timer);
    if (ctx.signal) ctx.signal.removeEventListener('abort', onParentAbort);
  }
}

function execMemoryRead() {
  const content = loadMemory();
  return {
    ok: true,
    summary: `Read memory (${content.length} chars)`,
    output: content
  };
}

function execMemorySave(args) {
  const note = String(args.note || '').trim();
  if (!note) throw new Error('note is required');
  if (args.mode === 'replace') {
    saveMemory(note);
    return {
      ok: true,
      summary: 'Replaced persistent memory',
      output: 'Persistent memory replaced successfully.'
    };
  }
  appendMemory(note);
  return {
    ok: true,
    summary: 'Saved note to persistent memory',
    output: `Appended to memory.md: ${note}`
  };
}

function isWriteTool(toolName) {
  return WRITE_TOOLS.has(toolName);
}

async function executeTool(name, args, ctx) {
  switch (name) {
    case 'run_shell':
      return execRunShell(args || {}, ctx);
    case 'read_file':
      return execReadFile(args || {}, ctx);
    case 'write_file':
      return execWriteFile(args || {}, ctx);
    case 'edit_file':
      return execEditFile(args || {}, ctx);
    case 'list_directory':
      return execListDirectory(args || {}, ctx);
    case 'search_files':
      return execSearchFiles(args || {}, ctx);
    case 'web_fetch':
      return execWebFetch(args || {}, ctx);
    case 'memory_read':
      return execMemoryRead();
    case 'memory_save':
      return execMemorySave(args || {});
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

module.exports = {
  TOOL_SCHEMAS,
  buildPromptToolsInstructions,
  isWriteTool,
  executeTool
};
