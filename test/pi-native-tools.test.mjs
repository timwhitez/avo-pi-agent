import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

import { AvoArcAgent } from '../src/core/avo-agent.mjs';
import { attestWorkspaceCapability } from '../src/benchmark/workspace-attestation.mjs';
import { generalEntry } from '../src/general/cli.mjs';
import {
  boundTranscript,
  createPiSdkLoop,
  pruneHistoricalToolImages,
} from '../src/loop/pi-sdk.mjs';
import {
  buildArcHostJailedChildEnvironment,
  buildGeneralNativeChildEnvironment,
} from '../src/local/child-environment.mjs';
import {
  PI_NATIVE_READ_ONLY_TOOL_NAMES,
  PI_NATIVE_TOOL_NAMES,
  createArcNativeTools,
  createGeneralNativeTools,
} from '../src/tools/pi-native-tools.mjs';
import {
  createJailedFsOperations,
  executeJailedBash,
  executeJailedGrep,
  resolveJailedPath,
} from '../src/tools/pi-native-operations.mjs';
import { executeJailedFsOp } from '../src/tools/unprivileged-fs-helper.mjs';
import { READ_TOOLS, buildToolReceipt } from '../src/trajectory/audit-events.mjs';
import { environment, runAgent, scripted } from './support/pi-agent-run.mjs';
import { fixtureRuntime, testTask } from './support/general-browser.mjs';
import { providerCapabilities, providerEnvironment } from './support/provider.mjs';
import { sendToolCall, withLoopback } from './support/responses-loopback.mjs';

const SYNTHETIC_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1cAAAAASUVORK5CYII=',
  'base64',
);

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function listTmpPiBashFiles() {
  return fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('pi-bash-'));
}

function lookupUid(username) {
  try {
    return Number.parseInt(execFileSync('id', ['-u', username], { encoding: 'utf8' }).trim(), 10);
  } catch {
    return null;
  }
}

test('#404 READ_TOOLS and compaction recall safety classify read/grep/find/ls as read-only and bash/edit/write as mutating', () => {
  assert.deepEqual([...PI_NATIVE_READ_ONLY_TOOL_NAMES], ['read', 'grep', 'find', 'ls']);
  for (const name of ['read', 'grep', 'find', 'ls']) {
    assert.equal(READ_TOOLS.has(name), true, `${name} must be in READ_TOOLS`);
  }
  for (const name of ['bash', 'edit', 'write']) {
    assert.equal(READ_TOOLS.has(name), false, `${name} must NEVER be in READ_TOOLS`);
  }

  // Verify receipts have complete, non-empty structured selectors for all 7 native tools.
  const selectorSamples = [
    ['read', { path: 'notes.txt', offset: 1, limit: 20 }, (s) => {
      assert.equal(s.path, 'notes.txt');
      assert.equal(s.offset, 1);
      assert.equal(s.limit, 20);
    }],
    ['bash', { command: 'echo hello', timeout: 5 }, (s) => {
      assert.match(s.commandSha256, /^[a-f0-9]{64}$/);
      assert.notEqual(s.commandSha256, 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', 'must not hash empty string');
      assert.equal(s.timeout, 5);
    }],
    ['edit', { path: 'notes.txt', edits: [{ oldText: 'a', newText: 'b' }] }, (s) => {
      assert.equal(s.path, 'notes.txt');
      assert.equal(s.editCount, 1);
      assert.match(s.editsSha256, /^[a-f0-9]{64}$/);
    }],
    ['write', { path: 'notes.txt', content: 'hello' }, (s) => {
      assert.equal(s.path, 'notes.txt');
      assert.equal(s.contentBytes, 5);
      assert.match(s.contentSha256, /^[a-f0-9]{64}$/);
    }],
    ['grep', { pattern: 'hello', path: 'sub', glob: '*.txt' }, (s) => {
      assert.equal(s.pattern, 'hello');
      assert.equal(s.path, 'sub');
      assert.equal(s.glob, '*.txt');
    }],
    ['find', { pattern: '*.txt', path: 'sub' }, (s) => {
      assert.equal(s.pattern, '*.txt');
      assert.equal(s.path, 'sub');
    }],
    ['ls', { path: 'sub', limit: 50 }, (s) => {
      assert.equal(s.path, 'sub');
      assert.equal(s.limit, 50);
    }],
  ];
  for (const [toolName, params, assertSelector] of selectorSamples) {
    const receipt = buildToolReceipt({
      scope: { runId: 'r1', gameId: 'g1', versionedGameId: 'g1-v1', attemptId: 'attempt-000001', episodeId: 'episode-000001' },
      toolCallId: `call-${toolName}`,
      toolName,
      startSequence: 1,
      endSequence: 2,
      originRequestSequence: 1,
      params,
      outcome: 'success',
      rawText: 'ok',
      deliveredText: 'ok',
      delivery: 'complete',
      recordSequence: 1,
      monotonicTime: 1,
      clockDomain: 'test',
    });
    assert.equal(receipt.selectorCompleteness, 'complete', `${toolName} selector must be complete`);
    assertSelector(receipt.selector);
  }

  // Verify compaction elision hints distinguish read-only native tools from mutating native tools.
  const mkTurn = (id, name, args) => ([
    { role: 'assistant', content: [{ type: 'toolCall', id, name, arguments: args }], timestamp: 1 },
    { role: 'toolResult', toolCallId: id, toolName: name, content: [{ type: 'text', text: 'x'.repeat(2000) }], details: {}, timestamp: 2 },
  ]);
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'task' }], timestamp: 0 },
    ...mkTurn('c-read', 'read', { path: 'a.txt' }),
    ...mkTurn('c-grep', 'grep', { pattern: 'foo' }),
    ...mkTurn('c-bash', 'bash', { command: 'echo 1' }),
    ...mkTurn('c-edit', 'edit', { path: 'a.txt' }),
    ...mkTurn('c-write', 'write', { path: 'b.txt' }),
    ...mkTurn('c-recent', 'observe', {}),
  ];
  const bounded = boundTranscript(messages, { recentToolResults: 1, maxMessages: 160, maxTokens: 120_000 });
  const byId = new Map(bounded.filter((m) => m.role === 'toolResult').map((m) => [m.toolCallId, m.content[0].text]));
  assert.match(byId.get('c-read'), /read-only|re-call/i);
  assert.match(byId.get('c-grep'), /read-only|re-call/i);
  assert.match(byId.get('c-bash'), /mutating|do not repeat/i);
  assert.match(byId.get('c-edit'), /mutating|do not repeat/i);
  assert.match(byId.get('c-write'), /mutating|do not repeat/i);
});

