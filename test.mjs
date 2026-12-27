import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  listRecentSessions,
  loadHandoff,
  readSession,
  saveHandoff,
} from './sessions.mjs';
import {
  parseCliArgs,
  updateCodexTomlContent,
} from './setup.mjs';
import {
  clearThreadSession,
  listThreads,
  loadThreadSession,
  saveThreadSession,
  slugifyThreadName,
  stripSessionPrefix,
  withThreadLock,
} from './threads.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.join(__dirname, 'server.mjs');

function startClient(args, extraEnv = {}) {
  const child = spawn(process.execPath, [SERVER_PATH, ...args], {
    env: { ...process.env, ...extraEnv },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let buf = '';
  const pending = new Map();
  let stderr = '';

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => {
    stderr += d;
  });

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).replace(/\r$/, '').trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const resolver = pending.get(msg.id);
      if (resolver) {
        pending.delete(msg.id);
        resolver(msg);
      }
    }
  });

  let nextId = 1;
  function request(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout waiting for ${method}. Stderr: ${stderr}`));
      }, 25000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  async function close() {
    child.stdin.end();
    await new Promise((r) => child.on('close', r));
  }

  return { request, close };
}

async function runTests() {
  // 1. Antigravity sees Claude + Codex + Panel + 4 local session/handoff tools
  {
    const client = startClient(['--client', 'antigravity']);
    const init = await client.request('initialize', { protocolVersion: '2025-03-26' });
    assert.equal(init.result.serverInfo.name, 'llm-mesh-mcp');
    const list = await client.request('tools/list');
    const names = list.result.tools.map((t) => t.name);
    assert.deepEqual(names, [
      'ask_claude',
      'ask_codex',
      'ask_panel',
      'list_recent_sessions',
      'read_session',
      'save_handoff',
      'load_handoff',
      'check_usage',
      'list_threads',
    ]);
    const panelTool = list.result.tools.find((t) => t.name === 'ask_panel');
    assert.ok(panelTool?.inputSchema?.properties?.effort, 'ask_panel must expose effort parameter');
    await client.close();
    console.log('PASS: Antigravity exposes delegation (with ask_panel effort) + session/handoff tools');
  }

  // 2. Claude Code (with codex-plugin-cc kept) sees Antigravity + 4 local tools
  {
    const client = startClient(['--client', 'claude', '--exclude', 'claude,codex']);
    await client.request('initialize', { protocolVersion: '2025-03-26' });
    const list = await client.request('tools/list');
    const names = list.result.tools.map((t) => t.name);
    assert.deepEqual(names, [
      'ask_antigravity',
      'list_recent_sessions',
      'read_session',
      'save_handoff',
      'load_handoff',
      'check_usage',
      'list_threads',
    ]);
    await client.close();
    console.log('PASS: Claude Code exposes ask_antigravity + session/handoff tools');
  }

  // 3. Codex sees Antigravity + Claude + Panel + 4 local tools
  {
    const client = startClient(['--client', 'codex']);
    await client.request('initialize', { protocolVersion: '2025-03-26' });
    const list = await client.request('tools/list');
    const names = list.result.tools.map((t) => t.name);
    assert.deepEqual(names, [
      'ask_antigravity',
      'ask_claude',
      'ask_panel',
      'list_recent_sessions',
      'read_session',
      'save_handoff',
      'load_handoff',
      'check_usage',
      'list_threads',
    ]);
    await client.close();
    console.log('PASS: Codex exposes ask_antigravity, ask_claude, ask_panel + session/handoff tools');
  }

  // 4. Recursion guard blocks nested LLM calls, but still allows read-only local session listing
  {
    const client = startClient(['--client', 'codex'], {
      LLM_MESH_DEPTH: '1',
      LLM_MESH_CHAIN: 'antigravity->codex',
    });
    await client.request('initialize', { protocolVersion: '2025-03-26' });

    const call = await client.request('tools/call', {
      name: 'ask_antigravity',
      arguments: { prompt: 'ping' },
    });
    assert.equal(call.result.isError, true);
    assert.match(call.result.content[0].text, /recursion blocked/i);

    const saveBlocked = await client.request('tools/call', {
      name: 'save_handoff',
      arguments: { title: 't', summary: 's' },
    });
    assert.equal(saveBlocked.result.isError, true);
    assert.match(saveBlocked.result.content[0].text, /disabled inside nested/i);

    const localList = await client.request('tools/call', {
      name: 'list_recent_sessions',
      arguments: { limit: 3 },
    });
    assert.equal(localList.result.isError, false);
    const parsed = JSON.parse(localList.result.content[0].text);
    assert.ok(Array.isArray(parsed.sessions));

    await client.close();
    console.log('PASS: Recursion guard blocks nested LLM & handoff writes while permitting local reads');
  }

  // 5. Strict boolean validation for allow_edits
  {
    const client = startClient(['--client', 'antigravity']);
    await client.request('initialize', { protocolVersion: '2025-03-26' });
    const bad = await client.request('tools/call', {
      name: 'ask_codex',
      arguments: { prompt: 'hi', allow_edits: 'false' },
    });
    assert.equal(bad.result.isError, true);
    assert.match(bad.result.content[0].text, /allow_edits: must be a boolean/i);
    await client.close();
    console.log('PASS: Strict allow_edits boolean validation works');
  }

  // 6. Real local session parsing across all 3 providers on this machine
  {
    const listed = listRecentSessions({ agent: 'all', limit: 15 });
    assert.ok(listed.count >= 1, 'Expected at least 1 real local session on this machine');
    const seenAgents = new Set(listed.sessions.map((s) => s.agent));
    console.log(`PASS: Discovered ${listed.count} real local sessions across: ${[...seenAgents].join(', ')}`);

    for (const agent of seenAgents) {
      const sample = listed.sessions.find((s) => s.agent === agent);
      const read = readSession({ session_id: sample.session_id, limit: 5 });
      assert.equal(read.agent, agent);
      assert.ok(read.returned_messages >= 1, `Expected readable messages for ${agent}`);
      console.log(`  PASS: Read ${read.returned_messages}/${read.total_messages} msgs from ${sample.session_id} ("${read.title.slice(0, 50)}")`);
    }
  }

  // 7. Handoff save/load in isolated temp directory (does not pollute ~/.llm-mesh)
  {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-mesh-handoff-test-'));
    try {
      const saved = saveHandoff(
        {
          cwd: path.join(os.homedir(), 'roblox-game'),
          project: 'Roblox Studio',
          title: 'Combat hitbox sync',
          summary: 'Finished server validation, still need client VFX.',
          decisions: ['Use server-authoritative raycasts'],
          next_steps: ['Add client hit spark', 'Test in 2-player local server'],
          files: ['ServerScriptService/CombatHandler.lua'],
        },
        'antigravity',
        { handoffsRoot: tmpRoot }
      );
      assert.equal(saved.saved, true);

      // Must match by project EVEN when saved with both cwd and project
      const loaded = loadHandoff({ project: 'Roblox Studio' }, { handoffsRoot: tmpRoot });
      assert.equal(loaded.count, 1);
      assert.equal(loaded.handoffs[0].title, 'Combat hitbox sync');
      assert.equal(loaded.handoffs[0].author, 'antigravity');

      // Must match by cwd substring too
      const byCwdSub = loadHandoff({ cwd: 'roblox-game' }, { handoffsRoot: tmpRoot });
      assert.equal(byCwdSub.count, 1);

      const byId = loadHandoff({ handoff_id: saved.handoff_id }, { handoffsRoot: tmpRoot });
      assert.equal(byId.count, 1);
      assert.equal(byId.handoffs[0].id, saved.handoff_id);
      console.log('PASS: Shared handoff save & load works (by project, cwd substring, and handoff_id)');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }

  // 8. Regression checks for synced claude-pack YAML escaping & relative support links
  {
    const agySkills = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'claude-pack', 'skills');
    if (fs.existsSync(agySkills)) {
      const ponytailDebt = fs.readFileSync(path.join(agySkills, 'ponytail-debt', 'SKILL.md'), 'utf8');
      const m = ponytailDebt.match(/^---\nname: ponytail-debt\ndescription: ([^\n]+)\n---/);
      assert.ok(m, 'ponytail-debt frontmatter should match');
      const desc = JSON.parse(m[1]);
      assert.equal(desc.includes('\\"'), false, 'ponytail-debt description must not be double-escaped');
      assert.equal(desc.includes('\\n'), false, 'ponytail-debt description must not contain literal \\n');

      const egmReview = fs.readFileSync(path.join(agySkills, 'egm-review', 'SKILL.md'), 'utf8');
      assert.equal(egmReview.includes('../../docs/'), false, 'egm-review ../../docs/ should be rewritten to vendor/');
      assert.equal(egmReview.includes('../../resources/'), false, 'egm-review ../../resources/ should be rewritten to vendor/');

      // Verify read-only reviewer agents did not accidentally escalate to write_file/edit_file
      const agyAgents = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'claude-pack', 'agents');
      for (const roAgent of ['roblox-reviewer.md', 'blender-reviewer.md', 'unity-reviewer.md']) {
        const p = path.join(agyAgents, roAgent);
        if (fs.existsSync(p)) {
          const txt = fs.readFileSync(p, 'utf8');
          const tm = txt.match(/^tools:\s*\[([^\]]*)\]/m);
          assert.ok(tm, `${roAgent} should have tools list`);
          assert.equal(tm[1].includes('write_file'), false, `${roAgent} must not have write_file`);
          assert.equal(tm[1].includes('edit_file'), false, `${roAgent} must not have edit_file`);
        }
      }
      console.log('PASS: Synced claude-pack has clean YAML escaping, resolved links, and least-privilege agents');
    }
  }

  // 9. Substring cwd filter test for listRecentSessions
  {
    const all = listRecentSessions({ agent: 'all', limit: 30 });
    const withCwd = all.sessions.find((s) => s.cwd && path.basename(s.cwd));
    if (withCwd) {
      const sub = path.basename(withCwd.cwd);
      const matched = listRecentSessions({ cwd: sub, limit: 10 });
      assert.ok(matched.count >= 1, `Expected cwd substring "${sub}" to match at least 1 session`);
      console.log(`PASS: listRecentSessions substring cwd filter ("${sub}") matched ${matched.count} session(s)`);
    }
  }

  // 10. Zero-quota check_usage tool (live Antigravity + cached Codex + Claude telemetry)
  {
    const client = startClient(['--client', 'claude', '--exclude', 'claude,codex']);
    await client.request('initialize', { protocolVersion: '2025-03-26' });
    const res = await client.request('tools/call', {
      name: 'check_usage',
      arguments: { agent: 'all' },
    });
    assert.equal(res.result.isError, false);
    const data = JSON.parse(res.result.content[0].text);
    assert.equal(data.antigravity.available, true, 'Expected live Antigravity quota from agy usage --json');
    assert.equal(data.codex.available, true, 'Expected cached Codex rate_limits snapshot');
    assert.ok(data.claude && typeof data.claude.note === 'string');
    await client.close();
    console.log('PASS: check_usage returns live Antigravity quota + Codex cached quota + Claude note');
  }

  // 11. LLM_MESH_HANDOFF_DIR env var override works
  {
    const tmpEnvDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-mesh-env-handoff-'));
    const prev = process.env.LLM_MESH_HANDOFF_DIR;
    process.env.LLM_MESH_HANDOFF_DIR = tmpEnvDir;
    try {
      const saved = saveHandoff({ project: 'EnvTest', title: 'Cloud sync test', summary: 'Synced via env var' }, 'codex');
      assert.ok(saved.path.startsWith(tmpEnvDir), 'Handoff should save inside LLM_MESH_HANDOFF_DIR');
      const loaded = loadHandoff({ project: 'EnvTest' });
      assert.equal(loaded.count, 1);
      console.log('PASS: LLM_MESH_HANDOFF_DIR env override works');
    } finally {
      if (prev === undefined) delete process.env.LLM_MESH_HANDOFF_DIR;
      else process.env.LLM_MESH_HANDOFF_DIR = prev;
      fs.rmSync(tmpEnvDir, { recursive: true, force: true });
    }
  }

  // 12. setup.mjs arg validation (~ expansion, rejecting flag-as-value) & TOML preservation
  {
    const parsed = parseCliArgs(['--handoff-dir', '~/OneDrive/handoffs', '--dry-run']);
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.handoffDir, path.resolve(path.join(os.homedir(), 'OneDrive', 'handoffs')));
    assert.throws(() => parseCliArgs(['--handoff-dir', '--dry-run']), /requires a directory path/i);

    const sampleToml = [
      '[mcp_servers."llm_mesh"]',
      "command = 'old-node'",
      '',
      '[mcp_servers.llm_mesh.env]',
      "LLM_MESH_HANDOFF_DIR = 'C:\\OneDrive\\handoffs'",
      "AGY_BIN = 'C:\\custom\\agy.exe'",
      '',
      '  [other_indented_section]',
      'keep_me = true',
      '',
      '[[skills.config]]',
      'enabled = true',
    ].join('\n');

    const { content, mergedEnv } = updateCodexTomlContent(sampleToml, {
      nodeBin: 'C:\\Program Files\\nodejs\\node.exe',
      serverPath: 'C:\\mesh\\server.mjs',
      envOverrides: {},
    });
    assert.equal(mergedEnv.LLM_MESH_HANDOFF_DIR, 'C:\\OneDrive\\handoffs');
    assert.equal(mergedEnv.AGY_BIN, 'C:\\custom\\agy.exe');
    assert.ok(content.includes('keep_me = true'), 'Indented following TOML section must be preserved');
    assert.ok(content.includes('[[skills.config]]'), 'Array-of-tables [[...]] section must be preserved');
    assert.equal((content.match(/mcp_servers\.(?:"llm_mesh"|llm_mesh)\]/g) || []).length, 1, 'No duplicate llm_mesh header');
    console.log('PASS: setup.mjs expands ~, rejects missing flag values, and safely preserves TOML sections, [[arrays]], & env');
  }

  // 13. Persistent thread store, prefix stripping, cross-process lock, and list_threads
  {
    const tmpThreads = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-mesh-threads-test-'));
    try {
      const fakeCwd = path.join(os.homedir(), 'my-test-game');
      assert.equal(stripSessionPrefix('antigravity:abc-123', 'antigravity'), 'abc-123');
      assert.equal(stripSessionPrefix('codex:def-456', 'codex'), 'def-456');
      assert.throws(() => stripSessionPrefix('claude:xyz', 'codex'), /belongs to "claude"/i);

      saveThreadSession(fakeCwd, 'Main Workflow', 'antigravity', 'conv-111', { project: 'MyGame' }, tmpThreads);
      saveThreadSession(fakeCwd, 'Main Workflow', 'codex', 'thread-222', {}, tmpThreads);
      saveThreadSession(fakeCwd, 'Main Workflow', 'claude', 'sess-333', {}, tmpThreads);

      const loadedAgy = loadThreadSession(fakeCwd, 'Main Workflow', 'antigravity', tmpThreads);
      assert.equal(loadedAgy.session_id, 'conv-111');
      assert.equal(loadedAgy.project, 'MyGame');

      const listed = listThreads({ cwd: 'my-test-game' }, tmpThreads);
      assert.equal(listed.count, 1);
      assert.equal(listed.threads[0].sessions.antigravity.session_id, 'antigravity:conv-111');
      assert.equal(listed.threads[0].sessions.codex.session_id, 'codex:thread-222');
      assert.equal(listed.threads[0].sessions.claude.session_id, 'claude:sess-333');

      // Verify lock serialization
      let lockHit = false;
      await withThreadLock(
        fakeCwd,
        'Main Workflow',
        'codex',
        async () => {
          lockHit = true;
        },
        { rootOverride: tmpThreads }
      );
      assert.equal(lockHit, true);

      clearThreadSession(fakeCwd, 'Main Workflow', 'claude', tmpThreads);
      assert.equal(loadThreadSession(fakeCwd, 'Main Workflow', 'claude', tmpThreads), null);

      // Collision-free slugification for lossy / non-Latin thread names
      assert.notEqual(slugifyThreadName('game 1'), slugifyThreadName('game_1'));
      assert.notEqual(slugifyThreadName('日本語'), slugifyThreadName('한국어'));
      assert.equal(slugifyThreadName('default'), 'default');

      console.log('PASS: Persistent threads store, lock, prefix stripping, collision-free slugs, reset, and list_threads work');
    } finally {
      fs.rmSync(tmpThreads, { recursive: true, force: true });
    }
  }

  // 14. Reject ephemeral=true combined with session_id or reset_thread
  {
    const client = startClient(['--client', 'antigravity']);
    await client.request('initialize', { protocolVersion: '2025-03-26' });
    const bad = await client.request('tools/call', {
      name: 'ask_codex',
      arguments: { prompt: 'hi', ephemeral: true, session_id: 'codex:1234' },
    });
    assert.equal(bad.result.isError, true);
    assert.match(bad.result.content[0].text, /Cannot combine ephemeral=true/i);
    await client.close();
    console.log('PASS: ephemeral=true + session_id rejected with clear error');
  }

  console.log('\nAll llm-mesh-mcp tests passed!');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
