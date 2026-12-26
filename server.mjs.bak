#!/usr/bin/env node
/**
 * llm-mesh-mcp: Zero-dependency MCP stdio server bridging
 * Google Antigravity (`agy`), Claude Code (`claude`), and OpenAI Codex (`codex`),
 * plus zero-quota local session reading and cross-agent handoff notes.
 *
 * Usage:
 *   node server.mjs --client antigravity
 *   node server.mjs --client claude --exclude claude,codex
 *   node server.mjs --client codex
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getClaudeCachedUsage,
  getCodexCachedUsage,
  listRecentSessions,
  loadHandoff,
  readSession,
  saveHandoff,
} from './sessions.mjs';

const MAX_CAPTURE_BYTES = 512 * 1024; // 512 KB cap per stream

// ---------------------------------------------------------------------------
// CLI argument parsing
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    client: 'unknown',
    exclude: new Set(),
    maxDepth: 1,
    defaultTimeoutSec: 140,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--client' && argv[i + 1]) {
      opts.client = argv[++i].toLowerCase().trim();
      if (['antigravity', 'claude', 'codex'].includes(opts.client)) {
        opts.exclude.add(opts.client);
      }
    } else if (arg === '--exclude' && argv[i + 1]) {
      for (const item of argv[++i].split(',')) {
        const clean = item.toLowerCase().trim();
        if (clean) opts.exclude.add(clean);
      }
    } else if (arg === '--max-depth' && argv[i + 1]) {
      const n = Number.parseInt(argv[++i], 10);
      if (!Number.isNaN(n) && n >= 0) opts.maxDepth = n;
    } else if (arg === '--timeout' && argv[i + 1]) {
      const n = Number.parseInt(argv[++i], 10);
      if (!Number.isNaN(n) && n > 0) opts.defaultTimeoutSec = n;
    }
  }

  return opts;
}

const CONFIG = parseArgs(process.argv.slice(2));
const CURRENT_DEPTH = Number.parseInt(process.env.LLM_MESH_DEPTH || '0', 10) || 0;
const CALLER_CHAIN = process.env.LLM_MESH_CHAIN || CONFIG.client;

function log(msg) {
  process.stderr.write(`[llm-mesh-mcp:${CONFIG.client}] ${msg}\n`);
}

// ---------------------------------------------------------------------------
// Binary resolution (Windows-friendly, explicit env overrides first)
// ---------------------------------------------------------------------------

const HOME = os.homedir();

function firstExisting(candidates) {
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

function resolveAgy() {
  const winGetDir = path.join(
    HOME,
    'AppData',
    'Local',
    'Microsoft',
    'WinGet',
    'Packages',
    'Google.AntigravityCLI_Microsoft.Winget.Source_8wekyb3d8bbwe',
    'agy.exe'
  );
  const found = firstExisting([
    process.env.AGY_BIN,
    winGetDir,
    path.join(HOME, '.local', 'bin', 'agy.exe'),
  ]);
  return { command: found || 'agy', prefixArgs: [] };
}

function resolveClaude() {
  const found = firstExisting([
    process.env.CLAUDE_BIN,
    path.join(HOME, '.local', 'bin', 'claude.exe'),
    path.join(HOME, '.claude', 'local', 'claude.exe'),
  ]);
  return { command: found || 'claude', prefixArgs: [] };
}

function resolveCodexFromPath() {
  const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
  const res = spawnSync(cmd, ['codex'], { encoding: 'utf8', windowsHide: true });
  if (res.status !== 0 || !res.stdout) return null;

  const lines = res.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  for (const hit of lines) {
    // Check adjacent npm codex.js next to a .cmd/.ps1 shim (works for nvm/fnm/Volta prefixes)
    const dir = path.dirname(hit);
    const adjJs = path.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    if (fs.existsSync(adjJs)) {
      return { command: process.execPath, prefixArgs: [adjJs] };
    }
    if (process.platform !== 'win32' || /\.exe$/i.test(hit)) {
      return { command: hit, prefixArgs: [] };
    }
  }
  return null;
}

function resolveCodex() {
  // Explicit env overrides take top precedence
  if (process.env.CODEX_JS && fs.existsSync(process.env.CODEX_JS)) {
    return { command: process.execPath, prefixArgs: [process.env.CODEX_JS] };
  }
  if (process.env.CODEX_BIN && fs.existsSync(process.env.CODEX_BIN)) {
    return { command: process.env.CODEX_BIN, prefixArgs: [] };
  }

  // Prefer running the npm codex.js entrypoint directly via node.exe to avoid
  // cmd.exe / PowerShell quoting quirks on Windows.
  const npmCodexJs = firstExisting([
    path.join(HOME, 'AppData', 'Roaming', 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js'),
  ]);
  if (npmCodexJs) {
    return { command: process.execPath, prefixArgs: [npmCodexJs] };
  }

  const fromPath = resolveCodexFromPath();
  if (fromPath) return fromPath;

  return { command: 'codex', prefixArgs: [] };
}

// ---------------------------------------------------------------------------
// Child process runner with Windows tree-kill, EPIPE guard, and byte caps
// ---------------------------------------------------------------------------

const activeRequests = new Map(); // requestId -> Set<ChildProcess>

function killProcessTree(child) {
  if (!child || child.exitCode !== null) return;
  const fallbackKill = () => {
    try {
      if (child.exitCode === null) child.kill('SIGKILL');
    } catch {
      // ignore
    }
  };
  if (process.platform === 'win32' && child.pid) {
    try {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.on('error', fallbackKill);
      killer.on('close', (code) => {
        if (code !== 0) fallbackKill();
      });
      return;
    } catch {
      // fall through
    }
  }
  try {
    child.kill('SIGTERM');
  } catch {
    // ignore
  }
  setTimeout(fallbackKill, 3000);
}

function buildChildEnv(targetAgent) {
  const env = { ...process.env };
  env.LLM_MESH_DEPTH = String(CURRENT_DEPTH + 1);
  env.LLM_MESH_CHAIN = `${CALLER_CHAIN}->${targetAgent}`;

  // Avoid nested-session errors if Claude Code env markers are present
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;

  const extraDirs = [
    path.dirname(process.execPath),
    path.join(HOME, '.local', 'bin'),
    ...(process.platform === 'win32'
      ? [path.join(HOME, 'AppData', 'Roaming', 'npm')]
      : ['/opt/homebrew/bin', '/usr/local/bin']),
  ];
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH';
  const existingPath = env[pathKey] || '';
  const parts = existingPath.split(path.delimiter).filter(Boolean);
  for (const dir of extraDirs) {
    if (fs.existsSync(dir) && !parts.some((p) => p.toLowerCase() === dir.toLowerCase())) {
      parts.push(dir);
    }
  }
  env[pathKey] = parts.join(path.delimiter);
  return env;
}

function resolveWorkingDir(cwdArg) {
  if (cwdArg && typeof cwdArg === 'string') {
    const resolved = path.resolve(cwdArg);
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      return resolved;
    }
    throw new Error(`Working directory does not exist: ${resolved}`);
  }
  try {
    const current = process.cwd();
    if (fs.existsSync(current)) return current;
  } catch {
    // fallback below
  }
  return HOME;
}

function runSubprocess({ command, args, cwd, stdinText, env, timeoutMs, requestId }) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let settled = false;

    const child = spawn(command, args, {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    if (requestId !== undefined) {
      if (!activeRequests.has(requestId)) activeRequests.set(requestId, new Set());
      activeRequests.get(requestId).add(child);
    }

    let hardSettleTimer = null;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (hardSettleTimer) clearTimeout(hardSettleTimer);
      if (requestId !== undefined && activeRequests.has(requestId)) {
        const set = activeRequests.get(requestId);
        set.delete(child);
        if (set.size === 0) activeRequests.delete(requestId);
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
      // Hard settlement guard in case a descendant keeps stdio pipes open
      hardSettleTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ code: -1, stdout, stderr, timedOut: true });
      }, 5000);
    }, timeoutMs);

    // Guard against EPIPE if the child exits before reading stdin
    child.stdin.on('error', () => {});

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      const len = Buffer.byteLength(chunk, 'utf8');
      if (stdoutBytes + len <= MAX_CAPTURE_BYTES) {
        stdout += chunk;
        stdoutBytes += len;
      } else if (!stdoutTruncated) {
        stdoutTruncated = true;
        stdout += '\n...[stdout truncated at 512KB]...';
      }
    });
    child.stderr.on('data', (chunk) => {
      const len = Buffer.byteLength(chunk, 'utf8');
      if (stderrBytes + len <= MAX_CAPTURE_BYTES) {
        stderr += chunk;
        stderrBytes += len;
      } else if (!stderrTruncated) {
        stderrTruncated = true;
        stderr += '\n...[stderr truncated at 512KB]...';
      }
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ code: -1, stdout, stderr: `${stderr}\n${err.message}`.trim(), timedOut });
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ code: code ?? -1, stdout, stderr, timedOut });
    });

    if (stdinText !== undefined && stdinText !== null && stdinText.length > 0) {
      child.stdin.write(stdinText, 'utf8');
    }
    child.stdin.end();
  });
}

// ---------------------------------------------------------------------------
// Individual agent runners
// ---------------------------------------------------------------------------

function clampTimeoutMs(timeoutSeconds) {
  const maxSec = CONFIG.client === 'antigravity' ? 165 : 900;
  const sec =
    typeof timeoutSeconds === 'number' && Number.isFinite(timeoutSeconds)
      ? Math.max(15, Math.min(maxSec, Math.round(timeoutSeconds)))
      : Math.min(CONFIG.defaultTimeoutSec, maxSec);
  return sec * 1000;
}

function parseStrictAllowEdits(val) {
  if (val === undefined) return false;
  if (typeof val !== 'boolean') {
    throw new Error('Invalid parameter allow_edits: must be a boolean (true or false).');
  }
  return val;
}

function wrapPromptWithContext(prompt, callerName, allowEdits) {
  const modeNote = allowEdits
    ? 'You have permission to edit files in the working directory for this handoff.'
    : 'You are in READ-ONLY consultation mode. Do not attempt to modify files; provide a direct, thorough analysis or review.';
  return [
    `[Cross-agent consultation from ${callerName}]`,
    modeNote,
    'Do not call back into other LLM bridge tools; answer directly.',
    '',
    prompt,
  ].join('\n');
}

async function runAntigravity({ prompt, cwd, allow_edits, model, effort, timeout_seconds }, requestId) {
  const allowEdits = parseStrictAllowEdits(allow_edits);
  const workdir = resolveWorkingDir(cwd);
  const timeoutMs = clampTimeoutMs(timeout_seconds);
  const { command, prefixArgs } = resolveAgy();
  const fullPrompt = wrapPromptWithContext(prompt, CONFIG.client, allowEdits);

  const args = [
    ...prefixArgs,
    '--print',
    '--output-format',
    'text',
    '--mode',
    allowEdits ? 'accept-edits' : 'plan',
    '--disable-slash-commands',
    '--print-timeout',
    `${Math.round(timeoutMs / 1000)}s`,
  ];

  if (model && typeof model === 'string') {
    args.push('--model', model);
  }
  const effectiveEffort = typeof effort === 'string' && effort.trim() ? effort.trim() : 'medium';
  args.push('--effort', effectiveEffort);

  let stdinText = '';
  if (fullPrompt.length <= 12000) {
    args.push(fullPrompt);
  } else {
    args.push('Follow the full instructions provided on stdin.');
    stdinText = fullPrompt;
  }

  const result = await runSubprocess({
    command,
    args,
    cwd: workdir,
    stdinText,
    env: buildChildEnv('antigravity'),
    timeoutMs,
    requestId,
  });

  return formatAgentResult('Antigravity (agy)', result);
}

async function runClaude({ prompt, cwd, allow_edits, model, effort, timeout_seconds }, requestId) {
  const allowEdits = parseStrictAllowEdits(allow_edits);
  const workdir = resolveWorkingDir(cwd);
  const timeoutMs = clampTimeoutMs(timeout_seconds);
  const { command, prefixArgs } = resolveClaude();
  const fullPrompt = wrapPromptWithContext(prompt, CONFIG.client, allowEdits);

  const args = [
    ...prefixArgs,
    '-p',
    '--output-format',
    'text',
    '--no-session-persistence',
    '--permission-mode',
    allowEdits ? 'acceptEdits' : 'plan',
  ];

  if (model && typeof model === 'string') {
    args.push('--model', model);
  }
  const effectiveEffort = typeof effort === 'string' && effort.trim() ? effort.trim() : 'medium';
  args.push('--effort', effectiveEffort);

  const result = await runSubprocess({
    command,
    args,
    cwd: workdir,
    stdinText: fullPrompt,
    env: buildChildEnv('claude'),
    timeoutMs,
    requestId,
  });

  return formatAgentResult('Claude Code (claude)', result);
}

async function runCodex({ prompt, cwd, allow_edits, model, effort, timeout_seconds }, requestId) {
  const allowEdits = parseStrictAllowEdits(allow_edits);
  const workdir = resolveWorkingDir(cwd);
  const timeoutMs = clampTimeoutMs(timeout_seconds);
  const { command, prefixArgs } = resolveCodex();
  const fullPrompt = wrapPromptWithContext(prompt, CONFIG.client, allowEdits);

  const tmpOut = path.join(
    os.tmpdir(),
    `llm-mesh-codex-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`
  );

  const args = [
    ...prefixArgs,
    'exec',
    '-s',
    allowEdits ? 'workspace-write' : 'read-only',
    '--approvals-reviewer',
    'auto-review',
    '-C',
    workdir,
    '--skip-git-repo-check',
    '--ephemeral',
    '--color',
    'never',
    '-o',
    tmpOut,
  ];

  if (model && typeof model === 'string') {
    args.push('-m', model);
  }
  const effectiveEffort = typeof effort === 'string' && effort.trim() ? effort.trim() : 'medium';
  args.push('--effort', effectiveEffort);

  args.push('-');

  try {
    const result = await runSubprocess({
      command,
      args,
      cwd: workdir,
      stdinText: fullPrompt,
      env: buildChildEnv('codex'),
      timeoutMs,
      requestId,
    });

    if (fs.existsSync(tmpOut)) {
      const cleanLastMessage = fs.readFileSync(tmpOut, 'utf8').trim();
      if (cleanLastMessage) {
        result.stdout = cleanLastMessage;
      }
    }

    return formatAgentResult('OpenAI Codex (codex)', result);
  } finally {
    try {
      if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
    } catch {
      // ignore temp cleanup failure
    }
  }
}

function formatAgentResult(label, result) {
  const out = (result.stdout || '').trim();
  const err = (result.stderr || '').trim();

  if (result.timedOut) {
    return {
      isError: true,
      text: `${label} timed out before finishing.\n${out ? `\nPartial output:\n${out}` : ''}${err ? `\nStderr:\n${err.slice(-1500)}` : ''}`.trim(),
    };
  }

  if (result.code !== 0) {
    const details = [out, err].filter(Boolean).join('\n\n');
    return {
      isError: true,
      text: `${label} exited with code ${result.code}.\n${details || 'No output returned.'}`,
    };
  }

  return {
    isError: false,
    text: out || `(${label} completed with empty output.)`,
  };
}

// ---------------------------------------------------------------------------
// Tool definitions (LLM delegation + zero-quota local session/handoff tools)
// ---------------------------------------------------------------------------

const AGENT_DEFS = {
  antigravity: {
    name: 'ask_antigravity',
    label: 'Google Antigravity (Gemini)',
    description:
      'Consult Google Antigravity (Gemini) via your local `agy` CLI for a second opinion, code review, architecture feedback, debugging, or a task handoff. Defaults to read-only mode.',
    runner: runAntigravity,
  },
  claude: {
    name: 'ask_claude',
    label: 'Claude Code',
    description:
      'Consult Anthropic Claude Code via your local `claude` CLI for a second opinion, code review, architecture feedback, debugging, or a task handoff. Defaults to read-only mode.',
    runner: runClaude,
  },
  codex: {
    name: 'ask_codex',
    label: 'OpenAI Codex',
    description:
      'Consult OpenAI Codex via your local `codex` CLI for a second opinion, code review, architecture feedback, debugging, or a task handoff. Defaults to read-only mode.',
    runner: runCodex,
  },
};

const COMMON_TOOL_SCHEMA = {
  type: 'object',
  properties: {
    prompt: {
      type: 'string',
      description: 'The question, code review request, or task instructions to send.',
    },
    cwd: {
      type: 'string',
      description:
        'Optional absolute path to the project/workspace directory the consulted agent should inspect.',
    },
    allow_edits: {
      type: 'boolean',
      default: false,
      description:
        'Defaults to false (read-only consultation). Set to true only when explicitly handing off file edits.',
    },
    model: {
      type: 'string',
      description: 'Optional model name override for the target CLI.',
    },
    effort: {
      type: 'string',
      description: 'Optional reasoning effort override (e.g. low, medium, high).',
    },
    timeout_seconds: {
      type: 'number',
      default: 140,
      description: 'Max wait time in seconds (default 140; capped at 165 in Antigravity so responses arrive before the 180s MCP RPC deadline).',
    },
  },
  required: ['prompt'],
};

const LOCAL_TOOLS = [
  {
    name: 'list_recent_sessions',
    description:
      'List recent local chat sessions across Antigravity, Claude Code, and Codex directly from disk (uses ZERO LLM quota). Ideal for finding a chat to continue after hitting a usage limit in another app.',
    inputSchema: {
      type: 'object',
      properties: {
        agent: {
          type: 'string',
          enum: ['all', 'antigravity', 'claude', 'codex'],
          default: 'all',
          description: 'Filter by app ("antigravity", "claude", "codex", or "all").',
        },
        cwd: {
          type: 'string',
          description: 'Optional folder path substring to filter sessions by workspace.',
        },
        limit: {
          type: 'number',
          default: 15,
          description: 'Maximum number of recent sessions to return (1-50, default 15).',
        },
      },
    },
  },
  {
    name: 'read_session',
    description:
      'Read messages from a local Antigravity, Claude Code, or Codex session directly from disk (uses ZERO LLM quota). Pass a session_id from list_recent_sessions to continue work after hitting a usage limit.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: {
          type: 'string',
          description:
            'Exact session_id returned by list_recent_sessions (e.g. "antigravity:<id>", "claude:<id>", "codex:<id>").',
        },
        limit: {
          type: 'number',
          default: 40,
          description: 'Maximum number of most-recent messages to return in chronological order (1-200, default 40).',
        },
        roles: {
          type: 'array',
          items: { type: 'string', enum: ['user', 'assistant'] },
          description: 'Optional role filter (e.g. ["user", "assistant"]).',
        },
        include_tools: {
          type: 'boolean',
          default: false,
          description: 'Include compact tool-call markers alongside chat messages (default false).',
        },
      },
      required: ['session_id'],
    },
  },
  {
    name: 'save_handoff',
    description:
      'Save a structured cross-agent handoff note to ~/.llm-mesh/handoffs so Antigravity, Claude Code, or Codex can pick up your project seamlessly (even without a local workspace folder, e.g. Roblox Studio).',
    inputSchema: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'Short title for the handoff (e.g. "Roblox Studio combat system WIP").',
        },
        summary: {
          type: 'string',
          description: 'Clear summary of what has been built, current state, and key context.',
        },
        cwd: {
          type: 'string',
          description: 'Optional workspace directory path to scope this handoff to.',
        },
        project: {
          type: 'string',
          description: 'Optional project name (useful when there is no local folder, e.g. "Roblox Studio").',
        },
        decisions: {
          type: 'array',
          items: { type: 'string' },
          description: 'Key technical or design decisions already made.',
        },
        next_steps: {
          type: 'array',
          items: { type: 'string' },
          description: 'Immediate next steps for the next agent to execute.',
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Relevant file paths or Roblox Studio instance paths.',
        },
        session_refs: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional session_id references from list_recent_sessions.',
        },
      },
      required: ['title', 'summary'],
    },
  },
  {
    name: 'load_handoff',
    description:
      'Load saved cross-agent handoff notes from ~/.llm-mesh/handoffs (or LLM_MESH_HANDOFF_DIR) using ZERO LLM quota.',
    inputSchema: {
      type: 'object',
      properties: {
        handoff_id: {
          type: 'string',
          description: 'Optional specific handoff_id to load.',
        },
        cwd: {
          type: 'string',
          description: 'Optional workspace path filter.',
        },
        project: {
          type: 'string',
          description: 'Optional project name filter (e.g. "Roblox Studio").',
        },
        limit: {
          type: 'number',
          default: 5,
          description: 'Number of most-recent handoff notes to return (1-25, default 5).',
        },
      },
    },
  },
  {
    name: 'check_usage',
    description:
      'Check remaining quota / usage limits without spending LLM tokens: live Antigravity quota via `agy usage --json`, Codex latest local rate-limit snapshot, and Claude Code session telemetry.',
    inputSchema: {
      type: 'object',
      properties: {
        agent: {
          type: 'string',
          enum: ['all', 'antigravity', 'codex', 'claude'],
          default: 'all',
          description: 'Which tool to check ("all", "antigravity", "codex", or "claude").',
        },
      },
    },
  },
];

function getEnabledAgents() {
  return Object.keys(AGENT_DEFS).filter((key) => !CONFIG.exclude.has(key));
}

function buildToolList() {
  const enabled = getEnabledAgents();
  const tools = enabled.map((key) => ({
    name: AGENT_DEFS[key].name,
    description: AGENT_DEFS[key].description,
    inputSchema: COMMON_TOOL_SCHEMA,
  }));

  if (enabled.length >= 2) {
    const labels = enabled.map((k) => AGENT_DEFS[k].label).join(' and ');
    tools.push({
      name: 'ask_panel',
      description: `Send the same prompt to ${labels} in parallel (read-only) and return both perspectives side-by-side.`,
      inputSchema: {
        type: 'object',
        properties: {
          prompt: {
            type: 'string',
            description: 'The question, design decision, or review request for both peer agents.',
          },
          cwd: {
            type: 'string',
            description: 'Optional absolute path to the project/workspace directory to inspect.',
          },
          timeout_seconds: {
            type: 'number',
            default: 140,
            description: 'Max wait time per agent in seconds (default 140; capped at 165 in Antigravity).',
          },
        },
        required: ['prompt'],
      },
    });
  }

  tools.push(...LOCAL_TOOLS);
  return tools;
}

// ---------------------------------------------------------------------------
// MCP JSON-RPC 2.0 stdio transport (newline-delimited JSON)
// ---------------------------------------------------------------------------

function sendJson(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function sendResult(id, result) {
  sendJson({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  sendJson({ jsonrpc: '2.0', id, error });
}

async function fetchAntigravityUsage(requestId) {
  const { command, prefixArgs } = resolveAgy();
  const result = await runSubprocess({
    command,
    args: [...prefixArgs, 'usage', '--json'],
    cwd: HOME,
    stdinText: '',
    env: buildChildEnv('antigravity-usage'),
    timeoutMs: 20000,
    requestId,
  });

  if (result.timedOut || result.code !== 0) {
    return {
      available: false,
      source: 'agy_usage_cli',
      error: (result.stderr || result.stdout || `agy usage exited with code ${result.code}`).trim(),
    };
  }

  try {
    const parsed = JSON.parse(result.stdout);
    const rawGroups = parsed?.command?.data?.groups;
    if (!Array.isArray(rawGroups) || rawGroups.length === 0) {
      return {
        available: false,
        source: 'live_agy_usage_cli',
        error: 'agy usage returned JSON without expected command.data.groups structure.',
        raw: result.stdout.trim().slice(0, 1000),
      };
    }
    const groups = rawGroups.map((g) => ({
      name: g.name,
      buckets: (g.buckets || []).map((b) => ({
        id: b.id,
        name: b.name,
        window: b.window,
        remaining_percent:
          typeof b.remaining_fraction === 'number'
            ? Math.round(b.remaining_fraction * 1000) / 10
            : null,
        reset_time: b.reset_time || null,
        description: b.description || null,
      })),
    }));
    return {
      available: true,
      source: 'live_agy_usage_cli',
      checked_at: new Date().toISOString(),
      groups,
    };
  } catch {
    return {
      available: false,
      source: 'live_agy_usage_cli',
      error: 'Failed to parse JSON output from agy usage.',
      raw: result.stdout.trim().slice(0, 1000),
    };
  }
}

async function handleLocalTool(id, toolName, args) {
  try {
    let payload;
    if (toolName === 'list_recent_sessions') {
      payload = listRecentSessions(args);
    } else if (toolName === 'read_session') {
      payload = readSession(args);
    } else if (toolName === 'save_handoff') {
      if (CURRENT_DEPTH > 0) {
        return sendResult(id, {
          isError: true,
          content: [
            {
              type: 'text',
              text: 'save_handoff is disabled inside nested cross-agent consultations to prevent unintended writes.',
            },
          ],
        });
      }
      payload = saveHandoff(args, CONFIG.client);
    } else if (toolName === 'load_handoff') {
      payload = loadHandoff(args);
    } else if (toolName === 'check_usage') {
      const target = typeof args.agent === 'string' ? args.agent.toLowerCase().trim() : 'all';
      if (!['all', 'antigravity', 'codex', 'claude'].includes(target)) {
        throw new Error(`Invalid agent "${target}". Use all, antigravity, codex, or claude.`);
      }
      payload = {};
      if (target === 'all' || target === 'antigravity') {
        payload.antigravity = await fetchAntigravityUsage(id);
      }
      if (target === 'all' || target === 'codex') {
        payload.codex = getCodexCachedUsage();
      }
      if (target === 'all' || target === 'claude') {
        payload.claude = getClaudeCachedUsage();
      }
    } else {
      return false;
    }

    sendResult(id, {
      isError: false,
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    });
    return true;
  } catch (err) {
    sendResult(id, {
      isError: true,
      content: [{ type: 'text', text: `${toolName} failed: ${err.message}` }],
    });
    return true;
  }
}

async function handleToolCall(id, params) {
  const toolName = params?.name;
  const args = params?.arguments || {};

  // 1. Dispatch zero-quota local tools BEFORE recursion/prompt checks
  if (
    toolName === 'list_recent_sessions' ||
    toolName === 'read_session' ||
    toolName === 'save_handoff' ||
    toolName === 'load_handoff' ||
    toolName === 'check_usage'
  ) {
    await handleLocalTool(id, toolName, args);
    return;
  }

  // 2. Recursion / loop guard for cross-LLM calls
  if (CURRENT_DEPTH >= CONFIG.maxDepth) {
    return sendResult(id, {
      isError: true,
      content: [
        {
          type: 'text',
          text: `Cross-agent recursion blocked (depth ${CURRENT_DEPTH} >= max ${CONFIG.maxDepth}, chain: ${CALLER_CHAIN}). Please answer the request directly without delegating to another LLM.`,
        },
      ],
    });
  }

  if (!args.prompt || typeof args.prompt !== 'string' || !args.prompt.trim()) {
    return sendResult(id, {
      isError: true,
      content: [{ type: 'text', text: 'Missing required non-empty string parameter: prompt' }],
    });
  }

  const enabled = getEnabledAgents();

  if (toolName === 'ask_panel' && enabled.length >= 2) {
    const settled = await Promise.allSettled(
      enabled.map(async (key) => {
        const res = await AGENT_DEFS[key].runner(
          {
            prompt: args.prompt,
            cwd: args.cwd,
            allow_edits: false,
            timeout_seconds: args.timeout_seconds,
          },
          id
        );
        return { label: AGENT_DEFS[key].label, res };
      })
    );

    const formatted = settled.map((item, idx) => {
      const label = AGENT_DEFS[enabled[idx]].label;
      if (item.status === 'fulfilled') {
        return { isError: item.value.res.isError, section: `## ${label}\n\n${item.value.res.text}` };
      }
      return {
        isError: true,
        section: `## ${label}\n\nError: ${item.reason?.message || String(item.reason)}`,
      };
    });

    const allFailed = formatted.every((f) => f.isError);
    return sendResult(id, {
      isError: allFailed,
      content: [{ type: 'text', text: formatted.map((f) => f.section).join('\n\n---\n\n') }],
    });
  }

  const matchedKey = enabled.find((k) => AGENT_DEFS[k].name === toolName);
  if (!matchedKey) {
    return sendError(id, -32602, `Unknown or disabled tool: ${toolName}`);
  }

  try {
    const res = await AGENT_DEFS[matchedKey].runner(args, id);
    return sendResult(id, {
      isError: res.isError,
      content: [{ type: 'text', text: res.text }],
    });
  } catch (err) {
    return sendResult(id, {
      isError: true,
      content: [{ type: 'text', text: `Failed to run ${AGENT_DEFS[matchedKey].label}: ${err.message}` }],
    });
  }
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;

  const { id, method, params } = msg;

  // Notifications (no id)
  if (id === undefined || id === null) {
    if (method === 'notifications/cancelled' && params?.requestId !== undefined) {
      const children = activeRequests.get(params.requestId);
      if (children) {
        for (const child of children) {
          killProcessTree(child);
        }
        activeRequests.delete(params.requestId);
      }
    }
    return;
  }

  try {
    switch (method) {
      case 'initialize': {
        const clientVersion = params?.protocolVersion || '2024-11-05';
        sendResult(id, {
          protocolVersion: clientVersion,
          capabilities: {
            tools: {},
          },
          serverInfo: {
            name: 'llm-mesh-mcp',
            version: '1.1.0',
          },
        });
        return;
      }

      case 'ping':
        sendResult(id, {});
        return;

      case 'tools/list':
        sendResult(id, { tools: buildToolList() });
        return;

      case 'tools/call':
        await handleToolCall(id, params);
        return;

      default:
        sendError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    log(`Unhandled error for ${method}: ${err.stack || err.message}`);
    sendError(id, -32603, err.message || 'Internal error');
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let newlineIdx;
  while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, newlineIdx).replace(/\r$/, '').trim();
    buffer = buffer.slice(newlineIdx + 1);
    if (!line) continue;
    try {
      const msg = JSON.parse(line);
      void handleMessage(msg);
    } catch (err) {
      log(`Invalid JSON received: ${err.message}`);
      sendError(null, -32700, 'Parse error');
    }
  }
});

process.stdin.on('end', () => {
  for (const set of activeRequests.values()) {
    for (const child of set) {
      killProcessTree(child);
    }
  }
  process.exit(0);
});
