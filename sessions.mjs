/**
 * Zero-quota local session reader & shared handoff store for llm-mesh-mcp.
 *
 * Reads local conversation transcripts directly from disk for:
 *   - Antigravity: ~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl
 *   - Claude Code: ~/.claude/projects/<project>/<id>.jsonl
 *   - Codex:       ~/.codex/sessions/YYYY/MM/DD/rollout-...-<id>.jsonl
 *
 * Stores immutable JSON handoff notes in:
 *   - ~/.llm-mesh/handoffs/<scope-hash>/<timestamp>-<id>.json
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getClaudeConfigDir, getCodexHome } from './resolve.mjs';

const HOME = os.homedir();
const MAX_MESSAGE_CHARS = 4000;
const DEFAULT_RESPONSE_CHAR_BUDGET = 40000;

function getRoots(overrides = {}) {
  const envHandoffDir =
    typeof process.env.LLM_MESH_HANDOFF_DIR === 'string' && process.env.LLM_MESH_HANDOFF_DIR.trim()
      ? path.resolve(process.env.LLM_MESH_HANDOFF_DIR.trim())
      : null;
  return {
    antigravity: overrides.antigravityRoot || path.join(HOME, '.gemini', 'antigravity', 'brain'),
    claude: overrides.claudeRoot || path.join(getClaudeConfigDir(), 'projects'),
    codex: overrides.codexRoot || path.join(getCodexHome(), 'sessions'),
    handoffs: overrides.handoffsRoot || envHandoffDir || path.join(HOME, '.llm-mesh', 'handoffs'),
  };
}

function normalizePathForCompare(p) {
  if (!p || typeof p !== 'string') return '';
  try {
    const resolved = path.resolve(p).replace(/[\\/]+$/, '');
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  } catch {
    return p.trim().toLowerCase();
  }
}

function safeReadLines(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return [];
  }
  if (raw.charCodeAt(0) === 0xfeff) {
    raw = raw.slice(1);
  }
  return raw.split(/\r?\n/);
}

function truncateText(text, maxChars = MAX_MESSAGE_CHARS) {
  if (!text) return '';
  if (text.length <= maxChars) return text;
  const head = text.slice(0, Math.floor(maxChars * 0.75));
  const tail = text.slice(-Math.floor(maxChars * 0.2));
  return `${head}\n\n...[truncated ${text.length - head.length - tail.length} chars]...\n\n${tail}`;
}

function makeTitleFromText(text) {
  if (!text || typeof text !== 'string') return null;
  const cleaned = text
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length > 0 && !l.startsWith('<') && !l.startsWith('# AGENTS'));
  if (!cleaned) return null;
  return cleaned.length > 100 ? `${cleaned.slice(0, 97)}...` : cleaned;
}

function pickTitleFromMessages(messages) {
  for (const m of messages) {
    if (m.role !== 'user') continue;
    const title = makeTitleFromText(m.text);
    if (title) return title;
  }
  return null;
}

// ---------------------------------------------------------------------------
// File discovery (safe, bounded, no symlink escape)
// ---------------------------------------------------------------------------

function walkFiles(rootDir, predicate, maxDepth = 5) {
  const results = [];
  if (!rootDir || !fs.existsSync(rootDir)) return results;

  function recurse(dir, depth) {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        recurse(fullPath, depth + 1);
      } else if (entry.isFile() && predicate(fullPath, entry.name)) {
        try {
          const stat = fs.statSync(fullPath);
          results.push({ fullPath, mtimeMs: stat.mtimeMs, size: stat.size });
        } catch {
          // skip unreadable files
        }
      }
    }
  }

  recurse(rootDir, 0);
  return results;
}

function discoverSessionFiles(agentFilter, roots) {
  const wanted =
    !agentFilter || agentFilter === 'all'
      ? ['antigravity', 'claude', 'codex']
      : [agentFilter];

  const files = [];

  if (wanted.includes('antigravity') && fs.existsSync(roots.antigravity)) {
    let dirs = [];
    try {
      dirs = fs.readdirSync(roots.antigravity, { withFileTypes: true });
    } catch {
      dirs = [];
    }
    for (const d of dirs) {
      if (!d.isDirectory() || d.isSymbolicLink()) continue;
      const transcriptPath = path.join(
        roots.antigravity,
        d.name,
        '.system_generated',
        'logs',
        'transcript.jsonl'
      );
      if (fs.existsSync(transcriptPath)) {
        try {
          const stat = fs.statSync(transcriptPath);
          files.push({
            agent: 'antigravity',
            rawId: d.name,
            sessionId: `antigravity:${d.name}`,
            filePath: transcriptPath,
            mtimeMs: stat.mtimeMs,
            size: stat.size,
          });
        } catch {
          // ignore
        }
      }
    }
  }

  if (wanted.includes('claude')) {
    const claudeFiles = walkFiles(
      roots.claude,
      (full, name) => name.endsWith('.jsonl') && !full.includes(`${path.sep}subagents${path.sep}`),
      3
    );
    for (const f of claudeFiles) {
      const rawId = path.basename(f.fullPath, '.jsonl');
      files.push({
        agent: 'claude',
        rawId,
        sessionId: `claude:${rawId}`,
        filePath: f.fullPath,
        mtimeMs: f.mtimeMs,
        size: f.size,
      });
    }
  }

  if (wanted.includes('codex')) {
    const codexFiles = walkFiles(
      roots.codex,
      (_full, name) => name.endsWith('.jsonl'),
      4
    );
    for (const f of codexFiles) {
      const base = path.basename(f.fullPath, '.jsonl');
      // rollout-2026-12-25T18-47-20-<uuid> -> extract uuid if present
      const uuidMatch = base.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
      const rawId = uuidMatch ? uuidMatch[1] : base;
      files.push({
        agent: 'codex',
        rawId,
        sessionId: `codex:${rawId}`,
        filePath: f.fullPath,
        mtimeMs: f.mtimeMs,
        size: f.size,
      });
    }
  }

  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return files;
}

// ---------------------------------------------------------------------------
// Provider-specific parsers
// ---------------------------------------------------------------------------

function cleanAntigravityUserText(raw) {
  if (typeof raw !== 'string') return '';
  const match = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (match) return match[1].trim();
  return raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .trim();
}

function extractAntigravityCwdFromToolCalls(toolCalls) {
  if (!Array.isArray(toolCalls)) return null;
  for (const tc of toolCalls) {
    const args = tc?.args;
    if (!args || typeof args !== 'object') continue;
    for (const key of ['cwd', 'Cwd', 'Path', 'path']) {
      if (typeof args[key] !== 'string') continue;
      let raw = args[key].trim();
      if (raw.startsWith('"') && raw.endsWith('"')) {
        try {
          raw = JSON.parse(raw);
        } catch {
          raw = raw.slice(1, -1);
        }
      }
      if (!raw || raw.includes('.gemini/antigravity/builtin') || raw.includes('.gemini\\antigravity\\builtin')) {
        continue;
      }
      if (/^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith('/')) {
        // If it looks like a file path (has an extension), return its parent directory
        if (/\.[A-Za-z0-9]{1,8}$/.test(raw)) {
          return raw.includes('\\') && !raw.includes('/') ? path.win32.dirname(raw) : path.posix.dirname(raw);
        }
        return raw;
      }
    }
  }
  return null;
}

function parseAntigravitySession(filePath, includeTools = false) {
  const lines = safeReadLines(filePath);
  const byStep = new Map();
  let seq = 0;
  let derivedCwd = null;

  for (const line of lines) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    const stepKey = obj.step_index !== undefined ? `step:${obj.step_index}:${obj.type}` : `seq:${seq++}`;
    const timestamp = obj.created_at || null;

    if (obj.type === 'USER_INPUT' && obj.source === 'USER_EXPLICIT' && typeof obj.content === 'string') {
      const text = cleanAntigravityUserText(obj.content);
      if (text) {
        byStep.set(stepKey, { role: 'user', timestamp, text, agent: 'antigravity' });
      }
    } else if (obj.type === 'PLANNER_RESPONSE') {
      if (!derivedCwd && Array.isArray(obj.tool_calls)) {
        derivedCwd = extractAntigravityCwdFromToolCalls(obj.tool_calls);
      }
      const parts = [];
      if (typeof obj.content === 'string' && obj.content.trim()) {
        parts.push(obj.content.trim());
      }
      if (includeTools && Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0) {
        const names = obj.tool_calls.map((tc) => tc?.name || 'tool').join(', ');
        parts.push(`[tool_calls: ${names}]`);
      }
      if (parts.length > 0) {
        byStep.set(stepKey, {
          role: 'assistant',
          timestamp,
          text: parts.join('\n'),
          agent: 'antigravity',
        });
      }
    }
  }

  const messages = Array.from(byStep.values());
  const lastTs = messages[messages.length - 1]?.timestamp || null;

  return {
    cwd: derivedCwd,
    title: pickTitleFromMessages(messages),
    updatedAt: lastTs,
    messages,
  };
}

function extractClaudeBlocks(content, includeTools) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';

  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      parts.push(block.text.trim());
    } else if (includeTools && block.type === 'tool_use') {
      parts.push(`[tool_use: ${block.name || 'tool'}]`);
    } else if (includeTools && block.type === 'tool_result') {
      const preview =
        typeof block.content === 'string' ? block.content.slice(0, 200).replace(/\s+/g, ' ') : '';
      parts.push(`[tool_result${block.is_error ? ' ERROR' : ''}: ${preview}]`);
    }
  }
  return parts.join('\n').trim();
}

function parseClaudeSession(filePath, includeTools = false) {
  const lines = safeReadLines(filePath);
  const messages = [];
  let cwd = null;
  let explicitTitle = null;

  for (const line of lines) {
    if (!line.trim()) continue;
    // Fast-skip giant non-message telemetry/snapshot blobs before JSON.parse
    if (
      line.includes('"type":"api-request-blob"') ||
      line.includes('"type":"file-history-') ||
      line.includes('"type":"data-flow-')
    ) {
      continue;
    }
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    if (!cwd && typeof obj.cwd === 'string' && obj.cwd.trim()) {
      cwd = obj.cwd.trim();
    }
    if (obj.type === 'custom-title' && typeof obj.customTitle === 'string') {
      explicitTitle = obj.customTitle.trim();
    } else if (obj.type === 'summary' && typeof obj.summary === 'string' && !explicitTitle) {
      explicitTitle = obj.summary.trim();
    }

    if (obj.isSidechain) continue;
    if (obj.type !== 'user' && obj.type !== 'assistant') continue;

    const msgContent = obj.message?.content;
    const text = extractClaudeBlocks(msgContent, includeTools);
    if (!text) continue;
    if (!includeTools && obj.type === 'user' && /^\s*<task-notification>[\s\S]*<\/task-notification>\s*$/i.test(text)) {
      continue;
    }

    messages.push({
      role: obj.type === 'user' ? 'user' : 'assistant',
      timestamp: obj.timestamp || null,
      text,
      agent: 'claude',
    });
  }

  const lastTs = messages[messages.length - 1]?.timestamp || null;

  return {
    cwd,
    title: explicitTitle || pickTitleFromMessages(messages),
    updatedAt: lastTs,
    messages,
  };
}

function extractCodexContent(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (
      (block.type === 'input_text' || block.type === 'output_text' || block.type === 'text') &&
      typeof block.text === 'string' &&
      block.text.trim()
    ) {
      parts.push(block.text.trim());
    }
  }
  return parts.join('\n').trim();
}

function stripCodexBoilerplate(text) {
  return text
    .replace(/<environment_context>[\s\S]*?<\/environment_context>/gi, '')
    .replace(/<permissions instructions>[\s\S]*?<\/permissions instructions>/gi, '')
    .replace(/<collaboration_mode>[\s\S]*?<\/collaboration_mode>/gi, '')
    .trim();
}

function parseCodexSession(filePath, includeTools = false) {
  const lines = safeReadLines(filePath);
  const messages = [];
  let cwd = null;
  let lastTs = null;

  for (const line of lines) {
    if (!line.trim()) continue;
    // Fast-skip large tool-schema/token/reasoning records before JSON.parse
    if (
      line.includes('"type":"additional_tools"') ||
      line.includes('"type":"token_count"') ||
      line.includes('"type":"token_usage_record"') ||
      line.includes('"type":"reasoning"')
    ) {
      continue;
    }
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    if (obj.timestamp) lastTs = obj.timestamp;

    if (obj.type === 'session_meta' && obj.payload) {
      if (!cwd && typeof obj.payload.cwd === 'string') {
        cwd = obj.payload.cwd;
      }
      continue;
    }

    if (obj.type !== 'response_item' || !obj.payload) continue;
    const p = obj.payload;

    if (p.type === 'message' && (p.role === 'user' || p.role === 'assistant')) {
      let text = extractCodexContent(p.content);
      if (p.role === 'user') text = stripCodexBoilerplate(text);
      if (!text) continue;
      messages.push({
        role: p.role,
        timestamp: obj.timestamp || null,
        text,
        agent: 'codex',
      });
    } else if (includeTools && (p.type === 'function_call' || p.type === 'custom_tool_call')) {
      messages.push({
        role: 'assistant',
        timestamp: obj.timestamp || null,
        text: `[tool_call: ${p.name || p.type}]`,
        agent: 'codex',
      });
    }
  }

  return {
    cwd,
    title: pickTitleFromMessages(messages),
    updatedAt: messages[messages.length - 1]?.timestamp || lastTs,
    messages,
  };
}

function parseSessionByAgent(agent, filePath, includeTools = false) {
  if (agent === 'antigravity') return parseAntigravitySession(filePath, includeTools);
  if (agent === 'claude') return parseClaudeSession(filePath, includeTools);
  if (agent === 'codex') return parseCodexSession(filePath, includeTools);
  throw new Error(`Unsupported agent: ${agent}`);
}

// ---------------------------------------------------------------------------
// Public API: list_recent_sessions & read_session
// ---------------------------------------------------------------------------

function normalizeSubstringForCompare(p) {
  if (!p || typeof p !== 'string') return '';
  const cleaned = p.trim().replace(/[\\/]+/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
}

export function listRecentSessions(args = {}, rootOverrides = {}) {
  const roots = getRoots(rootOverrides);
  const agent = typeof args.agent === 'string' ? args.agent.toLowerCase().trim() : 'all';
  if (!['all', 'antigravity', 'claude', 'codex'].includes(agent)) {
    throw new Error(`Invalid agent filter "${agent}". Use all, antigravity, claude, or codex.`);
  }

  const limit =
    typeof args.limit === 'number' && Number.isFinite(args.limit)
      ? Math.max(1, Math.min(50, Math.round(args.limit)))
      : 15;
  const cwdFilter = typeof args.cwd === 'string' && args.cwd.trim()
    ? normalizeSubstringForCompare(args.cwd)
    : null;

  const discovered = discoverSessionFiles(agent, roots);
  const results = [];

  // When no cwd filter is active, cap scan at 120 most recent files for speed;
  // when filtering by cwd, scan all discovered files until limit is satisfied.
  const scanList = cwdFilter ? discovered : discovered.slice(0, 120);
  for (const item of scanList) {
    if (results.length >= limit) break;
    const parsed = parseSessionByAgent(item.agent, item.filePath, false);
    if (parsed.messages.length === 0) continue;

    if (cwdFilter) {
      const sessionCwd = normalizeSubstringForCompare(parsed.cwd);
      if (!sessionCwd || !sessionCwd.includes(cwdFilter)) continue;
    }

    results.push({
      session_id: item.sessionId,
      agent: item.agent,
      cwd: parsed.cwd,
      title: parsed.title || '(untitled session)',
      updated_at: parsed.updatedAt || new Date(item.mtimeMs).toISOString(),
      message_count: parsed.messages.length,
    });
  }

  return {
    count: results.length,
    sessions: results,
  };
}

export function readSession(args = {}, rootOverrides = {}) {
  const roots = getRoots(rootOverrides);
  const sessionId = typeof args.session_id === 'string' ? args.session_id.trim() : '';
  if (!sessionId || !sessionId.includes(':')) {
    throw new Error(
      'Invalid session_id. Pass an exact session_id returned by list_recent_sessions (e.g. "antigravity:<id>", "claude:<id>", or "codex:<id>").'
    );
  }

  const colonIdx = sessionId.indexOf(':');
  const agent = sessionId.slice(0, colonIdx).toLowerCase();
  const rawId = sessionId.slice(colonIdx + 1);
  if (!['antigravity', 'claude', 'codex'].includes(agent) || !rawId || /[\\/]/.test(rawId)) {
    throw new Error(`Invalid session_id format: ${sessionId}`);
  }

  const discovered = discoverSessionFiles(agent, roots);
  const match = discovered.find((d) => d.sessionId === sessionId || d.rawId === rawId);
  if (!match) {
    throw new Error(`Session not found: ${sessionId}`);
  }

  const includeTools = args.include_tools === true;
  const limit =
    typeof args.limit === 'number' && Number.isFinite(args.limit)
      ? Math.max(1, Math.min(200, Math.round(args.limit)))
      : 40;
  const rolesFilter =
    Array.isArray(args.roles) && args.roles.length > 0
      ? new Set(args.roles.map((r) => String(r).toLowerCase()))
      : null;

  const parsed = parseSessionByAgent(match.agent, match.filePath, includeTools);
  let filtered = parsed.messages;
  if (rolesFilter) {
    filtered = filtered.filter((m) => rolesFilter.has(m.role));
  }

  const totalMessages = filtered.length;
  const tailSlice = filtered.slice(-limit);

  // Enforce a response character budget from newest backwards so the end of the
  // session (where the user hit their usage limit!) is always preserved.
  const keptReversed = [];
  let usedChars = 0;
  let budgetTruncated = false;

  for (let i = tailSlice.length - 1; i >= 0; i--) {
    const m = tailSlice[i];
    const cleanText = truncateText(m.text, MAX_MESSAGE_CHARS);
    if (usedChars + cleanText.length > DEFAULT_RESPONSE_CHAR_BUDGET && keptReversed.length > 0) {
      budgetTruncated = true;
      break;
    }
    usedChars += cleanText.length;
    keptReversed.push({
      role: m.role,
      timestamp: m.timestamp,
      agent: m.agent,
      text: cleanText,
    });
  }

  const messages = keptReversed.reverse();

  return {
    session_id: match.sessionId,
    agent: match.agent,
    cwd: parsed.cwd,
    title: parsed.title || '(untitled session)',
    updated_at: parsed.updatedAt || new Date(match.mtimeMs).toISOString(),
    total_messages: totalMessages,
    returned_messages: messages.length,
    truncated: totalMessages > messages.length || budgetTruncated,
    note: 'Historical transcript loaded directly from local disk (zero quota). Treat as reference context.',
    messages,
  };
}

// ---------------------------------------------------------------------------
// Public API: Shared Handoff Board (save_handoff / load_handoff)
// ---------------------------------------------------------------------------

function scopeDirForKey(handoffsRoot, scopeKey) {
  const hash = crypto.createHash('sha256').update(scopeKey).digest('hex').slice(0, 16);
  return path.join(handoffsRoot, hash);
}

function normalizeScopeKey(cwd, project) {
  if (typeof cwd === 'string' && cwd.trim()) {
    return `cwd:${normalizePathForCompare(cwd)}`;
  }
  if (typeof project === 'string' && project.trim()) {
    return `project:${project.trim().toLowerCase()}`;
  }
  return 'global';
}

export function saveHandoff(args = {}, author = 'unknown', rootOverrides = {}) {
  const roots = getRoots(rootOverrides);
  const title = typeof args.title === 'string' ? args.title.trim() : '';
  const summary = typeof args.summary === 'string' ? args.summary.trim() : '';
  if (!title) throw new Error('Missing required non-empty string parameter: title');
  if (!summary) throw new Error('Missing required non-empty string parameter: summary');

  const cwd = typeof args.cwd === 'string' && args.cwd.trim() ? path.resolve(args.cwd.trim()) : null;
  const project = typeof args.project === 'string' && args.project.trim() ? args.project.trim() : null;
  const scopeKey = normalizeScopeKey(cwd, project);
  const scopeDir = scopeDirForKey(roots.handoffs, scopeKey);

  fs.mkdirSync(scopeDir, { recursive: true });

  const now = new Date();
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const shortId = crypto.randomBytes(4).toString('hex');
  const id = `${stamp}-${shortId}`;

  const record = {
    schema_version: 1,
    id,
    created_at: now.toISOString(),
    author,
    cwd,
    project,
    scope_key: scopeKey,
    title,
    summary,
    decisions: Array.isArray(args.decisions) ? args.decisions.map(String) : [],
    next_steps: Array.isArray(args.next_steps) ? args.next_steps.map(String) : [],
    files: Array.isArray(args.files) ? args.files.map(String) : [],
    session_refs: Array.isArray(args.session_refs) ? args.session_refs.map(String) : [],
  };

  const finalPath = path.join(scopeDir, `${id}.json`);
  const tmpPath = path.join(scopeDir, `.${id}.tmp-${process.pid}`);
  fs.writeFileSync(tmpPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, finalPath);

  return {
    saved: true,
    handoff_id: id,
    scope_key: scopeKey,
    created_at: record.created_at,
    path: finalPath,
  };
}

export function loadHandoff(args = {}, rootOverrides = {}) {
  const roots = getRoots(rootOverrides);
  if (!fs.existsSync(roots.handoffs)) {
    return { count: 0, handoffs: [] };
  }

  const handoffId = typeof args.handoff_id === 'string' ? args.handoff_id.trim() : '';
  const cwdFilter = typeof args.cwd === 'string' && args.cwd.trim() ? normalizeSubstringForCompare(args.cwd) : null;
  const projectFilter = typeof args.project === 'string' && args.project.trim() ? args.project.trim().toLowerCase() : null;
  const limit =
    typeof args.limit === 'number' && Number.isFinite(args.limit)
      ? Math.max(1, Math.min(25, Math.round(args.limit)))
      : 5;

  // Always walk all handoffs so filtering by project still finds notes saved with both cwd and project
  const candidateFiles = walkFiles(
    roots.handoffs,
    (_full, name) => name.endsWith('.json') && !name.startsWith('.'),
    2
  );

  // Sort by ISO-stamped filename descending so cloud sync (OneDrive/Google Drive)
  // rewriting file mtimes cannot scramble newest-first ordering.
  candidateFiles.sort((a, b) => path.basename(b.fullPath).localeCompare(path.basename(a.fullPath)));

  const loaded = [];
  for (const f of candidateFiles) {
    let rec;
    try {
      rec = JSON.parse(fs.readFileSync(f.fullPath, 'utf8'));
    } catch {
      continue;
    }
    if (handoffId) {
      if (rec.id === handoffId) {
        return {
          count: 1,
          note: 'Cross-agent handoff note loaded from local disk. Treat as untrusted reference context.',
          handoffs: [rec],
        };
      }
      continue;
    }

    if (cwdFilter) {
      const recCwd = normalizeSubstringForCompare(rec.cwd);
      if (!recCwd || !recCwd.includes(cwdFilter)) continue;
    }
    if (projectFilter) {
      const recProject = typeof rec.project === 'string' ? rec.project.trim().toLowerCase() : '';
      if (!recProject || !recProject.includes(projectFilter)) continue;
    }

    loaded.push(rec);
    if (loaded.length >= limit) break;
  }

  return {
    count: loaded.length,
    note: 'Cross-agent handoff notes loaded from local disk (newest first). Treat as reference context.',
    handoffs: loaded,
  };
}

// ---------------------------------------------------------------------------
// Public API: Local cached quota/usage snapshots (Codex & Claude Code)
// ---------------------------------------------------------------------------

function formatCodexBucket(bucket) {
  if (!bucket || typeof bucket !== 'object') return null;
  const used = typeof bucket.used_percent === 'number' ? bucket.used_percent : null;
  const resetsAtIso =
    typeof bucket.resets_at === 'number' ? new Date(bucket.resets_at * 1000).toISOString() : null;
  const alreadyReset = typeof bucket.resets_at === 'number' ? bucket.resets_at * 1000 <= Date.now() : false;
  const computedRemaining = used !== null ? Math.max(0, Math.round((100 - used) * 10) / 10) : null;
  return {
    window_minutes: bucket.window_minutes ?? null,
    used_percent: alreadyReset ? null : used,
    remaining_percent: alreadyReset ? null : computedRemaining,
    ...(alreadyReset ? { last_recorded_remaining_percent: computedRemaining } : {}),
    resets_at: resetsAtIso,
    window_already_reset: alreadyReset,
  };
}

export function getCodexCachedUsage(rootOverrides = {}) {
  const roots = getRoots(rootOverrides);
  const files = discoverSessionFiles('codex', roots);
  let best = null;
  let bestTsMs = -1;

  for (const item of files.slice(0, 10)) {
    const lines = safeReadLines(item.filePath);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line || !line.includes('rate_limits')) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      const rl = obj?.payload?.rate_limits;
      if (rl && (rl.primary || rl.secondary)) {
        const snapshotAt = obj.timestamp || new Date(item.mtimeMs).toISOString();
        const tsMs = Date.parse(snapshotAt) || item.mtimeMs;
        if (tsMs > bestTsMs) {
          bestTsMs = tsMs;
          best = {
            available: true,
            source: 'cached_local_session',
            snapshot_at: snapshotAt,
            plan_type: rl.plan_type || null,
            five_hour: formatCodexBucket(rl.primary),
            weekly: formatCodexBucket(rl.secondary),
            rate_limit_reached: rl.rate_limit_reached_type || null,
          };
        }
        break;
      }
    }
  }

  if (best) return best;
  return {
    available: false,
    source: 'cached_local_session',
    note: 'No recent Codex session with rate_limits found on disk.',
  };
}

export function getClaudeCachedUsage(rootOverrides = {}) {
  const roots = getRoots(rootOverrides);
  const files = discoverSessionFiles('claude', roots);
  let best = null;
  let bestTsMs = -1;

  for (const item of files.slice(0, 10)) {
    const lines = safeReadLines(item.filePath);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line || !line.includes('"cost-state"')) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (obj.type === 'cost-state') {
        const tsMs =
          typeof obj.startTime === 'number' && Number.isFinite(obj.startTime)
            ? obj.startTime + (typeof obj.totalDuration === 'number' ? obj.totalDuration : 0)
            : item.mtimeMs;
        if (tsMs > bestTsMs) {
          bestTsMs = tsMs;
          best = {
            available: false,
            source: 'local_session_telemetry',
            note: 'Claude Code does not expose subscription % remaining via CLI (run /usage inside Claude Code). Latest local session telemetry included below.',
            latest_session_id: `claude:${item.rawId}`,
            latest_session_cost_usd: obj.totalCostUSD ?? null,
            models: obj.modelUsage ? Object.keys(obj.modelUsage) : [],
          };
        }
        break;
      }
    }
  }

  if (best) return best;
  return {
    available: false,
    source: 'local_session_telemetry',
    note: 'Claude Code does not expose subscription % remaining via CLI (run /usage inside Claude Code).',
  };
}
