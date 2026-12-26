#!/usr/bin/env node
/**
 * setup.mjs — Portable 1-command installer for llm-mesh-mcp on any Windows/Mac/Linux PC.
 *
 * Registers `llm-mesh` in:
 *   - Antigravity: ~/.gemini/config/mcp_config.json
 *   - Claude Code: ~/.claude.json
 *   - Codex:       ~/.codex/config.toml
 *
 * Preserves existing MCP servers and existing `llm-mesh` env overrides (such as
 * LLM_MESH_HANDOFF_DIR or *_BIN) when re-run without flags.
 *
 * Optional flags:
 *   --handoff-dir <path>  Set/update LLM_MESH_HANDOFF_DIR (supports ~ expansion)
 *   --skip-plugins        Skip running sync-claude-plugins.mjs
 *   --dry-run             Preview changes without writing any files
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOME = os.homedir();
const NODE_BIN = process.execPath;
const SERVER_PATH = path.join(__dirname, 'server.mjs');
const SYNC_SCRIPT = path.join(__dirname, 'sync-claude-plugins.mjs');

export function expandHomePath(rawPath) {
  const trimmed = String(rawPath || '').trim();
  if (trimmed === '~') return HOME;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(HOME, trimmed.slice(2));
  }
  return trimmed;
}

export function parseCliArgs(argv) {
  const opts = {
    handoffDir: null,
    skipPlugins: false,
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
    } else if (a === '--skip-plugins') {
      opts.skipPlugins = true;
    } else if (a === '--dry-run') {
      opts.dryRun = true;
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }
  return opts;
}

function readJsonSafe(filePath, fallback = {}) {
  if (!fs.existsSync(filePath)) return fallback;
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return fallback;
  return JSON.parse(raw);
}

function writeJsonAtomic(filePath, obj, dryRun) {
  if (dryRun) {
    console.log(`[dry-run] Would write JSON: ${filePath}`);
    return;
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, filePath);
}

function hasCodexPluginInClaude() {
  try {
    const settings = readJsonSafe(path.join(HOME, '.claude', 'settings.json'), {});
    return Boolean(settings?.enabledPlugins?.['codex@openai-codex']);
  } catch {
    return false;
  }
}

function tomlLiteral(str) {
  if (!str.includes("'") && !str.includes('\n') && !str.includes('\r')) return `'${str}'`;
  return JSON.stringify(str);
}

function parseTomlStringValue(rawVal) {
  const v = rawVal.trim();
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
  const m = trimmedLine.match(/^\[([^\[\]]+)\]\s*(?:#.*)?$/);
  if (!m) return null;
  // Normalize quoted segments like [mcp_servers."llm_mesh"] -> mcp_servers.llm_mesh
  return m[1]
    .split('.')
    .map((seg) => seg.trim().replace(/^["']|["']$/g, ''))
    .join('.');
}

export function updateCodexTomlContent(existingContent, { nodeBin, serverPath, envOverrides = {} }) {
  const lines = existingContent ? existingContent.split(/\r?\n/) : [];
  const keptLines = [];
  const preservedEnv = {};

  let currentSection = null;
  let skippingSection = false;
  let inMeshEnvSection = false;

  for (const line of lines) {
    const trimmed = line.trim();
    const header = normalizeTomlHeader(trimmed);
    if (header !== null) {
      currentSection = header;
      inMeshEnvSection = header === 'mcp_servers.llm_mesh.env';
      skippingSection = header === 'mcp_servers.llm_mesh' || inMeshEnvSection;
      if (!skippingSection) keptLines.push(line);
      continue;
    }

    if (inMeshEnvSection) {
      const kv = trimmed.match(/^([A-Za-z0-9_-]+)\s*=\s*(.+?)\s*(?:#.*)?$/);
      if (kv) {
        preservedEnv[kv[1]] = parseTomlStringValue(kv[2]);
      }
      continue;
    }

    if (!skippingSection) {
      keptLines.push(line);
    }
  }

  const mergedEnv = { ...preservedEnv, ...envOverrides };

  const blockLines = [
    '[mcp_servers.llm_mesh]',
    `command = ${tomlLiteral(nodeBin)}`,
    `args = [${tomlLiteral(serverPath)}, '--client', 'codex']`,
    'startup_timeout_sec = 30',
    'tool_timeout_sec = 360',
  ];

  const envEntries = Object.entries(mergedEnv);
  if (envEntries.length > 0) {
    blockLines.push('');
    blockLines.push('[mcp_servers.llm_mesh.env]');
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

function upsertCodexTomlBlock(filePath, envOverrides, dryRun) {
  const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
  const { content, mergedEnv } = updateCodexTomlContent(existing, {
    nodeBin: NODE_BIN,
    serverPath: SERVER_PATH,
    envOverrides,
  });

  if (dryRun) {
    console.log(`[dry-run] Would update Codex TOML: ${filePath}`);
    return mergedEnv;
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, filePath);
  return mergedEnv;
}

function checkCliInstalled(name) {
  const knownPaths = {
    agy: [
      path.join(
        HOME,
        'AppData',
        'Local',
        'Microsoft',
        'WinGet',
        'Packages',
        'Google.AntigravityCLI_Microsoft.Winget.Source_8wekyb3d8bbwe',
        'agy.exe'
      ),
      path.join(HOME, '.local', 'bin', 'agy.exe'),
      path.join(HOME, '.local', 'bin', 'agy'),
      '/opt/homebrew/bin/agy',
      '/usr/local/bin/agy',
    ],
    claude: [
      path.join(HOME, '.local', 'bin', 'claude.exe'),
      path.join(HOME, '.claude', 'local', 'claude.exe'),
      path.join(HOME, '.local', 'bin', 'claude'),
      '/opt/homebrew/bin/claude',
      '/usr/local/bin/claude',
    ],
    codex: [
      path.join(HOME, 'AppData', 'Roaming', 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js'),
      '/opt/homebrew/bin/codex',
      '/usr/local/bin/codex',
    ],
  };

  if ((knownPaths[name] || []).some((p) => fs.existsSync(p))) {
    return { found: true, note: '' };
  }

  const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
  const res = spawnSync(cmd, [name], { encoding: 'utf8', windowsHide: true });
  if (res.status === 0 && res.stdout.trim()) {
    const first = res.stdout.split(/\r?\n/)[0].trim();
    if (name === 'codex' && process.platform === 'win32' && /\.(cmd|ps1)$/i.test(first)) {
      const adjJs = path.join(path.dirname(first), 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
      if (fs.existsSync(adjJs)) return { found: true, note: `(npm prefix: ${path.dirname(first)})` };
      return { found: false, note: `(shim at ${first} has no adjacent codex.js)` };
    }
    return { found: true, note: '' };
  }
  return { found: false, note: '' };
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const envOverrides = opts.handoffDir ? { LLM_MESH_HANDOFF_DIR: opts.handoffDir } : {};

  console.log('=== llm-mesh-mcp portable setup ===');
  console.log(`Node:        ${NODE_BIN}`);
  console.log(`Server:      ${SERVER_PATH}`);
  console.log(
    `Handoff dir: ${opts.handoffDir || '(preserve existing or default ~/.llm-mesh/handoffs)'}`
  );
  console.log(`Dry run:     ${opts.dryRun}\n`);

  // 1. Antigravity (~/.gemini/config/mcp_config.json)
  const agyPath = path.join(HOME, '.gemini', 'config', 'mcp_config.json');
  const agyCfg = readJsonSafe(agyPath, {});
  if (!agyCfg.mcpServers || typeof agyCfg.mcpServers !== 'object') agyCfg.mcpServers = {};
  const prevAgyEnv =
    agyCfg.mcpServers['llm-mesh']?.env && typeof agyCfg.mcpServers['llm-mesh'].env === 'object'
      ? agyCfg.mcpServers['llm-mesh'].env
      : {};
  const mergedAgyEnv = { ...prevAgyEnv, ...envOverrides };
  agyCfg.mcpServers['llm-mesh'] = {
    command: NODE_BIN,
    args: [SERVER_PATH, '--client', 'antigravity'],
    ...(Object.keys(mergedAgyEnv).length > 0 ? { env: mergedAgyEnv } : {}),
  };
  writeJsonAtomic(agyPath, agyCfg, opts.dryRun);
  console.log(`OK Antigravity: ${agyPath}`);

  // 2. Claude Code (~/.claude.json)
  const claudePath = path.join(HOME, '.claude.json');
  const claudeCfg = readJsonSafe(claudePath, {});
  if (!claudeCfg.mcpServers || typeof claudeCfg.mcpServers !== 'object') claudeCfg.mcpServers = {};
  const prevClaudeEnv =
    claudeCfg.mcpServers['llm-mesh']?.env && typeof claudeCfg.mcpServers['llm-mesh'].env === 'object'
      ? claudeCfg.mcpServers['llm-mesh'].env
      : {};
  const mergedClaudeEnv = { ...prevClaudeEnv, ...envOverrides };
  const excludeCodex = hasCodexPluginInClaude();
  const claudeArgs = excludeCodex
    ? [SERVER_PATH, '--client', 'claude', '--exclude', 'claude,codex']
    : [SERVER_PATH, '--client', 'claude'];
  claudeCfg.mcpServers['llm-mesh'] = {
    type: 'stdio',
    command: NODE_BIN,
    args: claudeArgs,
    env: mergedClaudeEnv,
  };
  writeJsonAtomic(claudePath, claudeCfg, opts.dryRun);
  console.log(
    `OK Claude Code: ${claudePath} (${excludeCodex ? 'kept codex@openai-codex plugin' : 'exposed ask_antigravity + ask_codex'})`
  );

  // 3. Codex (~/.codex/config.toml)
  const codexPath = path.join(HOME, '.codex', 'config.toml');
  upsertCodexTomlBlock(codexPath, envOverrides, opts.dryRun);
  console.log(`OK Codex:       ${codexPath}`);

  // 4. Optional Claude plugin pack sync
  const syncedPluginsDir = path.join(HOME, '.claude', 'plugins', 'synced');
  if (!opts.skipPlugins && fs.existsSync(syncedPluginsDir) && fs.existsSync(SYNC_SCRIPT)) {
    if (opts.dryRun) {
      console.log(`[dry-run] Would run: node ${SYNC_SCRIPT}`);
    } else {
      console.log('\nSyncing portable Claude Code plugins into Antigravity & Codex...');
      const syncRes = spawnSync(NODE_BIN, [SYNC_SCRIPT], { stdio: 'inherit' });
      if (syncRes.status !== 0) {
        console.error('Warning: sync-claude-plugins.mjs exited with non-zero status.');
      }
    }
  } else {
    console.log('\nSkipped plugin sync (no ~/.claude/plugins/synced directory or --skip-plugins set).');
  }

  // 5. CLI login readiness checklist
  console.log('\nCLI check on this machine:');
  for (const bin of ['agy', 'claude', 'codex']) {
    const { found, note } = checkCliInstalled(bin);
    console.log(`  ${found ? 'FOUND  ' : 'MISSING'} ${bin}${note ? ` ${note}` : ''}`);
  }
  console.log('\nNext steps on a new PC:');
  console.log('  1. Ensure you have logged in once to: agy login, claude, codex login');
  console.log('  2. Restart/refresh MCP in Antigravity, Claude Code, and Codex.');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main();
}