test('#404 child environments for general and host-jailed native tools strip all secrets and PI_* variables', () => {
  const fakeOpenAiKey = ['sk', 'synthetic-openai-fixture'].join('-');
  const poisoned = {
    PATH: '/usr/bin:/bin',
    OPENAI_API_KEY: fakeOpenAiKey,
    OPENAI_BASE_URL: 'https://secret.example/v1',
    ARC_API_KEY: 'arc-secret-key',
    AVO_LOCAL_LOCK_TOKEN: 'lock-secret',
    AVO_WORKSPACE_GUARDIAN: 'guardian-secret',
    AVO_PROCESS_GROUP: '99999',
    PI_CODING_AGENT_DIR: '/tmp/poison-pi',
    PI_OFFLINE: '0',
    PI_SKIP_VERSION_CHECK: '0',
    AWS_SECRET_ACCESS_KEY: 'aws-secret',
  };
  const generalEnv = buildGeneralNativeChildEnvironment({
    source: poisoned,
    browserRoot: '/tmp/browser-root',
    tmpRoot: '/tmp/browser-root/tmp',
  });
  const arcHostEnv = buildArcHostJailedChildEnvironment({
    source: poisoned,
    workspaceRoot: '/tmp/arc-ws',
    tmpRoot: '/tmp/arc-ws/.pi-tmp',
  });
  for (const [label, target] of [['general', generalEnv], ['arc-host-jailed', arcHostEnv]]) {
    assert.equal(target.AVO_DISABLE_DOTENV, '1', `${label} sets AVO_DISABLE_DOTENV=1`);
    for (const key of Object.keys(target)) {
      assert.doesNotMatch(key, /^(OPENAI_|ARC_|PI_|AWS_|AVO_LOCAL_LOCK|AVO_WORKSPACE_GUARDIAN|AVO_PROCESS_GROUP)/, `${label} leaked ${key}`);
    }
    const serialized = JSON.stringify(target);
    for (const secret of [fakeOpenAiKey, 'arc-secret-key', 'lock-secret', 'guardian-secret', 'aws-secret']) {
      assert.equal(serialized.includes(secret), false, `${label} leaked secret ${secret}`);
    }
  }
});

test('#404 ARC files-only current-v2 executes all 6 non-shell native tools including edit prepareArguments legacy & stringified edits', async (t) => {
  const root = makeTempDir(t, 'avo-native-arc-files-');
  let won = false;
  const env = environment({
    gameId: 'native-files-v1',
    step() {
      won = true;
      return {
        game_id: 'native-files-v1',
        frame: [[9, 0], [0, 9]],
        state: 'WIN',
        levels_completed: 3,
        win_levels: 3,
        guid: 'guid-files',
        available_actions: ['ACTION1'],
      };
    },
  });

  const turns = [
    { callId: 'w1', name: 'write', args: { path: 'sub/notes.txt', content: 'alpha\nbeta\ngamma\n' } },
    // Legacy edit arguments ({ path, oldText, newText }) exercised via prepareArguments in real Pi!
    { callId: 'e1', name: 'edit', args: { path: 'sub/notes.txt', oldText: 'beta', newText: 'BETA_LEGACY' } },
    // Batch edits array (also testing stringified JSON edits normalization via prepareArguments).
    { callId: 'e2', name: 'edit', args: { path: 'sub/notes.txt', edits: JSON.stringify([{ oldText: 'gamma', newText: 'GAMMA_BATCH' }]) } },
    { callId: 'r1', name: 'read', args: { path: 'sub/notes.txt' } },
    { callId: 'g1', name: 'grep', args: { pattern: 'BETA_LEGACY', path: 'sub' } },
    { callId: 'f1', name: 'find', args: { pattern: '*.txt' } },
    { callId: 'l1', name: 'ls', args: { path: 'sub' } },
    { callId: 'a1', name: 'act', args: { action: 'ACTION1', reasoning: 'finish game' } },
  ];

  await withLoopback(scripted(turns), async ({ url, bodies }) => {
    const run = await runAgent({
      url,
      root,
      policyProfile: 'current-v2',
      workspaceMode: 'files-only',
      env,
      gameId: 'native-files-v1',
      maxOuterTurns: 16,
    });
    assert.equal(run.result.won, true, run.result.error);
    const toolNames = bodies[0].tools.map((tool) => tool.name);
    for (const name of ['read', 'edit', 'write', 'grep', 'find', 'ls']) {
      assert.ok(toolNames.includes(name), `files-only must expose ${name}`);
    }
    assert.equal(toolNames.includes('bash'), false, 'files-only must NOT expose bash');
    assert.equal(toolNames.some((n) => n.startsWith('workspace_')), false, 'current-v2 must NOT expose legacy workspace_*');

    // Inspect tool outputs returned to provider across turns.
    const allOutputs = bodies.flatMap((b) => b.input.filter((i) => i.type === 'function_call_output').map((i) => `${i.call_id}:${i.output}`)).join('\n');
    assert.match(allOutputs, /r1:[\s\S]*BETA_LEGACY[\s\S]*GAMMA_BATCH/);
    assert.match(allOutputs, /g1:[\s\S]*BETA_LEGACY/);
    assert.match(allOutputs, /f1:[\s\S]*notes\.txt/);
    assert.match(allOutputs, /l1:[\s\S]*notes\.txt/);

    // Receipts cover all 6 native tools with complete selectors.
    const toolReceipts = run.tool.filter((r) => ['write', 'edit', 'read', 'grep', 'find', 'ls'].includes(r.toolName));
    assert.equal(toolReceipts.length, 7);
    assert.ok(toolReceipts.every((r) => r.selectorCompleteness === 'complete'));
    assert.ok(toolReceipts.every((r) => r.outcome === 'success'));
  }, { AVO_TRANSCRIPT_RECENT_TOOL_RESULTS: '12' });
});

