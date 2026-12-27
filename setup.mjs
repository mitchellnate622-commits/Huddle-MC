#!/usr/bin/env node
/**
 * setup.mjs — Portable 1-command installer for llm-mesh-mcp (Windows / macOS / Linux).
 *
 * Automatically detects which CLIs are installed (Antigravity `agy`, Claude Code `claude`,
 * and OpenAI Codex `codex`) and configures ANY 2-of-3 or 3-of-3 combination!
 *
 * Optional flags:
 *   --only <list>         Configure only these agents (e.g. antigravity,claude)
 *   --exclude <list>      Exclude specific agents (e.g. codex)
 *   --handoff-dir <path>  Set/update LLM_MESH_HANDOFF_DIR (supports ~ expansion)
 *   --sync-plugins        Also sync portable Claude Code plugins into selected apps
 *   --dry-run             Preview changes without writing any files
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getClaudeJsonPath, getCodexHome, resolveAgentCli } from './resolve.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOME = os.homedir();
function resolveStableNodeBin(execPath = process.execPath) {
  // On macOS Homebrew, process.execPath often points to a versioned Cellar path
  // (e.g. /opt/homebrew/Cellar/node/22.x.x/bin/node) that breaks after `brew upgrade`.
  // Prefer the stable /opt/<formula>/... symlink when it exists.
  const cellarMatch = execPath.match(/^(.*)\/Cellar\/([^/]+)\/[^/]+(\/.*)$/);
  if (cellarMatch) {
    const stable = `${cellarMatch[1]}/opt/${cellarMatch[2]}${cellarMatch[3]}`;
    if (fs.existsSync(stable)) return stable;
  }
  return execPath;
}

const NODE_BIN = resolveStableNodeBin(process.execPath);
const SERVER_PATH = path.join(__dirname, 'server.mjs');
const SYNC_SCRIPT = path.join(__dirname, 'sync-claude-plugins.mjs');

export const ALL_AGENTS = ['antigravity', 'claude', 'codex'];

export function normalizeAgentName(raw) {
  const clean = String(raw || '').trim().toLowerCase();
  if (clean === 'agy' || clean === 'gemini' || clean === 'antigravity') return 'antigravity';
  if (clean === 'claude' || clean === 'claude-code') return 'claude';
  if (clean === 'codex' || clean === 'gpt' || clean === 'openai') return 'codex';
  throw new Error(
    `Unknown agent "${raw}". Valid names: antigravity (or agy), claude, codex.`
  );
}

export function expandHomePath(rawPath) {
  const trimmed = String(rawPath || '').trim();
  if (trimmed === '~') return HOME;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(HOME, trimmed.slice(2));
  }
  return trimmed;
}

function parseAgentList(rawList, flagName) {
  if (!rawList || rawList.startsWith('--')) {
    throw new Error(`${flagName} requires a comma-separated agent list (e.g. antigravity,claude).`);
  }
  const set = new Set();
  for (const part of rawList.split(',')) {
    if (!part.trim()) continue;
    set.add(normalizeAgentName(part));
  }
  if (set.size === 0) {
    throw new Error(`${flagName} requires at least one agent name.`);
  }
  return set;
}

export function parseCliArgs(argv) {
  const opts = {
    handoffDir: null,
    only: null,
    exclude: new Set(),
    syncPlugins: false,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--handoff-dir') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        throw new Error('--handoff-dir requires a directory path argument.');
      }
      opts.handoffDir = path.resolve(expandHomePath(next));
      i++;
    } else if (a.startsWith('--handoff-dir=')) {
      const val = a.slice('--handoff-dir='.length);
      if (!val || val.startsWith('--')) {
        throw new Error('--handoff-dir requires a directory path argument.');
      }
      opts.handoffDir = path.resolve(expandHomePath(val));
    } else if (a === '--only') {
      opts.only = parseAgentList(argv[i + 1], '--only');
      i++;
    } else if (a.startsWith('--only=')) {
      opts.only = parseAgentList(a.slice('--only='.length), '--only');
    } else if (a === '--exclude') {
      for (const ag of parseAgentList(argv[i + 1], '--exclude')) opts.exclude.add(ag);
      i++;
    } else if (a.startsWith('--exclude=')) {
      for (const ag of parseAgentList(a.slice('--exclude='.length), '--exclude')) opts.exclude.add(ag);
    } else if (a === '--sync-plugins') {
      opts.syncPlugins = true;
    } else if (a === '--skip-plugins') {
      opts.syncPlugins = false;
    } else if (a === '--dry-run') {
      opts.dryRun = true;
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }
  return opts;
}

export function selectAgents(detectedMap, opts) {
  const base = opts.only
    ? ALL_AGENTS.filter((a) => opts.only.has(a))
    : ALL_AGENTS.filter((a) => detectedMap[a]?.found);

  const selected = base.filter((a) => !opts.exclude.has(a));
  const unselected = ALL_AGENTS.filter((a) => !selected.includes(a));
  return { selected, unselected };
}

export function buildClientArgs(serverPath, clientName, unselectedAgents) {
  const excluded = new Set([clientName, ...unselectedAgents]);
  const othersExcluded = ALL_AGENTS.filter((a) => a !== clientName && excluded.has(a));
  if (othersExcluded.length === 0) {
    return [serverPath, '--client', clientName];
  }
  return [serverPath, '--client', clientName, '--exclude', [clientName, ...othersExcluded].join(',')];
}

function readJsonSafe(filePath, fallback = {}) {
  if (!fs.existsSync(filePath)) return fallback;
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return fallback;
  return JSON.parse(raw);
}

/**
 * Atomic write that preserves existing file permissions (e.g. 0600) and follows
 * symlinks so symlinked dotfiles are updated in place instead of replaced.
 */
