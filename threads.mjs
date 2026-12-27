/**
 * Persistent cross-agent thread store & cross-process lockfile manager for llm-mesh-mcp.
 *
 * Maps (workspace cwd + thread name + agent) -> native CLI session/conversation ID
 * so Antigravity (`agy`), Claude Code (`claude`), and OpenAI Codex (`codex`) stay
 * inside ONE persistent conversation per project/thread instead of spawning a brand-new
 * session on every call.
 *
 * Storage layout (one file per agent to eliminate cross-agent write contention during ask_panel):
 *   ~/.llm-mesh/threads/<cwd-hash>/<thread-slug>.<agent>.json
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = os.homedir();
const CORRUPT_LOCK_STALE_MS = 30 * 60 * 1000; // 30 min fallback only if lock has no valid PID

export function getThreadsRoot(override) {
  if (override) return path.resolve(override);
  if (typeof process.env.LLM_MESH_THREADS_DIR === 'string' && process.env.LLM_MESH_THREADS_DIR.trim()) {
    return path.resolve(process.env.LLM_MESH_THREADS_DIR.trim());
  }
  return path.join(HOME, '.llm-mesh', 'threads');
}

function safeRealpath(p) {
  const resolved = path.resolve(p || HOME);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Canonicalizes a working directory so subdirectories inside the same Git repo,
 * trailing slashes, symlinks/junctions, and Windows casing all map to ONE thread scope.
 */
export function canonicalizeThreadCwd(cwd) {
  const real = safeRealpath(cwd || HOME);
  const homeReal = safeRealpath(HOME);
  const normCmp = (s) => (process.platform === 'win32' ? s.toLowerCase() : s);

  // Do not climb above HOME if someone runs directly in HOME
  if (normCmp(real) === normCmp(homeReal)) return real;

  let cur = real;
  while (true) {
    try {
      if (fs.existsSync(path.join(cur, '.git'))) {
        return cur;
      }
    } catch {
      // ignore permission errors while walking up
    }
    const parent = path.dirname(cur);
    if (!parent || parent === cur || normCmp(parent) === normCmp(homeReal)) break;
    cur = parent;
  }
  return real;
}

function normalizeCwdKey(cwd) {
  const resolved = canonicalizeThreadCwd(cwd).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function legacySlugifyThreadName(name) {
  const raw = typeof name === 'string' && name.trim() ? name.trim() : 'default';
  const lowered = raw.toLowerCase();
  if (lowered === 'default') return 'default';

  const base = lowered
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 56);

  if (base && base === lowered) {
    return base;
  }
  const hash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 6);
  return base ? `${base}-${hash}` : `thread-${hash}`;
}

export function slugifyThreadName(name) {
  const raw = typeof name === 'string' && name.trim() ? name.trim() : 'default';
  // Collapse case & whitespace so "My Game", "my game", and "my-game" all map to one thread
  const normalized = raw.toLowerCase().replace(/\s+/g, '-');
  if (normalized === 'default') return 'default';

  const base = normalized
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 56);

  if (base && base === normalized) {
    return base;
  }
  const hash = crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 6);
  return base ? `${base}-${hash}` : `thread-${hash}`;
}

/**
 * Accepts either a raw UUID/ID or a provider-prefixed ID from list_recent_sessions
 * (e.g. "antigravity:uuid", "claude:uuid", "codex:uuid") and returns the raw CLI ID.
 */
export function stripSessionPrefix(sessionId, expectedAgent = null) {
  if (typeof sessionId !== 'string') return '';
  const trimmed = sessionId.trim();
  if (!trimmed) return '';
  const m = trimmed.match(/^(antigravity|claude|codex):(.+)$/i);
  if (m) {
    const prefixAgent = m[1].toLowerCase();
    if (expectedAgent && prefixAgent !== expectedAgent) {
      throw new Error(
        `Session ID "${trimmed}" belongs to "${prefixAgent}", not "${expectedAgent}".`
      );
    }
    return m[2].trim();
  }
  return trimmed;
}

function threadScopeDir(cwd, rootOverride) {
  const root = getThreadsRoot(rootOverride);
  const hash = crypto.createHash('sha256').update(normalizeCwdKey(cwd)).digest('hex').slice(0, 16);
  return path.join(root, hash);
}

function threadFilePath(cwd, threadName, agent, rootOverride) {
  const slug = slugifyThreadName(threadName);
  return path.join(threadScopeDir(cwd, rootOverride), `${slug}.${agent}.json`);
}

function threadLockPath(cwd, threadName, agent, rootOverride) {
  const slug = slugifyThreadName(threadName);
  return path.join(threadScopeDir(cwd, rootOverride), `.${slug}.${agent}.lock`);
}

export function loadThreadSession(cwd, threadName, agent, rootOverride) {
  const scopeDir = threadScopeDir(cwd, rootOverride);
  const candidates = [threadFilePath(cwd, threadName, agent, rootOverride)];
  const legacySlug = legacySlugifyThreadName(threadName);
  const newSlug = slugifyThreadName(threadName);
  if (legacySlug !== newSlug) {
    candidates.push(path.join(scopeDir, `${legacySlug}.${agent}.json`));
  }

  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue;
    try {
      const rec = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (rec && typeof rec.session_id === 'string' && rec.session_id.trim()) {
        return rec;
      }
    } catch {
      // ignore corrupt record
    }
  }
  return null;
}