test('#404 ARC path jail rejects .., ~, NUL, symlink escape, hardlinks, environment_files/, and runs/private/', async (t) => {
  const root = makeTempDir(t, 'avo-native-jail-');
  const outsideFile = path.join(root, 'outside-secret.txt');
  fs.writeFileSync(outsideFile, 'TOP_SECRET_OUTSIDE');
  const wsDir = path.join(root, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });
  const agent = new AvoArcAgent({
    gameId: 'jail-v1',
    config: {
      memoryDir: path.join(root, 'memory'),
      workspaceDir: wsDir,
      workspaceMode: 'files-only',
      policyProfile: 'current-v2',
    },
  });
  const wsRoot = agent.workspace.root;
  fs.symlinkSync(outsideFile, path.join(wsRoot, 'escape-link.txt'));
  const hardTarget = path.join(wsRoot, 'hard-orig.txt');
  fs.writeFileSync(hardTarget, 'orig');
  fs.linkSync(hardTarget, path.join(wsRoot, 'hard-link.txt'));

  const tools = new Map(createArcNativeTools({
    workspace: agent.workspace,
    workspaceMode: 'files-only',
    maxToolResultChars: 24_000,
    imageCapable: false,
  }).map((tool) => [tool.name, tool]));

  for (const badPath of [
    '../outside-secret.txt',
    outsideFile,
    '~/.bashrc',
    'foo\0bar.txt',
    'escape-link.txt',
    'hard-link.txt',
    'environment_files/game.py',
    'runs/private/secret.json',
    '.env',
  ]) {
    await assert.rejects(
      () => tools.get('read').execute('c1', { path: badPath }),
      /escapes.*workspace|forbidden|symlink|hardlink|multiply-linked|NUL|tilde|refused|denied|invalid/i,
      `read must reject ${badPath}`,
    );
  }
  await assert.rejects(
    () => tools.get('write').execute('c2', { path: '../pwn.txt', content: 'x' }),
    /escapes.*workspace|forbidden|invalid/i,
  );
  await assert.rejects(
    () => tools.get('write').execute('c3', { path: 'escape-link.txt', content: 'x' }),
    /symlink|escapes|forbidden/i,
  );
  await assert.rejects(
    () => tools.get('ls').execute('c4', { path: '..' }),
    /escapes.*workspace|forbidden|invalid/i,
  );
  await assert.rejects(
    () => tools.get('grep').execute('c5', { pattern: 'TOP_SECRET', path: '..' }),
    /escapes.*workspace|forbidden|invalid/i,
  );
});

test('#404 native file pages fit the model budget and resume at the first unseen line', async (t) => {
  const root = makeTempDir(t, 'avo-native-read-');
  const agent = new AvoArcAgent({ gameId: 'pages', config: {
    memoryDir: path.join(root, 'memory'), workspaceDir: path.join(root, 'workspace'), workspaceMode: 'files-only',
  } });
  const read = createArcNativeTools({ workspace: agent.workspace }).find((tool) => tool.name === 'read');
  const file = path.join(agent.workspace.root, 'large.txt');
  const lines = Array.from({ length: 600 }, (_, i) => String(i).padStart(99, '0'));
  fs.writeFileSync(file, lines.join('\n'));
  const page = (await read.execute('r1', { path: 'large.txt' })).content[0].text;
  assert.ok(page.length <= 24_000);
  const offset = Number(/Use offset=(\d+)/.exec(page)[1]);
  assert.equal(page.split('\n\n[')[0], lines.slice(0, offset - 1).join('\n'));
  fs.writeFileSync(file, 'x'.repeat(56000));
  const single = (await read.execute('r2', { path: 'large.txt' })).content[0].text;
  assert.ok(single.length <= 24_000);
  assert.doesNotMatch(single, /Use bash/);
});