function writeFileSafeAtomic(filePath, content, dryRun) {
  if (dryRun) {
    console.log(`[dry-run] Would write: ${filePath}`);
    return;
  }
  let targetPath = filePath;
  let existingMode = null;

  let lstat = null;
  try {
    lstat = fs.lstatSync(filePath);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  if (lstat && lstat.isSymbolicLink()) {
    try {
      targetPath = fs.realpathSync(filePath);
      existingMode = fs.statSync(targetPath).mode;
    } catch {
      // Dangling symlink: resolve link target relative to symlink's parent directory
      // so we create the target file instead of replacing the symlink itself.
      const linkTarget = fs.readlinkSync(filePath);
      targetPath = path.resolve(path.dirname(filePath), linkTarget);
    }
  } else if (lstat) {
    existingMode = lstat.mode;
  }

  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.tmp-${process.pid}-${Math.random().toString(16).slice(2, 6)}`;
  fs.writeFileSync(tmp, content, existingMode !== null ? { encoding: 'utf8', mode: existingMode } : 'utf8');
  if (existingMode !== null && process.platform !== 'win32') {
    try {
      fs.chmodSync(tmp, existingMode);
    } catch {
      // ignore chmod errors on filesystems without POSIX modes
    }
  }
  fs.renameSync(tmp, targetPath);
}

function tomlLiteral(str) {
  if (!str.includes("'") && !str.includes('\n') && !str.includes('\r')) return `'${str}'`;
  return JSON.stringify(str);
}

function stripInlineTomlComment(val) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < val.length; i++) {
    const ch = val[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inDouble && ch === '\\') {
      escaped = true;
      continue;
    }
    if (!inDouble && ch === "'") inSingle = !inSingle;
    else if (!inSingle && ch === '"') inDouble = !inDouble;
    else if (!inSingle && !inDouble && ch === '#') {
      return val.slice(0, i).trim();
    }
  }
  return val.trim();
}

function parseTomlStringValue(rawVal) {
  const v = stripInlineTomlComment(rawVal);
  if (v.startsWith("'") && v.endsWith("'")) return v.slice(1, -1);
  if (v.startsWith('"') && v.endsWith('"')) {
    try {
      return JSON.parse(v);
    } catch {
      return v.slice(1, -1);
    }
  }
  return v;
}

function normalizeTomlHeader(trimmedLine) {
  // Match both standard [table] and [[array.of.tables]] TOML headers
  const m = trimmedLine.match(/^\[\[?([^\[\]]+)\]\]?\s*(?:#.*)?$/);
  if (!m) return null;
  return m[1]
    .split('.')
    .map((seg) => seg.trim().replace(/^["']|["']$/g, ''))
    .join('.');
}

export function updateCodexTomlContent(
  existingContent,
  { nodeBin, serverPath, clientArgs = null, envOverrides = {} }
) {
  const lines = existingContent ? existingContent.split(/\r?\n/) : [];
  const keptLines = [];
  const preservedUnderscoreEnv = {};
  const preservedHyphenEnv = {};

  let skippingSection = false;
  let envTarget = null;

  for (const line of lines) {
    const trimmed = line.trim();
    const header = normalizeTomlHeader(trimmed);
    if (header !== null) {
      if (header === 'mcp_servers.llm_mesh.env') {
        envTarget = preservedUnderscoreEnv;
        skippingSection = true;
      } else if (header === 'mcp_servers.llm-mesh.env') {
        envTarget = preservedHyphenEnv;
        skippingSection = true;
      } else if (header === 'mcp_servers.llm_mesh' || header === 'mcp_servers.llm-mesh') {
        envTarget = null;
        skippingSection = true;
      } else {
        envTarget = null;
        skippingSection = false;
        keptLines.push(line);
      }
      continue;
    }

    if (envTarget) {
      const kv = trimmed.match(/^([A-Za-z0-9_-]+)\s*=\s*(.+)$/);
      if (kv) {
        envTarget[kv[1]] = parseTomlStringValue(kv[2]);
      }
      continue;
    }

    if (!skippingSection) {
      keptLines.push(line);
    }
  }

  // Merge preserved env so Codex's own overrides (legacy llm_mesh.env) win over imported llm-mesh.env
  const mergedEnv = { ...preservedHyphenEnv, ...preservedUnderscoreEnv, ...envOverrides };
  const finalArgs = clientArgs || [serverPath, '--client', 'codex'];

  // Use the same hyphenated "llm-mesh" key as Claude Code & Antigravity so Codex Desktop's
  // External Agent Sync does not create a second duplicate server alongside [mcp_servers.llm_mesh].
  const blockLines = [
    '[mcp_servers.llm-mesh]',
    `command = ${tomlLiteral(nodeBin)}`,
    `args = [${finalArgs.map(tomlLiteral).join(', ')}]`,
    'startup_timeout_sec = 30',
    'tool_timeout_sec = 360',
  ];

  const envEntries = Object.entries(mergedEnv);
  if (envEntries.length > 0) {
    blockLines.push('');
    blockLines.push('[mcp_servers.llm-mesh.env]');
    for (const [k, v] of envEntries) {
      blockLines.push(`${k} = ${tomlLiteral(String(v))}`);
    }
  }

  const stripped = keptLines.join('\n').trimEnd();
  const newBlock = blockLines.join('\n');
  return {
    content: stripped ? `${stripped}\n\n${newBlock}\n` : `${newBlock}\n`,
    mergedEnv,
  };
}

function sanitizePrevEnv(prevEnv) {
  const cleaned = { ...prevEnv };
  for (const key of ['AGY_BIN', 'CLAUDE_BIN', 'CLAUDE_JS', 'CODEX_BIN', 'CODEX_JS']) {
    if (cleaned[key] && !fs.existsSync(cleaned[key])) {
      delete cleaned[key];
    }
  }
  return cleaned;
}

function buildResolvedBinaryEnv(detected, selected) {
  const env = {};
  if (selected.includes('antigravity') && detected.antigravity?.resolvedPath) {
    env.AGY_BIN = detected.antigravity.resolvedPath;
  }
  if (selected.includes('claude') && detected.claude?.resolvedPath) {
    env.CLAUDE_BIN = detected.claude.resolvedPath;
  }
  if (selected.includes('codex') && detected.codex?.resolvedPath) {
    if (detected.codex.resolvedPath.endsWith('.js')) {
      env.CODEX_JS = detected.codex.resolvedPath;
    } else {
      env.CODEX_BIN = detected.codex.resolvedPath;
    }
  }
  return env;
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));

  // 1. Detect installed CLIs FIRST
  const detected = {
    antigravity: resolveAgentCli('antigravity'),
    claude: resolveAgentCli('claude'),
    codex: resolveAgentCli('codex'),
  };

  console.log('=== llm-mesh-mcp portable setup ===');
  console.log(`Node:        ${NODE_BIN}`);
  console.log(`Server:      ${SERVER_PATH}`);
  console.log(
    `Handoff dir: ${opts.handoffDir || '(preserve existing or default ~/.llm-mesh/handoffs)'}`
  );
  console.log(`Dry run:     ${opts.dryRun}\n`);

  console.log('Detected CLIs:');
  for (const ag of ALL_AGENTS) {
    const d = detected[ag];
    console.log(`  ${d.found ? 'FOUND  ' : 'MISSING'} ${ag.padEnd(12)} ${d.resolvedPath || '(not installed)'}`);
  }

  const { selected, unselected } = selectAgents(detected, opts);
  console.log(`\nSelected mesh (${selected.length}/3): ${selected.join(', ') || '(none)'}`);
  if (unselected.length > 0) {
    console.log(`Excluded peers:      ${unselected.join(', ')}`);
  }

  if (opts.only) {
    for (const ag of selected) {
      if (!detected[ag]?.found) {
        console.warn(`Warning: "${ag}" was requested via --only, but its CLI was not detected on this machine.`);
      }
    }
  }

  if (selected.length < 2) {
    console.error(
      '\nError: Need at least 2 CLIs installed to form a mesh (e.g. Antigravity + Claude Code, Claude Code + Codex, or Antigravity + Codex).'
    );
    console.error('Install at least 2 of: `agy` (Antigravity CLI), `claude` (Claude Code), `codex` (OpenAI Codex),');
    console.error('or override detection with `--only antigravity,claude` if your binary is in a custom path.');
    process.exit(1);
  }

  const resolvedBinEnv = buildResolvedBinaryEnv(detected, selected);
  const handoffEnv = opts.handoffDir ? { LLM_MESH_HANDOFF_DIR: opts.handoffDir } : {};
  console.log('');

  // 2. Configure ONLY selected clients, auto-excluding unselected peers
  if (selected.includes('antigravity')) {
    const agyPath = path.join(HOME, '.gemini', 'config', 'mcp_config.json');
    const agyCfg = readJsonSafe(agyPath, {});
    if (!agyCfg.mcpServers || typeof agyCfg.mcpServers !== 'object') agyCfg.mcpServers = {};
    const prevEnv = sanitizePrevEnv(
      agyCfg.mcpServers['llm-mesh']?.env && typeof agyCfg.mcpServers['llm-mesh'].env === 'object'
        ? agyCfg.mcpServers['llm-mesh'].env
        : {}
    );
    const mergedEnv = { ...resolvedBinEnv, ...prevEnv, ...handoffEnv };
    const args = buildClientArgs(SERVER_PATH, 'antigravity', unselected);
    agyCfg.mcpServers['llm-mesh'] = {
      command: NODE_BIN,
      args,
      ...(Object.keys(mergedEnv).length > 0 ? { env: mergedEnv } : {}),
    };
    writeFileSafeAtomic(agyPath, `${JSON.stringify(agyCfg, null, 2)}\n`, opts.dryRun);
    console.log(`OK Antigravity: ${agyPath}`);
  }

  if (selected.includes('claude')) {
    const claudePath = getClaudeJsonPath();
    const claudeCfg = readJsonSafe(claudePath, {});
    if (!claudeCfg.mcpServers || typeof claudeCfg.mcpServers !== 'object') claudeCfg.mcpServers = {};
    const prevEnv = sanitizePrevEnv(
      claudeCfg.mcpServers['llm-mesh']?.env && typeof claudeCfg.mcpServers['llm-mesh'].env === 'object'
        ? claudeCfg.mcpServers['llm-mesh'].env
        : {}
    );
    const mergedEnv = { ...resolvedBinEnv, ...prevEnv, ...handoffEnv };
    const args = buildClientArgs(SERVER_PATH, 'claude', unselected);
    claudeCfg.mcpServers['llm-mesh'] = {
      type: 'stdio',
      command: NODE_BIN,
      args,
      env: mergedEnv,
    };
    writeFileSafeAtomic(claudePath, `${JSON.stringify(claudeCfg, null, 2)}\n`, opts.dryRun);
    console.log(`OK Claude Code: ${claudePath}`);
  }

  if (selected.includes('codex')) {
    const codexPath = path.join(getCodexHome(), 'config.toml');
    const existing = fs.existsSync(codexPath) ? fs.readFileSync(codexPath, 'utf8') : '';
    const args = buildClientArgs(SERVER_PATH, 'codex', unselected);
    const { content } = updateCodexTomlContent(existing, {
      nodeBin: NODE_BIN,
      serverPath: SERVER_PATH,
      clientArgs: args,
      envOverrides: { ...resolvedBinEnv, ...handoffEnv },
    });
    writeFileSafeAtomic(codexPath, content, opts.dryRun);
    console.log(`OK Codex:       ${codexPath}`);
  }

  // 3. Opt-in Claude plugin pack sync (--sync-plugins)
  if (opts.syncPlugins && selected.includes('claude') && fs.existsSync(SYNC_SCRIPT)) {
    const targets = selected.filter((a) => a === 'antigravity' || a === 'codex');
    if (targets.length > 0) {
      if (opts.dryRun) {
        console.log(`\n[dry-run] Would run: node ${SYNC_SCRIPT} --targets ${targets.join(',')}`);
      } else {
        console.log(`\nSyncing portable Claude Code plugins into: ${targets.join(', ')}...`);
        const syncRes = spawnSync(NODE_BIN, [SYNC_SCRIPT, '--targets', targets.join(',')], {
          stdio: 'inherit',
        });
        if (syncRes.status !== 0) {
          console.error('Warning: sync-claude-plugins.mjs exited with non-zero status.');
        }
      }
    }
  }

  console.log('\nNext steps:');
  const loginHints = [];
  if (selected.includes('antigravity')) loginHints.push('agy login');
  if (selected.includes('claude')) loginHints.push('claude');
  if (selected.includes('codex')) loginHints.push('codex login');
  console.log(`  1. Make sure you have signed in once to: ${loginHints.join(', ')}`);
  console.log('  2. Restart/refresh MCP in your selected apps (quit from system tray on Windows first).');
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isExecutedDirectly()) {
  main();
}
