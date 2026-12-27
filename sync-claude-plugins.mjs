#!/usr/bin/env node
/**
 * sync-claude-plugins.mjs
 *
 * Repeatable, non-destructive bulk sync of your portable Claude Code plugin pack
 * (~/.claude/plugins/synced/<account>/) into:
 *   1. Antigravity plugin: ~/.gemini/config/plugins/claude-pack/
 *   2. Codex skills pack:  ~/.codex/skills/claude-pack/
 *
 * Never modifies or deletes any Claude Code source files.
 * Re-run anytime after adding or updating Claude Code plugins:
 *   node sync-claude-plugins.mjs
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getClaudeConfigDir, getCodexHome } from './resolve.mjs';

const HOME = os.homedir();
const SYNCED_ROOT_PARENT = path.join(getClaudeConfigDir(), 'plugins', 'synced');

const AGY_PLUGIN_NAME = 'claude-pack';
const AGY_PLUGIN_DIR = path.join(HOME, '.gemini', 'config', 'plugins', AGY_PLUGIN_NAME);
const CODEX_PACK_DIR = path.join(getCodexHome(), 'skills', 'claude-pack');

function parseSyncTargets(argv) {
  const targets = new Set(['antigravity', 'codex']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--targets' && argv[i + 1]) {
      targets.clear();
      for (const t of argv[++i].split(',')) {
        const clean = t.trim().toLowerCase();
        if (clean === 'antigravity' || clean === 'codex') targets.add(clean);
      }
    } else if (a.startsWith('--targets=')) {
      targets.clear();
      for (const t of a.slice('--targets='.length).split(',')) {
        const clean = t.trim().toLowerCase();
        if (clean === 'antigravity' || clean === 'codex') targets.add(clean);
      }
    }
  }
  return targets;
}

// Official Marketplace or Claude-runtime-only plugins to skip when syncing
const SKIP_PLUGIN_IDS = new Set([
  '8cc1afaf-f7a8-48ad-be6f-c3d096b6329e', // GitHub (native Marketplace)
  'd5615f22-570b-4276-a463-7263edeba13e', // Context7 (native Marketplace)
  'figma',                                 // Figma (native Marketplace)
  'a38fa062-ebd3-48e0-9a0a-1875a6e94ad5', // Obsidian (native Marketplace)
  'a800bba9-a6dd-4c1b-8aec-3ee7a1e798bd', // Claude Security (Claude-only)
  'a382e72d-390f-41fe-bb53-eeb7050ed284', // Claude Automation Recommender (Claude-only)
  'cdcf6ad2-2e67-408e-9c44-82185e035c63', // Claude Plugin Dev Toolkit (Claude-only)
]);

const RESERVED_AGENT_NAMES = new Set(['self', 'browser', 'research', 'image-generator']);

// Support directories inside a plugin that skills may reference via ${CLAUDE_PLUGIN_ROOT}
const SUPPORT_DIRS = ['scripts', 'docs', 'assets', 'resources', 'tools', 'examples', 'references'];

const SKIP_COPY_NAMES = new Set([
  '.git',
  'node_modules',
  '__pycache__',
  '.pytest_cache',
  '.venv',
  'venv',
]);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function findSyncedAccountDir() {
  if (!fs.existsSync(SYNCED_ROOT_PARENT)) {
    throw new Error(`Claude synced plugins directory not found: ${SYNCED_ROOT_PARENT}`);
  }
  const dirs = fs
    .readdirSync(SYNCED_ROOT_PARENT, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => path.join(SYNCED_ROOT_PARENT, e.name))
    .filter((dirPath) => {
      // Only consider populated account directories (containing at least one plugin subdir)
      try {
        return fs
          .readdirSync(dirPath, { withFileTypes: true })
          .some((sub) => sub.isDirectory() && !sub.name.startsWith('.'));
      } catch {
        return false;
      }
    });

  if (dirs.length === 0) {
    throw new Error(`No populated plugin account folders found under ${SYNCED_ROOT_PARENT}`);
  }
  // Prefer directories containing a manifest file, then most recently modified
  dirs.sort((a, b) => {
    const aHasManifest = fs.readdirSync(a).some((f) => f.startsWith('manifest'));
    const bHasManifest = fs.readdirSync(b).some((f) => f.startsWith('manifest'));
    if (aHasManifest !== bHasManifest) return bHasManifest ? 1 : -1;
    return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs;
  });
  return dirs[0];
}

function slugify(str) {
  return String(str || 'item')
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64) || 'item';
}

function readPluginName(pluginDir, fallbackName) {
  const pj = path.join(pluginDir, '.claude-plugin', 'plugin.json');
  if (fs.existsSync(pj)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(pj, 'utf8'));
      if (parsed && typeof parsed.name === 'string' && parsed.name.trim()) {
        return slugify(parsed.name);
      }
    } catch {
      // ignore malformed plugin.json
    }
  }
  return slugify(fallbackName);
}

function copyDirFiltered(src, dest, textTransform = null) {
  fs.mkdirSync(dest, { recursive: true });
  const entries = fs.readdirSync(src, { withFileTypes: true });
  const keptNames = new Set();

  for (const entry of entries) {
    if (SKIP_COPY_NAMES.has(entry.name)) continue;
    if (entry.isSymbolicLink()) continue;
    keptNames.add(entry.name);
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirFiltered(srcPath, destPath, textTransform);
    } else if (entry.isFile()) {
      if (textTransform && /\.(md|txt|json|yaml|yml|toml|py|js|mjs|ts|sh|ps1)$/i.test(entry.name)) {
        const raw = fs.readFileSync(srcPath, 'utf8');
        fs.writeFileSync(destPath, textTransform(raw, srcPath), 'utf8');
      } else {
        fs.copyFileSync(srcPath, destPath);
      }
    }
  }

  // Prune obsolete files/subdirs inside retained destinations without deleting watched roots
  for (const existing of fs.readdirSync(dest, { withFileTypes: true })) {
    if (!keptNames.has(existing.name)) {
      safeRemove(path.join(dest, existing.name));
    }
  }
}

function parseFrontmatter(md) {
  const normalized = md.replace(/^\uFEFF/, '');
  const match = normalized.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    return { hasFrontmatter: false, rawYaml: '', fields: {}, body: normalized };
  }
  const rawYaml = match[1];
  const body = match[2];
  const fields = {};
  const lines = rawYaml.split(/\r?\n/);
  let currentKey = null;
  let listMode = false;

  for (const line of lines) {
    const keyMatch = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (keyMatch && !line.startsWith(' ') && !line.startsWith('\t')) {
      currentKey = keyMatch[1];
      let val = keyMatch[2].trim();
      if (val === '' || /^[>|][+-]?\d*$/.test(val)) {
        fields[currentKey] = '';
        listMode = val === '';
      } else {
        listMode = false;
        if (val.startsWith('"') && val.endsWith('"')) {
          try {
            val = JSON.parse(val);
          } catch {
            val = val
              .slice(1, -1)
              .replace(/\\"/g, '"')
              .replace(/\\n/g, ' ')
              .replace(/\\\\/g, '\\');
          }
        } else if (val.startsWith("'") && val.endsWith("'")) {
          val = val.slice(1, -1).replace(/''/g, "'");
        }
        fields[currentKey] = val;
      }
    } else if (currentKey) {
      const trimmed = line.trim();
      if (trimmed.startsWith('- ')) {
        if (!Array.isArray(fields[currentKey])) fields[currentKey] = [];
        fields[currentKey].push(trimmed.slice(2).trim().replace(/^["']|["']$/g, ''));
      } else if (trimmed && !listMode && typeof fields[currentKey] === 'string') {
        fields[currentKey] = `${fields[currentKey]} ${trimmed}`.trim();
      } else if (trimmed && listMode && typeof fields[currentKey] === 'string') {
        fields[currentKey] = `${fields[currentKey]} ${trimmed}`.trim();
      }
    }
  }

  return { hasFrontmatter: true, rawYaml, fields, body };
}

function yamlQuote(str) {
  const clean = String(str || '').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
  return JSON.stringify(clean);
}

function extractFallbackDescription(body, fallbackLabel) {
  const lines = body
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#') && !l.startsWith('```') && !l.startsWith('---'));
  const first = lines[0] || `Skill migrated from ${fallbackLabel}.`;
  return first.length > 240 ? `${first.slice(0, 237)}...` : first;
}

function rewritePluginPaths(text, vendorDir, vendorPathPosix) {
  let out = text
    .replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, vendorPathPosix)
    .replace(/\$CLAUDE_PLUGIN_ROOT\b/g, vendorPathPosix);

  // Rewrite relative ../../<supportDir>/... links from skills/<skill>/SKILL.md
  // so they point to the copied vendor/<plugin>/<supportDir>/... location.
  out = out.replace(
    /\.\.\/\.\.\/(scripts|docs|assets|resources|tools|examples|references)\//g,
    (match, dirName) => {
      if (vendorDir && fs.existsSync(path.join(vendorDir, dirName))) {
        return `${vendorPathPosix}/${dirName}/`;
      }
      return match;
    }
  );

  return out;
}

function normalizeSkillMd(rawContent, folderName, pluginSlug, vendorDir, vendorPathPosix) {
  const rewritten = rewritePluginPaths(rawContent, vendorDir, vendorPathPosix);
  const { fields, body } = parseFrontmatter(rewritten);
  const desc =
    (typeof fields.description === 'string' && fields.description.trim()) ||
    extractFallbackDescription(body, pluginSlug);

  return `---\nname: ${folderName}\ndescription: ${yamlQuote(desc)}\n---\n\n${body.trimStart()}`;
}

function mapClaudeToolsToAntigravity(rawTools) {
  const defaultAll = ['read_file', 'edit_file', 'write_file', 'run_command', 'manage_task', 'search_web'];
  if (!rawTools) return defaultAll;

  const list = Array.isArray(rawTools)
    ? rawTools.map((s) => String(s).replace(/^[\s["']+|[\s\]"']+$/g, '')).filter(Boolean)
    : String(rawTools)
        .replace(/^\[|\]$/g, '')
        .split(',')
        .map((s) => s.replace(/^[\s["']+|[\s\]"']+$/g, ''))
        .filter(Boolean);

  if (list.length === 0) return defaultAll;

  const mapped = new Set();
  for (const t of list) {
    const low = t.toLowerCase();
    if (['read', 'glob', 'grep', 'ls'].includes(low)) mapped.add('read_file');
    else if (['edit', 'multiedit', 'notebookedit'].includes(low)) mapped.add('edit_file');
    else if (low === 'write') mapped.add('write_file');
    else if (low === 'bash') {
      mapped.add('run_command');
      mapped.add('manage_task');
    } else if (['websearch', 'webfetch'].includes(low)) mapped.add('search_web');
  }

  // Least-privilege fallback when tools were explicitly restricted but none mapped
  return mapped.size > 0 ? Array.from(mapped) : ['read_file'];
}

function normalizeAgentMd(rawContent, agentName, pluginSlug, vendorDir, vendorPathPosix) {
  const rewritten = rewritePluginPaths(rawContent, vendorDir, vendorPathPosix);
  const { fields, body } = parseFrontmatter(rewritten);
  const desc =
    (typeof fields.description === 'string' && fields.description.trim()) ||
    extractFallbackDescription(body, pluginSlug);
  const tools = mapClaudeToolsToAntigravity(fields.tools);
  const linkedSkills = Array.isArray(fields.skills) ? fields.skills : [];

  const skillsHint =
    linkedSkills.length > 0
      ? `> Relevant skills for this subagent: ${linkedSkills.join(', ')}\n\n`
      : '';

  return [
    '---',
    `name: ${agentName}`,
    `description: ${yamlQuote(desc)}`,
    'subagent: true',
    'mainAgent: false',
    `tools: [${tools.join(', ')}]`,
    '---',
    '',
    `${skillsHint}${body.trimStart()}`,
  ].join('\n');
}

function discoverSkillDirs(skillsRoot) {
  const results = [];
  if (!fs.existsSync(skillsRoot)) return results;

  function walk(dir, depth) {
    if (depth > 4) return;
    if (fs.existsSync(path.join(dir, 'SKILL.md'))) {
      results.push(dir);
      return;
    }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.isSymbolicLink() && !SKIP_COPY_NAMES.has(entry.name)) {
        walk(path.join(dir, entry.name), depth + 1);
      }
    }
  }

  walk(skillsRoot, 0);
  return results;
}

// ---------------------------------------------------------------------------
// Main Sync Routine
// ---------------------------------------------------------------------------

function safeRemove(targetPath) {
  let lstat;
  try {
    lstat = fs.lstatSync(targetPath);
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }

  // Never follow or recurse into symbolic links or junctions
  if (lstat.isSymbolicLink()) {
    fs.unlinkSync(targetPath);
    return;
  }

  try {
    fs.rmSync(targetPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (err) {
    // On Windows, watched parent directories can return EPERM/EBUSY; prune inside real directories only
    if ((err.code === 'EPERM' || err.code === 'EBUSY') && lstat.isDirectory()) {
      for (const entry of fs.readdirSync(targetPath)) {
        safeRemove(path.join(targetPath, entry));
      }
      return;
    }
    throw err;
  }
}

function pruneStaleDirs(parentDir, keepNames) {
  if (!fs.existsSync(parentDir)) return;
  for (const entry of fs.readdirSync(parentDir, { withFileTypes: true })) {
    if (entry.name.startsWith('_')) continue;
    if (!keepNames.has(entry.name)) {
      safeRemove(path.join(parentDir, entry.name));
    }
  }
}

function syncAll(targets = new Set(['antigravity', 'codex'])) {
  const syncAgy = targets.has('antigravity');
  const syncCodex = targets.has('codex');
  const syncedAccountDir = findSyncedAccountDir();
  const pluginEntries = fs
    .readdirSync(syncedAccountDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.isSymbolicLink() && !e.name.startsWith('.'))
    .sort((a, b) => a.name.localeCompare(b.name));

  // Ensure destination directories exist without deleting watched root folders on Windows
  if (syncAgy) {
    fs.mkdirSync(path.join(AGY_PLUGIN_DIR, 'skills'), { recursive: true });
    fs.mkdirSync(path.join(AGY_PLUGIN_DIR, 'agents'), { recursive: true });
    fs.mkdirSync(path.join(AGY_PLUGIN_DIR, 'vendor'), { recursive: true });
  }
  if (syncCodex) {
    fs.mkdirSync(path.join(CODEX_PACK_DIR, '_vendor'), { recursive: true });
  }

  const usedSkillNames = new Set();
  const usedAgentNames = new Set();

  const summary = {
    sourceDir: syncedAccountDir,
    syncedPlugins: [],
    skippedPlugins: [],
    totalSkills: 0,
    totalAgents: 0,
    renamedCollisions: [],
  };

  for (const entry of pluginEntries) {
    if (SKIP_PLUGIN_IDS.has(entry.name)) {
      summary.skippedPlugins.push(entry.name);
      continue;
    }

    const pluginSrcDir = path.join(syncedAccountDir, entry.name);
    const pluginSlug = readPluginName(pluginSrcDir, entry.name);

    const agyVendorDir = path.join(AGY_PLUGIN_DIR, 'vendor', pluginSlug);
    const codexVendorDir = path.join(CODEX_PACK_DIR, '_vendor', pluginSlug);
    const agyVendorPosix = agyVendorDir.replace(/\\/g, '/');
    const codexVendorPosix = codexVendorDir.replace(/\\/g, '/');

    let copiedSupportDirs = 0;
    for (const sup of SUPPORT_DIRS) {
      const supSrc = path.join(pluginSrcDir, sup);
      if (fs.existsSync(supSrc) && fs.statSync(supSrc).isDirectory()) {
        if (syncAgy) {
          copyDirFiltered(supSrc, path.join(agyVendorDir, sup), (t) => rewritePluginPaths(t, null, agyVendorPosix));
        }
        if (syncCodex) {
          copyDirFiltered(supSrc, path.join(codexVendorDir, sup), (t) => rewritePluginPaths(t, null, codexVendorPosix));
        }
        copiedSupportDirs++;
      }
    }

    // 1. Skills
    const skillDirs = discoverSkillDirs(path.join(pluginSrcDir, 'skills'));
    let pluginSkillCount = 0;

    for (const skillSrcDir of skillDirs) {
      const rawFolder = slugify(path.basename(skillSrcDir));
      let skillName = rawFolder;
      if (usedSkillNames.has(skillName)) {
        skillName = slugify(`${pluginSlug}-${rawFolder}`);
        summary.renamedCollisions.push(`${rawFolder} -> ${skillName} (${pluginSlug})`);
      }
      while (usedSkillNames.has(skillName)) {
        skillName = `${skillName}-2`;
      }
      usedSkillNames.add(skillName);

      const agySkillDest = path.join(AGY_PLUGIN_DIR, 'skills', skillName);
      const codexSkillDest = path.join(CODEX_PACK_DIR, skillName);

      // Copy whole skill folder (preserving scripts/references inside the skill)
      const rawSkillMd = fs.readFileSync(path.join(skillSrcDir, 'SKILL.md'), 'utf8');
      if (syncAgy) {
        copyDirFiltered(skillSrcDir, agySkillDest, (t) => rewritePluginPaths(t, agyVendorDir, agyVendorPosix));
        fs.writeFileSync(
          path.join(agySkillDest, 'SKILL.md'),
          normalizeSkillMd(rawSkillMd, skillName, pluginSlug, agyVendorDir, agyVendorPosix),
          'utf8'
        );
      }
      if (syncCodex) {
        copyDirFiltered(skillSrcDir, codexSkillDest, (t) => rewritePluginPaths(t, codexVendorDir, codexVendorPosix));
        fs.writeFileSync(
          path.join(codexSkillDest, 'SKILL.md'),
          normalizeSkillMd(rawSkillMd, skillName, pluginSlug, codexVendorDir, codexVendorPosix),
          'utf8'
        );
      }

      pluginSkillCount++;
      summary.totalSkills++;
    }

    // 2. Subagents (for Antigravity)
    const agentsDir = path.join(pluginSrcDir, 'agents');
    let pluginAgentCount = 0;
    if (syncAgy && fs.existsSync(agentsDir)) {
      const agentFiles = fs
        .readdirSync(agentsDir, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.endsWith('.md'))
        .sort((a, b) => a.name.localeCompare(b.name));

      for (const af of agentFiles) {
        const rawAgentMd = fs.readFileSync(path.join(agentsDir, af.name), 'utf8');
        const { fields } = parseFrontmatter(rawAgentMd);
        let agentName = slugify(fields.name || path.basename(af.name, '.md'));
        if (RESERVED_AGENT_NAMES.has(agentName)) {
          agentName = `claude-${agentName}`;
        }
        if (usedAgentNames.has(agentName)) {
          agentName = slugify(`${pluginSlug}-${agentName}`);
        }
        usedAgentNames.add(agentName);

        const normalized = normalizeAgentMd(rawAgentMd, agentName, pluginSlug, agyVendorDir, agyVendorPosix);
        fs.writeFileSync(path.join(AGY_PLUGIN_DIR, 'agents', `${agentName}.md`), normalized, 'utf8');
        pluginAgentCount++;
        summary.totalAgents++;
      }
    }

    summary.syncedPlugins.push({
      name: pluginSlug,
      skills: pluginSkillCount,
      agents: pluginAgentCount,
      supportDirs: copiedSupportDirs,
    });
  }

  // Guard against wiping valid synced packs if source yielded zero skills
  if (summary.totalSkills === 0) {
    throw new Error(
      `Aborting prune: discovered 0 portable skills in ${syncedAccountDir}. Existing synced files were left untouched.`
    );
  }

  // Prune any stale skills/agents/vendors from prior runs without deleting watched root dirs
  const usedAgentFiles = new Set([...usedAgentNames].map((n) => `${n}.md`));
  const usedPluginSlugs = new Set(summary.syncedPlugins.map((p) => p.name));
  if (syncAgy) {
    pruneStaleDirs(path.join(AGY_PLUGIN_DIR, 'skills'), usedSkillNames);
    pruneStaleDirs(path.join(AGY_PLUGIN_DIR, 'agents'), usedAgentFiles);
    pruneStaleDirs(path.join(AGY_PLUGIN_DIR, 'vendor'), usedPluginSlugs);

    const pluginManifest = {
      name: AGY_PLUGIN_NAME,
      displayName: 'Claude Plugin Pack',
      version: '1.1.0',
      description: `Skills and subagents synced from ${summary.syncedPlugins.length} portable Claude Code plugins (${summary.syncedPlugins.map((p) => p.name).join(', ')}).`,
    };
    fs.writeFileSync(
      path.join(AGY_PLUGIN_DIR, 'plugin.json'),
      `${JSON.stringify(pluginManifest, null, 2)}\n`,
      'utf8'
    );
  }
  if (syncCodex) {
    pruneStaleDirs(CODEX_PACK_DIR, usedSkillNames);
    pruneStaleDirs(path.join(CODEX_PACK_DIR, '_vendor'), usedPluginSlugs);
  }

  console.log(JSON.stringify({ ...summary, targets: [...targets] }, null, 2));
}

syncAll(parseSyncTargets(process.argv.slice(2)));