test('#404 shell output above the capture cap keeps its tail and labels a partial log', async () => {
  let spill;
  const result = await executeJailedBash({
    command: 'synthetic',
    execBackend: async ({ onData }) => {
      onData(Buffer.alloc(4 * 1024 * 1024, 97));
      onData(Buffer.from('LAST_LINE'));
      return { exitCode: 0 };
    },
    writeSpillFile: async (name, data) => { spill = data; return name; },
  });
  assert.equal(spill.length, 4 * 1024 * 1024);
  assert.equal(spill.subarray(-9).toString(), 'LAST_LINE');
  assert.equal(result.details.captureCapped, true);
  assert.match(result.content[0].text, /LAST_LINE/);
  assert.doesNotMatch(result.content[0].text, /Full output/);
});

test('#404 ARC host-jailed mode runs bash with scrubbed env, spills only to .pi-spill (zero /tmp leaks), preserves tail, and attests honestly', async (t) => {
  const root = makeTempDir(t, 'avo-native-host-jailed-');
  const beforeTmp = new Set(listTmpPiBashFiles());

  // Honest attestation check.
  const attestation = await attestWorkspaceCapability({
    workspaceMode: 'host-jailed',
    policyProfile: 'current-v2',
  });
  assert.equal(attestation.effective.mode, 'host-jailed');
  assert.equal(attestation.effective.container, null);
  assert.equal(attestation.checks.containerRequired, false);
  assert.equal(attestation.checks.containerInvoked, false);
  assert.ok(attestation.effective.enabledTools.includes('bash'));

  const env = environment({
    gameId: 'host-jailed-v1',
    step() {
      return {
        game_id: 'host-jailed-v1',
        frame: [[9, 0], [0, 9]],
        state: 'WIN',
        levels_completed: 3,
        win_levels: 3,
        guid: 'guid-hj',
        available_actions: ['ACTION1'],
      };
    },
  });

  const turns = [
    { callId: 'b1', name: 'bash', args: { command: 'env | sort' } },
    { callId: 'b2', name: 'bash', args: { command: 'i=1; while [ $i -le 2600 ]; do echo "LINE_${i}_PADDING_0123456789"; i=$((i+1)); done; echo "FINAL_TAIL_SENTINEL"' } },
    { callId: 'a1', name: 'act', args: { action: 'ACTION1', reasoning: 'complete' } },
  ];

  await withLoopback(scripted(turns), async ({ url, bodies }) => {
    const run = await runAgent({
      url,
      root,
      policyProfile: 'current-v2',
      workspaceMode: 'host-jailed',
      env,
      gameId: 'host-jailed-v1',
      maxOuterTurns: 10,
    });
    assert.equal(run.result.won, true, run.result.error);
    const outputs = new Map(
      bodies.flatMap((b) => b.input.filter((i) => i.type === 'function_call_output').map((i) => [i.call_id, i.output])),
    );
    const envOut = outputs.get('b1');
    assert.ok(envOut, 'b1 output present');
    assert.doesNotMatch(envOut, /OPENAI_API_KEY|ARC_API_KEY|AVO_LOCAL_LOCK_TOKEN|AVO_WORKSPACE_GUARDIAN|AVO_PROCESS_GROUP|PI_CODING_AGENT/);

    const spillOut = outputs.get('b2');
    assert.ok(spillOut, 'b2 output present');
    assert.ok(spillOut.length <= 24_000, `bash output must stay within 24k (got ${spillOut.length})`);
    assert.match(spillOut, /FINAL_TAIL_SENTINEL/, 'bash output must preserve tail sentinel without double prefix truncation');
    assert.match(spillOut, /\.pi-spill\/pi-bash-[a-f0-9]+\.log/, 'spillover must point into workspace .pi-spill');
    assert.doesNotMatch(spillOut, /\[tool output truncated at 24000 characters/, 'no double prefix truncation on native bash');

    const spillDir = path.join(run.agent.workspace.root, '.pi-spill');
    assert.ok(fs.existsSync(spillDir), '.pi-spill created inside workspace');
    assert.ok(fs.readdirSync(spillDir).some((name) => /^pi-bash-[a-f0-9]+\.log$/.test(name)));
  }, {
    OPENAI_API_KEY: ['sk', 'synthetic-host-jailed-fixture'].join('-'),
    ARC_API_KEY: 'arc-must-not-leak-into-bash',
    AVO_LOCAL_LOCK_TOKEN: 'lock-must-not-leak',
    AVO_TRANSCRIPT_RECENT_TOOL_RESULTS: '10',
  });

  const afterTmp = listTmpPiBashFiles().filter((name) => !beforeTmp.has(name));
  assert.deepEqual(afterTmp, [], 'ZERO /tmp/pi-bash-* leaks allowed');
});

test('#404 ARC isolated-python real Docker container executes all 7 native tools with hardened flags and zero secret leaks', {
  skip: !process.env.AVO_TEST_WORKSPACE_IMAGE,
}, async (t) => {
  const inspected = spawnSync('docker', ['image', 'inspect', '--format', '{{.Id}}', process.env.AVO_TEST_WORKSPACE_IMAGE], { encoding: 'utf8' });
  assert.equal(inspected.status, 0, inspected.stderr);
  const image = inspected.stdout.trim();
  const root = makeTempDir(t, 'avo-native-docker-');
  const agent = new AvoArcAgent({
    gameId: 'docker-native-v1',
    config: {
      memoryDir: path.join(root, 'memory'),
      workspaceDir: path.join(root, 'workspace'),
      workspaceMode: 'isolated-python',
      workspaceContainerImage: image,
      policyProfile: 'current-v2',
    },
  });
  const tools = new Map(createArcNativeTools({
    workspace: agent.workspace,
    workspaceMode: 'isolated-python',
    maxToolResultChars: 24_000,
    imageCapable: false,
  }).map((tool) => [tool.name, tool]));

  assert.deepEqual([...tools.keys()], [...PI_NATIVE_TOOL_NAMES]);

  await tools.get('write').execute('w1', { path: 'calc.py', content: 'print(6 * 7)\n' });
  const bashPy = await tools.get('bash').execute('b1', {
    command: 'python3 /workspace/calc.py && env | sort && (touch /should-fail 2>&1 || echo READONLY_ROOTFS_OK)',
  });
  const large = await tools.get('bash').execute('b2', { command: `python3 -c "print('x'*2200000+'END_SENTINEL')"` });
  assert.equal(large.details.captureCapped, true);
  assert.match(large.content[0].text, /END_SENTINEL/);
  assert.doesNotMatch(large.content[0].text, /Full output/);
  const bashText = bashPy.content.map((c) => c.text).join('\n');
  assert.match(bashText, /^42/m);
  assert.match(bashText, /READONLY_ROOTFS_OK/);
  assert.doesNotMatch(bashText, /OPENAI_API_KEY|ARC_API_KEY|PI_CODING_AGENT|AVO_LOCAL_LOCK/);

  await tools.get('edit').execute('e1', { path: 'calc.py', edits: [{ oldText: '6 * 7', newText: '7 * 7' }] });
  const readRes = await tools.get('read').execute('r1', { path: '/workspace/calc.py' });
  assert.match(readRes.content[0].text, /7 \* 7/);
  const grepRes = await tools.get('grep').execute('g1', { pattern: '7 \\* 7' });
  assert.match(grepRes.content[0].text, /calc\.py/);
  const findRes = await tools.get('find').execute('f1', { pattern: '*.py' });
  assert.match(findRes.content[0].text, /calc\.py/);
  const lsRes = await tools.get('ls').execute('l1', {});
  assert.match(lsRes.content[0].text, /calc\.py/);
});

test('#404 ARC read on images degrades safely when OPENAI_INPUT_MODALITIES=text and prunes older images when text,image', async (t) => {
  const rootText = makeTempDir(t, 'avo-native-img-text-');
  const envText = environment({
    gameId: 'img-text-v1',
    step() {
      return { game_id: 'img-text-v1', frame: [[1, 0], [0, 1]], state: 'WIN', levels_completed: 3, win_levels: 3, guid: 'g', available_actions: ['ACTION1'] };
    },
  });
  // Write a PNG inside the workspace before running.
  const preWs = path.join(rootText, 'workspace', 'img-text-v1');
  fs.mkdirSync(preWs, { recursive: true });
  fs.writeFileSync(path.join(preWs, 'sample.png'), SYNTHETIC_PNG);

  await withLoopback(scripted([
    { callId: 'img1', name: 'read', args: { path: 'sample.png' } },
    { callId: 'a1', name: 'act', args: { action: 'ACTION1', reasoning: 'done' } },
  ]), async ({ url, bodies }) => {
    const run = await runAgent({
      url,
      root: rootText,
      policyProfile: 'current-v2',
      workspaceMode: 'files-only',
      env: envText,
      gameId: 'img-text-v1',
    });
    assert.equal(run.result.won, true, run.result.error);
    const secondInput = JSON.stringify(bodies[1].input);
    assert.doesNotMatch(secondInput, /input_image/, 'text-only model must NEVER receive input_image');
    assert.match(secondInput, /omitted because the active model input modalities exclude image|image/i);
  });

  // Verify pruneHistoricalToolImages works identically for ARC/general read image blocks.
  const imgHistory = [
    { role: 'toolResult', toolCallId: 'r1', toolName: 'read', content: [{ type: 'text', text: 'img1' }, { type: 'image', data: SYNTHETIC_PNG.toString('base64'), mimeType: 'image/png' }] },
    { role: 'toolResult', toolCallId: 'r2', toolName: 'read', content: [{ type: 'text', text: 'img2' }, { type: 'image', data: SYNTHETIC_PNG.toString('base64'), mimeType: 'image/png' }] },
  ];
  const pruned = pruneHistoricalToolImages(imgHistory);
  assert.equal(pruned[0].content.some((b) => b.type === 'image'), false);
  assert.equal(pruned[1].content.some((b) => b.type === 'image'), true);
});

test('#404 General profile executes all 7 native tools as --browser-user inside browser/cwd with zero /tmp or host/ leaks', async (t) => {
  const beforeTmp = new Set(listTmpPiBashFiles());
  const task = testTask('Verify all 7 sandboxed native tools under --browser-user.');
  let runtime;
  const nobodyUid = lookupUid('nobody');

  await withLoopback((index, response) => {
    const plan = [
      { callId: 'g-w1', name: 'write', args: { path: 'hello.txt', content: 'one\ntwo\nthree\n' } },
      { callId: 'g-e1', name: 'edit', args: { path: 'hello.txt', oldText: 'two', newText: 'TWO_EDITED' } },
      { callId: 'g-r1', name: 'read', args: { path: 'hello.txt' } },
      { callId: 'g-g1', name: 'grep', args: { pattern: 'TWO_EDITED' } },
      { callId: 'g-f1', name: 'find', args: { pattern: '*.txt' } },
      { callId: 'g-l1', name: 'ls', args: {} },
      { callId: 'g-b1', name: 'bash', args: { command: 'id -u && env | sort' } },
      { callId: 'g-b2', name: 'bash', args: { command: 'i=1; while [ $i -le 2600 ]; do echo "GEN_${i}_0123456789"; i=$((i+1)); done; echo "GENERAL_TAIL_OK"' } },
      { callId: 'g-bad', name: 'read', args: { path: '../../host/secret.txt' } },
      { callId: 'g-fin', name: 'finish', args: { summary: 'all 7 general native tools verified' } },
    ];
    const next = plan[Math.min(index - 1, plan.length - 1)];
    sendToolCall(response, { responseId: `gr${index}`, ...next });
  }, async ({ url, bodies }) => {
    process.env.OPENAI_BASE_URL = url;
    process.env.OPENAI_MODEL = 'synthetic-general-native';
    const result = await generalEntry(
      ['run', '--profile=general-browser-v1', `--task-file=${task}`, '--browser-user=nobody', '--max-tools=20'],
      {
        runtimeFactory: (options) => {
          runtime = fixtureRuntime(options);
          fs.writeFileSync(path.join(runtime.hostRoot, 'secret.txt'), 'HOST_PRIVATE_SECRET', { mode: 0o600 });
          return runtime;
        },
      },
    );
    assert.equal(result.finished, true, result.error);
    assert.equal(runtime.closed, true);

    const outputs = new Map(
      bodies.flatMap((b) => b.input.filter((i) => i.type === 'function_call_output').map((i) => [i.call_id, i.output])),
    );
    assert.match(outputs.get('g-r1'), /TWO_EDITED/);
    assert.match(outputs.get('g-g1'), /TWO_EDITED/);
    assert.match(outputs.get('g-f1'), /hello\.txt/);
    assert.match(outputs.get('g-l1'), /hello\.txt/);

    const bashIdEnv = outputs.get('g-b1');
    assert.doesNotMatch(bashIdEnv, /OPENAI_API_KEY|ARC_API_KEY|AVO_LOCAL_LOCK_TOKEN|AVO_WORKSPACE_GUARDIAN|AVO_PROCESS_GROUP|PI_CODING_AGENT/);
    if (process.geteuid() === 0 && nobodyUid !== null) {
      assert.equal(bashIdEnv.trim().split('\n')[0].trim(), String(nobodyUid), 'general bash must run as --browser-user UID');
    }

    const bashSpill = outputs.get('g-b2');
    assert.match(bashSpill, /GENERAL_TAIL_OK/);
    assert.match(bashSpill, /pi-bash-[a-f0-9]+\.log/);
    assert.doesNotMatch(bashSpill, /^\/tmp\/pi-bash-/m);

    // Verify --browser-user owns created files when parent is root, and host/ stayed untouched.
    const writtenPath = path.join(runtime.browserRoot, 'cwd', 'hello.txt');
    assert.equal(fs.existsSync(writtenPath), true);
    if (process.geteuid() === 0 && nobodyUid !== null) {
      assert.equal(fs.statSync(writtenPath).uid, nobodyUid, 'general write must create files owned by --browser-user');
    }

    // Escaping to ../../host/secret.txt must be denied and never leak HOST_PRIVATE_SECRET.
    assert.doesNotMatch(outputs.get('g-bad'), /HOST_PRIVATE_SECRET/);
    assert.match(outputs.get('g-bad'), /escapes|forbidden|denied|outside|error/i);
  }, {
    ...providerEnvironment(),
    OPENAI_API_KEY: ['sk', 'synthetic-general-fixture'].join('-'),
    AVO_LOCAL_LOCK_TOKEN: 'general-lock-secret',
    AVO_TRANSCRIPT_RECENT_TOOL_RESULTS: '12',
  });

  // Native tool calls count against --max-tools and narrow the next turn to finish-only.
  await withLoopback((index, response) => {
    const call = index === 1
      ? { callId: 'nb1', name: 'write', args: { path: 'budget.txt', content: 'counted\n' } }
      : { callId: 'nb2', name: 'finish', args: { summary: 'budget enforced for native tools' } };
    sendToolCall(response, { responseId: `nb${index}`, ...call });
  }, async ({ url, bodies }) => {
    process.env.OPENAI_BASE_URL = url;
    process.env.OPENAI_MODEL = 'synthetic-general-native-budget';
    const result = await generalEntry(
      ['run', '--profile=general-browser-v1', `--task-file=${task}`, '--browser-user=nobody', '--max-tools=1'],
      { runtimeFactory: fixtureRuntime },
    );
    assert.equal(result.finished, true, result.error);
    assert.equal(result.toolCalls, 1);
    assert.deepEqual(bodies[1].tools.map((tool) => tool.name), ['finish']);
  }, providerEnvironment());

  const afterTmp = listTmpPiBashFiles().filter((name) => !beforeTmp.has(name));
  assert.deepEqual(afterTmp, [], 'ZERO /tmp/pi-bash-* leaks allowed in general mode');
});

test('#404 review hardening: grep blocks hardlinks/forbidden subpaths/FIFOs, resolveJailedPath blocks repeated runs/private and symlink roots, and tools keep relative paths', async (t) => {
  const root = makeTempDir(t, 'avo-native-hardening-');
  const ws = path.join(root, 'ws');
  fs.mkdirSync(ws, { recursive: true });

  // 1. resolveJailedPath rejects repeated runs/foo/runs/private and symlinked root/readOnlyRoots.
  assert.throws(
    () => resolveJailedPath('runs/foo/runs/private/secret.json', { root: ws }),
    /forbidden path/i,
  );
  const symRoot = path.join(root, 'sym-ws');
  fs.symlinkSync(ws, symRoot);
  assert.throws(
    () => resolveJailedPath('ok.txt', { root: symRoot }),
    /regular non-symlink directory/i,
  );
  const hostSecretDir = path.join(root, 'host-secret');
  fs.mkdirSync(hostSecretDir, { mode: 0o700 });
  fs.writeFileSync(path.join(hostSecretDir, 'secret.txt'), 'HOST_PRIVATE_TOKEN');
  const symRo = path.join(root, 'sym-ro');
  fs.symlinkSync(hostSecretDir, symRo);
  assert.throws(
    () => resolveJailedPath('ok.txt', { root: ws, readOnlyRoots: [symRo], allowReadOnlyRoots: true }),
    /regular non-symlink directory/i,
  );

  // 2. Populate workspace with legit file, hardlinked file, forbidden subpaths, dangling symlink, and FIFO.
  fs.writeFileSync(path.join(ws, 'legit.txt'), 'MATCH_LEGIT\n');
  const outsideForHardlink = path.join(root, 'outside-hard-src.txt');
  fs.writeFileSync(outsideForHardlink, 'MATCH_HARDLINK_SECRET\n');
  fs.linkSync(outsideForHardlink, path.join(ws, 'hardlinked.txt'));
  fs.writeFileSync(path.join(ws, '.env'), 'MATCH_DOTENV_SECRET\n');
  fs.writeFileSync(path.join(ws, '.env.local'), 'MATCH_DOTENV_LOCAL\n');
  fs.mkdirSync(path.join(ws, 'environment_files'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'environment_files', 'game.py'), 'MATCH_ENV_FILES_SECRET\n');
  fs.mkdirSync(path.join(ws, 'runs', 'foo', 'runs', 'private'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'runs', 'foo', 'runs', 'private', 'cap.json'), 'MATCH_RUNS_PRIVATE_SECRET\n');
  fs.symlinkSync(path.join(root, 'nonexistent-target.txt'), path.join(ws, 'dangling-link.txt'));

  // FIFO test (Linux mkfifo).
  const fifoPath = path.join(ws, 'blocking.fifo');
  const mkfifo = spawnSync('mkfifo', [fifoPath], { encoding: 'utf8' });
  assert.equal(mkfifo.status, 0, mkfifo.stderr);

  const agent = new AvoArcAgent({
    gameId: 'harden-v1',
    config: {
      memoryDir: path.join(root, 'memory'),
      workspaceDir: path.join(root, 'agent-ws'),
      workspaceMode: 'files-only',
      policyProfile: 'current-v2',
    },
  });
  // Point agent workspace directly at ws for controlled testing.
  agent.workspace.root = ws;
  const tools = new Map(createArcNativeTools({
    workspace: agent.workspace,
    maxToolResultChars: 24_000,
    imageCapable: false,
  }).map((tool) => [tool.name, tool]));

  // Direct grep on hardlinked file is rejected.
  await assert.rejects(
    () => tools.get('grep').execute('g-hard-direct', { pattern: 'MATCH_', path: 'hardlinked.txt' }),
    /regular non-symlink|single-link/i,
  );
  // Direct grep on FIFO is rejected immediately (never hangs).
  const fifoStarted = Date.now();
  await assert.rejects(
    () => tools.get('grep').execute('g-fifo-direct', { pattern: 'MATCH_', path: 'blocking.fifo' }),
    /regular non-symlink|single-link/i,
  );
  assert.ok(Date.now() - fifoStarted < 3000, 'FIFO grep rejection must be immediate');

  // Directory grep skips hardlinks, .env, .env.*, environment_files, runs/foo/runs/private, and FIFOs.
  const dirGrep = await tools.get('grep').execute('g-dir', { pattern: 'MATCH_', path: '.' });
  const dirGrepText = dirGrep.content[0].text;
  assert.match(dirGrepText, /legit\.txt:1: MATCH_LEGIT/);
  assert.doesNotMatch(dirGrepText, /MATCH_HARDLINK_SECRET|MATCH_DOTENV|MATCH_ENV_FILES|MATCH_RUNS_PRIVATE/);

  // User-supplied --glob=.env cannot override security exclusions.
  const envGlobGrep = await tools.get('grep').execute('g-env-glob', { pattern: 'MATCH_', path: '.', glob: '.env*' });
  assert.doesNotMatch(envGlobGrep.content[0].text, /MATCH_DOTENV/);

  // ls and find hide forbidden subpaths (.env, environment_files, runs/foo/runs/private) and hardlinks/symlinks.
  const lsRes = await tools.get('ls').execute('ls-root', { path: '.' });
  assert.match(lsRes.content[0].text, /legit\.txt/);
  assert.doesNotMatch(lsRes.content[0].text, /\.env|environment_files|hardlinked\.txt|dangling-link\.txt/);
  const findRes = await tools.get('find').execute('find-all', { pattern: '*' });
  assert.match(findRes.content[0].text, /legit\.txt/);
  assert.doesNotMatch(findRes.content[0].text, /\.env|environment_files|runs\/foo\/runs\/private|hardlinked\.txt|dangling-link\.txt/);

  // 3. Dangling symlink rejected by unprivileged-fs-helper across read/write/stat/mkdir.
  assert.throws(
    () => executeJailedFsOp('writeFile', { root: ws, path: 'dangling-link.txt', content: 'overwrite' }),
    /symlink/i,
  );
  assert.throws(
    () => executeJailedFsOp('readFile', { root: ws, path: 'dangling-link.txt' }),
    /symlink/i,
  );
  assert.throws(
    () => executeJailedFsOp('mkdir', { root: ws, path: 'dangling-link.txt/sub' }),
    /symlink|unsafe directory/i,
  );
  // Atomic write sets 0o600 via fchmodSync before rename.
  executeJailedFsOp('writeFile', { root: ws, path: 'mode-check.txt', content: 'secret-ws' });
  assert.equal(fs.statSync(path.join(ws, 'mode-check.txt')).mode & 0o777, 0o600);

  // 4. Relative workspace paths in tool outputs (no host checkout/temp absolute path leakage!).
  const writeMsg = (await tools.get('write').execute('w-rel', { path: 'sub/rel.txt', content: 'alpha\n' })).content[0].text;
  assert.doesNotMatch(writeMsg, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(writeMsg, /sub\/rel\.txt/);
  const editMsg = (await tools.get('edit').execute('e-rel', { path: 'sub/rel.txt', edits: [{ oldText: 'alpha', newText: 'beta' }] })).content[0].text;
  assert.doesNotMatch(editMsg, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(editMsg, /sub\/rel\.txt/);
  // Long-line read fallback hint uses workspace-relative path, not host path!
  fs.writeFileSync(path.join(ws, 'sub', 'longline.txt'), 'Z'.repeat(60_000));
  const longRead = (await tools.get('read').execute('r-long', { path: 'sub/longline.txt' })).content[0].text;
  assert.match(longRead, /sub\/longline\.txt line 1/);
  assert.doesNotMatch(longRead, /Use bash/);
  assert.doesNotMatch(longRead, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  // 5. General fail-closed when parent is root without non-root identity + symlinked browser/tmp rejected.
  if (typeof process.geteuid === 'function' && process.geteuid() === 0) {
    const fakeBrowserRoot = path.join(root, 'gen-browser');
    fs.mkdirSync(path.join(fakeBrowserRoot, 'cwd'), { recursive: true });
    fs.mkdirSync(path.join(fakeBrowserRoot, 'tmp'), { recursive: true });
    assert.throws(
      () => createGeneralNativeTools({ runtime: { browserRoot: fakeBrowserRoot, identity: null } }),
      /non-root identity/i,
    );
    assert.throws(
      () => createGeneralNativeTools({ runtime: { browserRoot: fakeBrowserRoot, identity: { uid: 0, gid: 0 } } }),
      /non-root identity/i,
    );
    // Replace browser/tmp with a symlink to hostSecretDir -> rejected at init AND mid-session without reading hostSecretDir!
    const nobodyUid = lookupUid('nobody');
    if (nobodyUid !== null) {
      // Mid-session swap after createGeneralNativeTools succeeds:
      const genTools = new Map(createGeneralNativeTools({
        runtime: { browserRoot: fakeBrowserRoot, identity: { uid: nobodyUid, gid: nobodyUid }, deadline: Date.now() + 30_000 },
      }).map((tool) => [tool.name, tool]));
      fs.chmodSync(root, 0o711);
      fs.chmodSync(fakeBrowserRoot, 0o755);
      fs.chmodSync(path.join(fakeBrowserRoot, 'cwd'), 0o755);
      fs.chmodSync(path.join(fakeBrowserRoot, 'tmp'), 0o755);
      fs.symlinkSync(path.join(hostSecretDir, 'secret.txt'), path.join(fakeBrowserRoot, 'cwd', 'to-host-secret.txt'));
      await assert.rejects(
        () => genTools.get('read').execute('mid-link', { path: 'to-host-secret.txt' }),
        /symlink/i,
      );
      fs.rmdirSync(path.join(fakeBrowserRoot, 'tmp'));
      fs.symlinkSync(hostSecretDir, path.join(fakeBrowserRoot, 'tmp'));
      await assert.rejects(
        () => genTools.get('read').execute('mid-tmp-swap', { path: path.join(fakeBrowserRoot, 'tmp', 'secret.txt') }),
        /regular non-symlink directory/i,
      );
      assert.throws(
        () => createGeneralNativeTools({
          runtime: { browserRoot: fakeBrowserRoot, identity: { uid: nobodyUid, gid: nobodyUid }, deadline: Date.now() + 30_000 },
        }),
        /regular non-symlink directory/i,
      );
    }
  }

  // 6. Verify executeJailedGrep timeout path cleanly kills child if rg blocks (e.g. searching a FIFO via timeout).
  const fsOps = createJailedFsOperations({ root: ws });
  const fakeStatOps = {
    ...fsOps,
    ls: {
      ...fsOps.ls,
      // Simulate TOCTOU where stat saw a regular file right before target became a blocking FIFO.
      stat: async () => ({ isDirectory: () => false, isFile: () => true, size: 0, mtimeMs: 0 }),
    },
  };
  const timeoutStart = Date.now();
  await assert.rejects(
    () => executeJailedGrep({
      params: { pattern: 'x', path: 'blocking.fifo' },
      root: ws,
      fsOps: fakeStatOps,
      timeoutMs: 250,
    }),
    /timed out|Operation aborted|ripgrep/i,
  );
  assert.ok(Date.now() - timeoutStart < 5000, 'grep timeout must promptly terminate blocking FIFO read');
});
