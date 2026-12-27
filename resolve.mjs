/**
 * Shared cross-platform CLI binary & profile-directory resolver for llm-mesh-mcp.
 * Used by both server.mjs (runtime) and setup.mjs (auto-detection & installation).
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = os.homedir();

export function getCodexHome() {
  if (typeof process.env.CODEX_HOME === 'string' && process.env.CODEX_HOME.trim()) {
    return path.resolve(process.env.CODEX_HOME.trim());
  }
  return path.join(HOME, '.codex');
}

export function getClaudeConfigDir() {
  if (typeof process.env.CLAUDE_CONFIG_DIR === 'string' && process.env.CLAUDE_CONFIG_DIR.trim()) {
    return path.resolve(process.env.CLAUDE_CONFIG_DIR.trim());
  }
  return path.join(HOME, '.claude');
}

export function getClaudeJsonPath() {
  if (typeof process.env.CLAUDE_CONFIG_DIR === 'string' && process.env.CLAUDE_CONFIG_DIR.trim()) {
    return path.join(path.resolve(process.env.CLAUDE_CONFIG_DIR.trim()), '.claude.json');
  }
  return path.join(HOME, '.claude.json');
}

function isReadableFile(p) {
  if (!p) return false;
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function isExecutableFile(p) {
  if (!isReadableFile(p)) return false;
  if (process.platform === 'win32') return true;
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function firstExisting(candidates, requireExecutable = true) {
  for (const p of candidates) {
    if (!p) continue;
    const ok = /\.(?:c|m)?js$/i.test(p)
      ? isReadableFile(p)
      : requireExecutable
        ? isExecutableFile(p)
        : isReadableFile(p);
    if (ok) return p;
  }
  return null;
}

function normalizePathHit(hit) {
  // Resolve ephemeral shim directories (e.g. fnm_multishells) while preserving the executable basename
  try {
    const realDir = fs.realpathSync(path.dirname(hit));
    const candidate = path.join(realDir, path.basename(hit));
    if (fs.existsSync(candidate)) return candidate;
  } catch {
    // keep original
  }
  return hit;
}

function locateOnPath(binaryName) {
  const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
  const res = spawnSync(cmd, [binaryName], { encoding: 'utf8', windowsHide: true });
  if (res.status !== 0 || !res.stdout) return [];
  return res.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => isExecutableFile(l))
    .map(normalizePathHit);
}

function parseNodeEntryFromCmdShim(shimPath) {
  try {
    const raw = fs.readFileSync(shimPath, 'utf8');
    // Standard npm .cmd shim pattern: "%dp0%\node_modules\...\cli.js"
    const m = raw.match(/%dp0%[\\/]([^\s"']+\.(?:c?m?js))/i);
    if (m) {
      const candidate = path.join(path.dirname(shimPath), m[1]);
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch {
    // ignore unreadable shim
  }
  return null;
}

function toLaunchTarget(resolvedPath) {
  if (/\.(?:c|m)?js$/i.test(resolvedPath)) {
    return { found: true, command: process.execPath, prefixArgs: [resolvedPath], resolvedPath };
  }
  return { found: true, command: resolvedPath, prefixArgs: [], resolvedPath };
}

export function resolveAgy() {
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
  const direct = firstExisting([
    process.env.AGY_BIN,
    ...(process.platform === 'win32'
      ? [winGetDir, path.join(HOME, '.local', 'bin', 'agy.exe')]
      : [path.join(HOME, '.local', 'bin', 'agy'), '/opt/homebrew/bin/agy', '/usr/local/bin/agy']),
  ]);
  if (direct) return toLaunchTarget(direct);

  const hits = locateOnPath('agy');
  for (const hit of hits) {
    if (process.platform !== 'win32' || /\.exe$/i.test(hit)) {
      return { found: true, command: hit, prefixArgs: [], resolvedPath: hit };
    }
    const js = parseNodeEntryFromCmdShim(hit);
    if (js) return { found: true, command: process.execPath, prefixArgs: [js], resolvedPath: js };
  }

  return { found: false, command: 'agy', prefixArgs: [], resolvedPath: null };
}

export function resolveClaude() {
  if (process.env.CLAUDE_JS && isReadableFile(process.env.CLAUDE_JS)) {
    return { found: true, command: process.execPath, prefixArgs: [process.env.CLAUDE_JS], resolvedPath: process.env.CLAUDE_JS };
  }
  const direct = firstExisting([
    process.env.CLAUDE_BIN,
    ...(process.platform === 'win32'
      ? [
          path.join(HOME, '.local', 'bin', 'claude.exe'),
          path.join(HOME, '.claude', 'local', 'claude.exe'),
        ]
      : [
          path.join(HOME, '.local', 'bin', 'claude'),
          path.join(HOME, '.claude', 'local', 'claude'),
          '/opt/homebrew/bin/claude',
          '/usr/local/bin/claude',
        ]),
  ]);
  if (direct) return toLaunchTarget(direct);

  const hits = locateOnPath('claude');
  for (const hit of hits) {
    if (process.platform !== 'win32' || /\.exe$/i.test(hit)) {
      return { found: true, command: hit, prefixArgs: [], resolvedPath: hit };
    }
    const js = parseNodeEntryFromCmdShim(hit);
    if (js) return { found: true, command: process.execPath, prefixArgs: [js], resolvedPath: js };
    const adjJs = path.join(path.dirname(hit), 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js');
    if (fs.existsSync(adjJs)) {
      return { found: true, command: process.execPath, prefixArgs: [adjJs], resolvedPath: adjJs };
    }
  }

  return { found: false, command: 'claude', prefixArgs: [], resolvedPath: null };
}

export function resolveCodex() {
  if (process.env.CODEX_JS && isReadableFile(process.env.CODEX_JS)) {
    return { found: true, command: process.execPath, prefixArgs: [process.env.CODEX_JS], resolvedPath: process.env.CODEX_JS };
  }
  if (process.env.CODEX_BIN && isExecutableFile(process.env.CODEX_BIN)) {
    return { found: true, command: process.env.CODEX_BIN, prefixArgs: [], resolvedPath: process.env.CODEX_BIN };
  }

  if (process.platform === 'win32') {
    const npmCodexJs = firstExisting(
      [path.join(HOME, 'AppData', 'Roaming', 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js')],
      false
    );
    if (npmCodexJs) {
      return { found: true, command: process.execPath, prefixArgs: [npmCodexJs], resolvedPath: npmCodexJs };
    }
  } else {
    const unixDirect = firstExisting([
      path.join(HOME, '.local', 'bin', 'codex'),
      '/opt/homebrew/bin/codex',
      '/usr/local/bin/codex',
    ]);
    if (unixDirect) {
      return { found: true, command: unixDirect, prefixArgs: [], resolvedPath: unixDirect };
    }
  }

  const hits = locateOnPath('codex');
  for (const hit of hits) {
    if (process.platform === 'win32') {
      const adjJs = path.join(path.dirname(hit), 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
      if (fs.existsSync(adjJs)) {
        return { found: true, command: process.execPath, prefixArgs: [adjJs], resolvedPath: adjJs };
      }
      const parsedJs = parseNodeEntryFromCmdShim(hit);
      if (parsedJs) {
        return { found: true, command: process.execPath, prefixArgs: [parsedJs], resolvedPath: parsedJs };
      }
      if (/\.exe$/i.test(hit)) {
        return { found: true, command: hit, prefixArgs: [], resolvedPath: hit };
      }
    } else {
      return { found: true, command: hit, prefixArgs: [], resolvedPath: hit };
    }
  }

  return { found: false, command: 'codex', prefixArgs: [], resolvedPath: null };
}

export function resolveAgentCli(agent) {
  if (agent === 'antigravity') return resolveAgy();
  if (agent === 'claude') return resolveClaude();
  if (agent === 'codex') return resolveCodex();
  throw new Error(`Unknown agent: ${agent}`);
}
