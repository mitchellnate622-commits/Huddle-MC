import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getClaudeCachedUsage,
  getCodexCachedUsage,
  listRecentSessions,
  loadHandoff,
  readSession,
  saveHandoff,
} from './sessions.mjs';
import {
  buildClientArgs,
  parseCliArgs,
  selectAgents,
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
const RUN_LIVE = process.argv.includes('--live');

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

  function notify(method, params = {}) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  async function close() {
    child.stdin.end();
    await new Promise((r) => child.on('close', r));
  }

  return { request, notify, close };
}

function buildSyntheticSessionFixtures() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-mesh-fixtures-'));
  const agyRoot = path.join(root, 'agy-brain');
  const claudeRoot = path.join(root, 'claude-projects');
  const codexRoot = path.join(root, 'codex-sessions');
  const handoffsRoot = path.join(root, 'handoffs');

  // 1. Antigravity fixture
  const agyLogDir = path.join(agyRoot, 'conv-agy-1', '.system_generated', 'logs');
  fs.mkdirSync(agyLogDir, { recursive: true });
  fs.writeFileSync(
    path.join(agyLogDir, 'transcript.jsonl'),
    [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-12-26T10:00:00Z',
        content: '<USER_REQUEST>\nHelp me debug my Unity game\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-26T10:00:05Z',
        content: 'Sure, inspecting your Unity project now.',
        tool_calls: [{ name: 'read_file', args: { Path: '"C:\\\\projects\\\\my-unity-game\\\\Player.cs"' } }],
      }),
    ].join('\n') + '\n',
    'utf8'
  );

  // 2. Claude Code fixture (including api-request-blob, task-notification, and cost-state)
  const claudeProjDir = path.join(claudeRoot, 'my-unity-game');
  fs.mkdirSync(claudeProjDir, { recursive: true });
  fs.writeFileSync(
    path.join(claudeProjDir, 'sess-claude-1.jsonl'),
    [
      JSON.stringify({ type: 'api-request-blob', message: { role: 'user', content: 'huge blob' } }),
      JSON.stringify({
        type: 'user',
        timestamp: '2026-12-26T11:00:00Z',
        cwd: 'C:\\projects\\my-unity-game',
        message: { role: 'user', content: '<task-notification>background done</task-notification>' },
      }),
      JSON.stringify({
        type: 'user',
        timestamp: '2026-12-26T11:01:00Z',
        cwd: 'C:\\projects\\my-unity-game',
        message: { role: 'user', content: 'Fix the jump physics bug' },
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-26T11:01:10Z',
        cwd: 'C:\\projects\\my-unity-game',
        message: { role: 'assistant', content: [{ type: 'text', text: 'I fixed coyote time in Player.cs.' }] },
      }),
      JSON.stringify({
        type: 'cost-state',
        startTime: Date.parse('2026-12-26T11:00:00Z'),
        totalDuration: 60000,
        totalCostUSD: 0.42,
        modelUsage: { 'claude-opus-5-6': { costUSD: 0.42 } },
      }),
    ].join('\n') + '\n',
    'utf8'
  );

  // 3. Codex fixture (with rate_limits snapshot)
  const codexDateDir = path.join(codexRoot, '2026', '12', '26');
  fs.mkdirSync(codexDateDir, { recursive: true });
  const futureResetSec = Math.floor(Date.now() / 1000) + 3600;
  const pastResetSec = Math.floor(Date.now() / 1000) - 3600;
  fs.writeFileSync(
    path.join(codexDateDir, 'rollout-2026-12-26T12-00-00-11111111-2222-3333-4444-555555555555.jsonl'),
    [
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-12-26T12:00:00Z',
        payload: { cwd: 'C:\\projects\\my-unity-game' },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-26T12:00:01Z',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Review Player.cs for physics jitter' }],
        },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-26T12:00:05Z',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Move velocity updates into FixedUpdate.' }],
        },
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-26T12:00:06Z',
        payload: {
          type: 'token_count',
          rate_limits: {
            plan_type: 'plus',
            primary: { used_percent: 40, window_minutes: 300, resets_at: futureResetSec },
            secondary: { used_percent: 25, window_minutes: 10080, resets_at: pastResetSec },
          },
        },
      }),
    ].join('\n') + '\n',
    'utf8'
  );

  return {
    root,
    roots: {
      antigravityRoot: agyRoot,
      claudeRoot,
      codexRoot,
      handoffsRoot,
    },
  };
}