export function saveThreadSession(cwd, threadName, agent, sessionId, extra = {}, rootOverride) {
  if (!sessionId || typeof sessionId !== 'string') return null;
  const canonicalCwd = canonicalizeThreadCwd(cwd);
  const dir = threadScopeDir(canonicalCwd, rootOverride);
  fs.mkdirSync(dir, { recursive: true });

  const filePath = threadFilePath(canonicalCwd, threadName, agent, rootOverride);
  const now = new Date().toISOString();
  const prev = loadThreadSession(canonicalCwd, threadName, agent, rootOverride);

  const record = {
    schema_version: 1,
    thread: slugifyThreadName(threadName),
    agent,
    cwd: canonicalCwd,
    session_id: sessionId.trim(),
    project: extra.project || prev?.project || null,
    created_at: prev?.created_at || now,
    updated_at: now,
  };

  const tmp = `${filePath}.tmp-${process.pid}-${Math.random().toString(16).slice(2, 8)}`;
  fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, filePath);
  return record;
}

export function clearThreadSession(cwd, threadName, agent, rootOverride) {
  const scopeDir = threadScopeDir(cwd, rootOverride);
  const paths = [threadFilePath(cwd, threadName, agent, rootOverride)];
  const legacySlug = legacySlugifyThreadName(threadName);
  if (legacySlug !== slugifyThreadName(threadName)) {
    paths.push(path.join(scopeDir, `${legacySlug}.${agent}.json`));
  }
  for (const filePath of paths) {
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch {
      // ignore
    }
  }
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function tryClearStaleLock(lockPath) {
  try {
    const stat = fs.statSync(lockPath);
    let content = null;
    try {
      content = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    } catch {
      content = null;
    }

    // Never reclaim a lock whose owner PID is still alive
    if (content && Number.isInteger(content.pid) && content.pid > 0) {
      if (isProcessAlive(content.pid)) {
        return false;
      }
      fs.unlinkSync(lockPath);
      return true;
    }

    // Only reclaim a corrupt/PID-less lock after a generous age threshold
    if (Date.now() - stat.mtimeMs > CORRUPT_LOCK_STALE_MS) {
      fs.unlinkSync(lockPath);
      return true;
    }
  } catch {
    // lock may already be gone or unreadable
  }
  return false;
}

/**
 * Serializes concurrent resume calls for the same (cwd, thread, agent) across separate
 * MCP server processes so a session file is never resumed by two processes simultaneously.
 */
export async function withThreadLock(cwd, threadName, agent, fn, { waitMs = 15000, rootOverride } = {}) {
  const dir = threadScopeDir(cwd, rootOverride);
  fs.mkdirSync(dir, { recursive: true });
  const lockPath = threadLockPath(cwd, threadName, agent, rootOverride);
  const lockToken = crypto.randomBytes(8).toString('hex');
  const deadline = Date.now() + waitMs;

  let acquired = false;
  while (Date.now() <= deadline) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      fs.writeFileSync(
        fd,
        JSON.stringify({ pid: process.pid, token: lockToken, at: new Date().toISOString() }),
        'utf8'
      );
      fs.closeSync(fd);
      acquired = true;
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      if (tryClearStaleLock(lockPath)) continue;
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  if (!acquired) {
    throw new Error(
      `Another call is already active on thread "${slugifyThreadName(threadName)}" for ${agent}. Retry shortly so everything stays in the same conversation.`
    );
  }

  try {
    return await fn();
  } finally {
    // Verify lock ownership before unlinking so we never delete another holder's lock
    try {
      const current = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      if (current?.token === lockToken) {
        fs.unlinkSync(lockPath);
      }
    } catch {
      // ignore if already removed
    }
  }
}

export function listThreads(args = {}, rootOverride) {
  const root = getThreadsRoot(rootOverride);
  if (!fs.existsSync(root)) return { count: 0, threads: [] };

  const cwdFilter =
    typeof args.cwd === 'string' && args.cwd.trim()
      ? args.cwd.trim().replace(/[\\/]+/g, '/').toLowerCase()
      : null;

  const grouped = new Map();
  let scopeDirs = [];
  try {
    scopeDirs = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory());
  } catch {
    return { count: 0, threads: [] };
  }

  for (const dirEntry of scopeDirs) {
    const scopePath = path.join(root, dirEntry.name);
    let files = [];
    try {
      files = fs.readdirSync(scopePath).filter((f) => f.endsWith('.json') && !f.startsWith('.'));
    } catch {
      continue;
    }
    for (const f of files) {
      let rec;
      try {
        rec = JSON.parse(fs.readFileSync(path.join(scopePath, f), 'utf8'));
      } catch {
        continue;
      }
      if (!rec?.thread || !rec?.agent || !rec?.session_id) continue;
      if (cwdFilter) {
        const recCwd = String(rec.cwd || '').replace(/[\\/]+/g, '/').toLowerCase();
        if (!recCwd.includes(cwdFilter)) continue;
      }

      const key = `${dirEntry.name}:${rec.thread}`;
      if (!grouped.has(key)) {
        grouped.set(key, {
          thread: rec.thread,
          cwd: rec.cwd || null,
          updated_at: rec.updated_at || null,
          sessions: {},
        });
      }
      const entry = grouped.get(key);
      entry.sessions[rec.agent] = {
        session_id: `${rec.agent}:${rec.session_id}`,
        project: rec.project || null,
        updated_at: rec.updated_at || null,
      };
      if (rec.updated_at && (!entry.updated_at || rec.updated_at > entry.updated_at)) {
        entry.updated_at = rec.updated_at;
      }
    }
  }

  const list = Array.from(grouped.values()).sort((a, b) =>
    String(b.updated_at || '').localeCompare(String(a.updated_at || ''))
  );
  return { count: list.length, threads: list };
}