async function runTests() {
  const localTools = [
    'list_recent_sessions',
    'read_session',
    'save_handoff',
    'load_handoff',
    'check_usage',
    'list_threads',
  ];

  // 1. All 4 subscription combos: 3-of-3 and every 2-of-3 pairing
  {
    // 3-of-3: Antigravity
    const c1 = startClient(['--client', 'antigravity']);
    const init = await c1.request('initialize', { protocolVersion: '2025-03-26' });
    assert.equal(init.result.serverInfo.name, 'huddle-mc');
    const l1 = await c1.request('tools/list');
    assert.deepEqual(
      l1.result.tools.map((t) => t.name),
      ['ask_claude', 'ask_codex', 'ask_panel', ...localTools]
    );
    const panelTool = l1.result.tools.find((t) => t.name === 'ask_panel');
    assert.ok(panelTool?.inputSchema?.properties?.effort, 'ask_panel must expose effort');
    await c1.close();

    // 2-of-3: Antigravity + Claude only (no Codex)
    const c2 = startClient(['--client', 'claude', '--exclude', 'claude,codex']);
    await c2.request('initialize', { protocolVersion: '2025-03-26' });
    const l2 = await c2.request('tools/list');
    assert.deepEqual(
      l2.result.tools.map((t) => t.name),
      ['ask_antigravity', ...localTools]
    );
    await c2.close();

    // 2-of-3: Claude + Codex only (no Antigravity)
    const c3 = startClient(['--client', 'codex', '--exclude', 'codex,antigravity']);
    await c3.request('initialize', { protocolVersion: '2025-03-26' });
    const l3 = await c3.request('tools/list');
    assert.deepEqual(
      l3.result.tools.map((t) => t.name),
      ['ask_claude', ...localTools]
    );
    await c3.close();

    // 2-of-3: Antigravity + Codex only (no Claude)
    const c4 = startClient(['--client', 'antigravity', '--exclude', 'antigravity,claude']);
    await c4.request('initialize', { protocolVersion: '2025-03-26' });
    const l4 = await c4.request('tools/list');
    assert.deepEqual(
      l4.result.tools.map((t) => t.name),
      ['ask_codex', ...localTools]
    );
    await c4.close();

    console.log('PASS: All 3-of-3 and 2-of-3 client tool lists & ask_panel effort schema work');
  }

  // 2. Recursion guard blocks nested LLM calls & handoff writes, permits local reads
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
      name: 'list_threads',
      arguments: {},
    });
    assert.equal(localList.result.isError, false);
    await client.close();
    console.log('PASS: Recursion guard blocks nested LLM & handoff writes while permitting local reads');
  }

  // 3. Strict validation: allow_edits boolean & ephemeral+session_id rejection
  {
    const client = startClient(['--client', 'antigravity']);
    await client.request('initialize', { protocolVersion: '2025-03-26' });
    const badBool = await client.request('tools/call', {
      name: 'ask_codex',
      arguments: { prompt: 'hi', allow_edits: 'false' },
    });
    assert.equal(badBool.result.isError, true);
    assert.match(badBool.result.content[0].text, /allow_edits: must be a boolean/i);

    const badCombo = await client.request('tools/call', {
      name: 'ask_codex',
      arguments: { prompt: 'hi', ephemeral: true, session_id: 'codex:1234' },
    });
    assert.equal(badCombo.result.isError, true);
    assert.match(badCombo.result.content[0].text, /Cannot combine ephemeral=true/i);
    await client.close();
    console.log('PASS: Strict allow_edits & ephemeral+session_id validation work');
  }

  // 4. Fixture-based session discovery, cwd derivation, handoffs, and cached usage (100% CI-safe)
  {
    const { root, roots } = buildSyntheticSessionFixtures();
    try {
      const listed = listRecentSessions({ agent: 'all', limit: 10 }, roots);
      assert.equal(listed.count, 3);

      // Substring cwd filter must match all 3 (including Antigravity derived cwd!)
      const byCwd = listRecentSessions({ cwd: 'my-unity-game', limit: 10 }, roots);
      assert.equal(byCwd.count, 3, 'All 3 providers should match cwd substring "my-unity-game"');

      // Verify clean titles (skipping <task-notification>) and message reads
      const claudeEntry = listed.sessions.find((s) => s.agent === 'claude');
      assert.equal(claudeEntry.title, 'Fix the jump physics bug');
      const claudeRead = readSession({ session_id: claudeEntry.session_id }, roots);
      assert.equal(claudeRead.returned_messages, 2);

      // Cached Codex usage: active primary (60% remaining), expired secondary (null remaining)
      const codexUsage = getCodexCachedUsage(roots);
      assert.equal(codexUsage.available, true);
      assert.equal(codexUsage.five_hour.remaining_percent, 60);
      assert.equal(codexUsage.weekly.window_already_reset, true);
      assert.equal(codexUsage.weekly.remaining_percent, null);
      assert.equal(codexUsage.weekly.last_recorded_remaining_percent, 75);

      const claudeUsage = getClaudeCachedUsage(roots);
      assert.equal(claudeUsage.latest_session_cost_usd, 0.42);

      // Handoffs: save with both cwd + project, load by project, cwd substring, and handoff_id
      const saved = saveHandoff(
        {
          cwd: path.join(os.homedir(), 'my-unity-game'),
          project: 'My Unity Game',
          title: 'Jump physics fix',
          summary: 'Fixed coyote time, next add particle burst.',
          decisions: ['Use FixedUpdate for physics'],
          next_steps: ['Add jump dust VFX'],
          files: ['Player.cs'],
        },
        'antigravity',
        roots
      );
      assert.equal(saved.saved, true);
      assert.equal(loadHandoff({ project: 'My Unity Game' }, roots).count, 1);
      assert.equal(loadHandoff({ cwd: 'my-unity-game' }, roots).count, 1);
      assert.equal(loadHandoff({ handoff_id: saved.handoff_id }, roots).count, 1);

      console.log('PASS: Fixture-based session reading, Antigravity cwd derivation, handoffs, and usage snapshots work');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  // 5. LLM_MESH_HANDOFF_DIR env override
  {
    const tmpEnvDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-mesh-env-handoff-'));
    const prev = process.env.LLM_MESH_HANDOFF_DIR;
    process.env.LLM_MESH_HANDOFF_DIR = tmpEnvDir;
    try {
      const saved = saveHandoff({ project: 'EnvTest', title: 'Cloud sync', summary: 'Synced via env' }, 'codex');
      assert.ok(saved.path.startsWith(tmpEnvDir));
      assert.equal(loadHandoff({ project: 'EnvTest' }).count, 1);
      console.log('PASS: LLM_MESH_HANDOFF_DIR env override works');
    } finally {
      if (prev === undefined) delete process.env.LLM_MESH_HANDOFF_DIR;
      else process.env.LLM_MESH_HANDOFF_DIR = prev;
      fs.rmSync(tmpEnvDir, { recursive: true, force: true });
    }
  }

  // 6. setup.mjs 2-of-3 selection, ~ expansion, flag validation, and TOML preservation (including [[array]] & # in quotes)
  {
    const parsed = parseCliArgs(['--only', 'agy,claude', '--handoff-dir', '~/OneDrive/handoffs', '--dry-run']);
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.handoffDir, path.resolve(path.join(os.homedir(), 'OneDrive', 'handoffs')));
    assert.deepEqual([...parsed.only], ['antigravity', 'claude']);
    assert.throws(() => parseCliArgs(['--handoff-dir', '--dry-run']), /requires a directory path/i);
    assert.throws(() => parseCliArgs(['--only', 'unknown-llm']), /Unknown agent/i);

    // Auto-detection selection for 2-of-3 (Antigravity + Claude, no Codex)
    const { selected, unselected } = selectAgents(
      { antigravity: { found: true }, claude: { found: true }, codex: { found: false } },
      parseCliArgs([])
    );
    assert.deepEqual(selected, ['antigravity', 'claude']);
    assert.deepEqual(unselected, ['codex']);
    assert.deepEqual(buildClientArgs('/p/server.mjs', 'antigravity', unselected), [
      '/p/server.mjs',
      '--client',
      'antigravity',
      '--exclude',
      'antigravity,codex',
    ]);

    const sampleToml = [
      '[mcp_servers."llm_mesh"]',
      "command = 'old-node'",
      '',
      '[mcp_servers.llm_mesh.env]',
      'LLM_MESH_HANDOFF_DIR = "C:\\\\OneDrive\\\\#handoffs" # trailing comment',
      "AGY_BIN = 'C:\\custom\\agy.exe'",
      '',
      '[mcp_servers.llm-mesh]',
      "command = 'imported-claude-node'",
      'args = ["server.mjs", "--client", "claude"]',
      '',
      '[mcp_servers.llm-mesh.env]',
      "AGY_BIN = 'C:\\stale\\agy.exe'",
      "CLAUDE_EXTRA = 'from-hyphen'",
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
    assert.equal(mergedEnv.LLM_MESH_HANDOFF_DIR, 'C:\\OneDrive\\#handoffs');
    assert.equal(mergedEnv.AGY_BIN, 'C:\\custom\\agy.exe');
    assert.equal(mergedEnv.CLAUDE_EXTRA, 'from-hyphen');
    assert.ok(content.includes('keep_me = true'));
    assert.ok(content.includes('[[skills.config]]'));
    assert.equal((content.match(/\[mcp_servers\.(?:"llm_mesh"|llm_mesh|"llm-mesh"|llm-mesh)\]/g) || []).length, 1);
    assert.ok(content.includes('[mcp_servers.llm-mesh]'));
    console.log('PASS: setup.mjs 2-of-3 auto-selection, ~ expansion, TOML # in quotes, [[arrays]], & llm-mesh dedup work');
  }

  // 7. Persistent threads store, token-safe locking, prefix stripping, collision-free slugs, list_threads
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

      assert.notEqual(slugifyThreadName('game 1'), slugifyThreadName('game_1'));
      assert.equal(slugifyThreadName('My Game'), slugifyThreadName('my game'));
      assert.equal(slugifyThreadName('My Game'), slugifyThreadName('my-game'));
      assert.notEqual(slugifyThreadName('日本語'), slugifyThreadName('한국어'));
      assert.equal(slugifyThreadName('default'), 'default');

      // Git-root canonicalization: subdir inside a git repo shares ONE thread with repo root
      const fakeRepo = path.join(tmpThreads, 'my-git-repo');
      const fakeSub = path.join(fakeRepo, 'src', 'nested');
      fs.mkdirSync(path.join(fakeRepo, '.git'), { recursive: true });
      fs.mkdirSync(fakeSub, { recursive: true });
      saveThreadSession(fakeRepo, 'shared', 'claude', '11111111-1111-4111-8111-111111111111', {}, tmpThreads);
      const fromSub = loadThreadSession(fakeSub, 'shared', 'claude', tmpThreads);
      assert.equal(fromSub?.session_id, '11111111-1111-4111-8111-111111111111');

      console.log('PASS: Persistent threads store, git-root dedup, token-safe lock, slugs, and list_threads work');
    } finally {
      fs.rmSync(tmpThreads, { recursive: true, force: true });
    }
  }

  // 8. Cross-OS end-to-end mock CLI test (2-turn persistence, effort forwarding, missing-session retry, & timeout cleanup)
  {
    const tmpMock = fs.mkdtempSync(path.join(os.tmpdir(), 'huddle-mc-mock-cli-'));
    const tmpThreads = path.join(tmpMock, 'threads');
    try {
      // Write a tiny cross-platform Node mock for codex.js that handles exec, exec resume, effort, and missing-rollout retry
      const mockCodexJs = path.join(tmpMock, 'mock-codex.js');
      fs.writeFileSync(
        mockCodexJs,
        `
const fs = require('fs');
const args = process.argv.slice(2);
const isResume = args[0] === 'exec' && args[1] === 'resume';
const resumeId = isResume ? args[2] : null;
const outIdx = args.indexOf('-o');
const outFile = outIdx !== -1 ? args[outIdx + 1] : null;
const effortIdx = args.indexOf('--effort');
const effort = effortIdx !== -1 ? args[effortIdx + 1] : 'NONE';

let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => (stdin += c));
process.stdin.on('end', () => {
  if (stdin.includes('TRIGGER_SLEEP')) {
    setTimeout(() => process.exit(0), 60000);
    return;
  }
  if (isResume && resumeId === 'expired-rollout-id') {
    process.stderr.write('ERROR: no rollout found for thread id expired-rollout-id\\n');
    process.exit(1);
  }
  const tid = isResume ? resumeId : 'mock-codex-thread-001';
  const msg = JSON.stringify({ isResume, tid, effort });
  if (outFile) fs.writeFileSync(outFile, msg, 'utf8');
  console.log(JSON.stringify({ type: 'thread.started', thread_id: tid }));
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: msg } }));
});
`,
        'utf8'
      );

      const client = startClient(['--client', 'antigravity'], {
        CODEX_JS: mockCodexJs,
        LLM_MESH_THREADS_DIR: tmpThreads,
      });
      await client.request('initialize', { protocolVersion: '2025-03-26' });

      // Turn 1: omitted effort must NOT force --effort medium
      const t1 = await client.request('tools/call', {
        name: 'ask_codex',
        arguments: { cwd: tmpMock, thread: 'ci-thread', prompt: 'turn 1' },
      });
      assert.equal(t1.result.isError, false, t1.result.content[0].text);
      assert.match(t1.result.content[0].text, /"isResume":false/);
      assert.match(t1.result.content[0].text, /"effort":"NONE"/);
      assert.match(t1.result.content[0].text, /session: codex:mock-codex-thread-001/);

      // Turn 2: same thread must resume and forward explicit effort="high"
      const t2 = await client.request('tools/call', {
        name: 'ask_codex',
        arguments: { cwd: tmpMock, thread: 'ci-thread', effort: 'high', prompt: 'turn 2' },
      });
      assert.equal(t2.result.isError, false, t2.result.content[0].text);
      assert.match(t2.result.content[0].text, /"isResume":true/);
      assert.match(t2.result.content[0].text, /"effort":"high"/);

      // Missing Codex rollout must auto-recover into a fresh session in read-only mode
      const recovered = await client.request('tools/call', {
        name: 'ask_codex',
        arguments: {
          cwd: tmpMock,
          thread: 'ci-recover',
          session_id: 'codex:expired-rollout-id',
          prompt: 'recover me',
        },
      });
      assert.equal(recovered.result.isError, false, recovered.result.content[0].text);
      assert.match(recovered.result.content[0].text, /Previous Codex thread was missing/i);
      assert.match(recovered.result.content[0].text, /"isResume":false/);

      // Verify cancellation kills running child cleanly without hanging
      const sleepReq = client.request('tools/call', {
        name: 'ask_codex',
        arguments: { cwd: tmpMock, ephemeral: true, prompt: 'TRIGGER_SLEEP' },
      });
      await new Promise((r) => setTimeout(r, 250));
      // Send notifications/cancelled for the active request id (id=5: init=1, t1=2, t2=3, recovered=4, sleep=5)
      client.notify('notifications/cancelled', { requestId: 5 });
      const cancelRes = await sleepReq;
      assert.equal(cancelRes.result.isError, true, 'Cancelled call should settle with error');

      await client.close();

      // Verify Claude pre-assigned UUID + --name on Turn 1, --resume (without --name) on Turn 2,
      // failed Turn 1 recovery into the SAME UUID, and initialize clientInfo Codex auto-guard
      const mockClaudeJs = path.join(tmpMock, 'mock-claude.js');
      const claudeStateFile = path.join(tmpMock, 'claude-calls.json');
      fs.writeFileSync(
        mockClaudeJs,
        `
const fs = require('fs');
const args = process.argv.slice(2);
const stateFile = ${JSON.stringify(claudeStateFile)};
const calls = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : [];
const idx = (f) => { const i = args.indexOf(f); return i !== -1 ? args[i + 1] : null; };
const rec = {
  sessionId: idx('--session-id'),
  resume: idx('--resume'),
  name: idx('--name'),
  ephemeral: args.includes('--no-session-persistence'),
};
let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => (stdin += c));
process.stdin.on('end', () => {
  rec.firstLine = stdin.split(/\\r?\\n/)[0];
  calls.push(rec);
  fs.writeFileSync(stateFile, JSON.stringify(calls), 'utf8');
  if (stdin.includes('FAIL_FIRST_TURN')) {
    process.stderr.write('simulated crash before write\\n');
    process.exit(1);
  }
  if (rec.resume && stdin.includes('MISSING_ON_DISK') && calls.filter((c) => c.resume === rec.resume).length === 1) {
    process.stderr.write('Error: No conversation found with session ID ' + rec.resume + '\\n');
    process.exit(1);
  }
  const sid = rec.resume || rec.sessionId || 'ephemeral';
  if (rec.ephemeral) {
    console.log('EPHEMERAL_OK');
  } else {
    console.log(JSON.stringify({ session_id: sid, result: JSON.stringify(rec), is_error: false }));
  }
});
`,
        'utf8'
      );

      // Launch with --client claude, but handshake as Codex Desktop to verify auto-adaptation guard!
      const adaptedClient = startClient(['--client', 'claude'], {
        CLAUDE_JS: mockClaudeJs,
        LLM_MESH_THREADS_DIR: tmpThreads,
      });
      await adaptedClient.request('initialize', {
        protocolVersion: '2025-03-26',
        clientInfo: { name: 'codex-desktop', version: '1.0.0' },
      });
      const adaptedTools = (await adaptedClient.request('tools/list')).result.tools.map((t) => t.name);
      assert.ok(adaptedTools.includes('ask_claude'), 'Codex handshake should expose ask_claude');
      assert.ok(!adaptedTools.includes('ask_codex'), 'Codex handshake should hide ask_codex');

      // Failed Turn 1 pre-assigns a UUID; Turn 2 (missing on disk) recovers into the SAME UUID!
      const cFail = await adaptedClient.request('tools/call', {
        name: 'ask_claude',
        arguments: { cwd: tmpMock, thread: 'My Feature', prompt: 'FAIL_FIRST_TURN' },
      });
      assert.equal(cFail.result.isError, true);

      const cRecover = await adaptedClient.request('tools/call', {
        name: 'ask_claude',
        arguments: { cwd: tmpMock, thread: 'my-feature', allow_edits: true, prompt: 'MISSING_ON_DISK' },
      });
      assert.equal(cRecover.result.isError, false, cRecover.result.content[0].text);

      // Turn 3 resumes the same UUID WITHOUT passing --name (preserving manual renames)
      const cTurn3 = await adaptedClient.request('tools/call', {
        name: 'ask_claude',
        arguments: { cwd: tmpMock, thread: 'my feature', prompt: 'follow up' },
      });
      assert.equal(cTurn3.result.isError, false, cTurn3.result.content[0].text);

      const calls = JSON.parse(fs.readFileSync(claudeStateFile, 'utf8'));
      assert.equal(calls.length, 4); // failed t1, missing resume, recreated same UUID, resumed t3
      const assignedUuid = calls[0].sessionId;
      assert.ok(assignedUuid, 'Turn 1 must pre-assign --session-id');
      assert.match(calls[0].name || '', /^Huddle: my-feature \(/);
      assert.match(calls[0].firstLine || '', /^\[Huddle: my-feature \(/);
      assert.equal(calls[1].resume, assignedUuid, 'Turn 2 must attempt --resume with pre-assigned UUID');
      assert.equal(calls[2].sessionId, assignedUuid, 'Missing-session recovery must reuse the SAME UUID');
      assert.equal(calls[3].resume, assignedUuid, 'Turn 3 must resume the SAME UUID');
      assert.equal(calls[3].name, null, 'Resumed turns must NOT pass --name');

      await adaptedClient.close();
      console.log('PASS: Cross-OS mock CLI 2-turn resume, Claude pre-assigned UUID + --name, Codex clientInfo guard, & cancel cleanup work');
    } finally {
      fs.rmSync(tmpMock, { recursive: true, force: true });
    }
  }

  // 9. POSIX end-to-end setup.mjs check (runs on Linux & macOS CI): realpath, 0600 mode, symlinked dotfile, and 2-of-3 auto-detection
  if (process.platform !== 'win32') {
    const tmpPosix = fs.mkdtempSync(path.join(os.tmpdir(), 'huddle-mc-posix-'));
    try {
      const fakeHome = path.join(tmpPosix, 'home');
      const fakeBin = path.join(tmpPosix, 'bin');
      const fakeClaudeDir = path.join(tmpPosix, 'claude-profile');
      fs.mkdirSync(fakeHome, { recursive: true });
      fs.mkdirSync(fakeBin, { recursive: true });
      fs.mkdirSync(fakeClaudeDir, { recursive: true });

      // Create 2 mock executable CLIs (agy + claude; NO codex!) to test 2-of-3 auto-detection on POSIX
      for (const binName of ['agy', 'claude']) {
        const binPath = path.join(fakeBin, binName);
        fs.writeFileSync(binPath, '#!/bin/sh\necho ok\n', { encoding: 'utf8', mode: 0o755 });
        fs.chmodSync(binPath, 0o755);
      }

      // Create a symlinked .claude.json with strict 0600 permissions
      const realCfg = path.join(tmpPosix, 'real-claude.json');
      const linkCfg = path.join(fakeClaudeDir, '.claude.json');
      fs.writeFileSync(realCfg, '{"mcpServers":{}}\n', { encoding: 'utf8', mode: 0o600 });
      fs.chmodSync(realCfg, 0o600);
      fs.symlinkSync(realCfg, linkCfg);

      const { spawnSync } = await import('node:child_process');
      const cleanEnv = {
        ...process.env,
        HOME: fakeHome,
        PATH: `${fakeBin}:/usr/bin:/bin`,
        CLAUDE_CONFIG_DIR: fakeClaudeDir,
        CODEX_HOME: path.join(tmpPosix, 'codex-home'),
      };
      delete cleanEnv.AGY_BIN;
      delete cleanEnv.CLAUDE_BIN;
      delete cleanEnv.CLAUDE_JS;
      delete cleanEnv.CODEX_BIN;
      delete cleanEnv.CODEX_JS;
      const setupRes = spawnSync(process.execPath, [path.join(__dirname, 'setup.mjs')], {
        encoding: 'utf8',
        env: cleanEnv,
      });
      assert.equal(setupRes.status, 0, `setup.mjs failed on ${process.platform}:\n${setupRes.stdout}\n${setupRes.stderr}`);
      assert.ok(fs.lstatSync(linkCfg).isSymbolicLink(), 'Symlinked .claude.json must remain a symlink');
      assert.equal(fs.statSync(realCfg).mode & 0o777, 0o600, '0600 permissions must be preserved on real target');
      const writtenClaude = JSON.parse(fs.readFileSync(realCfg, 'utf8'));
      assert.ok(writtenClaude.mcpServers['llm-mesh'], 'llm-mesh must be registered in .claude.json');
      assert.equal(
        fs.existsSync(path.join(tmpPosix, 'codex-home', 'config.toml')),
        false,
        'Should NOT create Codex config when codex is absent (2-of-3 auto-detection)'
      );
      console.log('PASS [POSIX]: Real setup.mjs 2-of-3 auto-detection, symlink preservation, and 0600 mode verified on ' + process.platform);
    } finally {
      fs.rmSync(tmpPosix, { recursive: true, force: true });
    }
  }

  // 10. Optional live integration checks (run with `node test.mjs --live`)
  if (RUN_LIVE) {
    const client = startClient(['--client', 'claude']);
    await client.request('initialize', { protocolVersion: '2025-03-26' });
    const res = await client.request('tools/call', {
      name: 'check_usage',
      arguments: { agent: 'antigravity' },
    });
    assert.equal(res.result.isError, false);
    const data = JSON.parse(res.result.content[0].text);
    assert.equal(data.antigravity.available, true);
    await client.close();
    console.log('PASS [live]: check_usage returned live Antigravity quota');
  }

  console.log(`\nAll llm-mesh-mcp ${RUN_LIVE ? '(unit + live)' : '(portable CI-safe)'} tests passed!`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
