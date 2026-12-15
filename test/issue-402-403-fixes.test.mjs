import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';

import { AvoArcAgent } from '../src/core/avo-agent-base.mjs';
import { WorkspaceSandbox } from '../src/core/workspace.mjs';
import { boundTranscript, createPiSdkLoop, transcriptPolicySource } from '../src/loop/pi-sdk.mjs';
import { requestWorkspaceOwner } from '../src/local/workspace-owner-client.mjs';
import { fixtureRuntime } from './support/general-browser.mjs';
import { withLoopback, sendToolCall } from './support/responses-loopback.mjs';
import { providerCapabilities } from './support/provider.mjs';

function makeAgent(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avo-402-403-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const frame = (overrides = {}) => ({
    game_id: 'fix-test-v1',
    frame: [[0, 1], [1, 0]],
    state: 'PLAYING',
    levels_completed: 0,
    win_levels: 1,
    guid: 'guid-fix',
    available_actions: ['ACTION1', 'ACTION2'],
    ...overrides,
  });
  const environment = options.environment ?? {
    async start() { return frame(); },
    async step() { return frame({ frame: [[1, 1], [0, 0]] }); },
    async reset() { return frame({ full_reset: false }); },
  };
  const agent = new AvoArcAgent({
    gameId: 'fix-test-v1',
    environment,
    loop: options.loop ?? { kind: 'test', async run() { return { error: null }; } },
    captureScorecard: false,
    config: {
      maxActions: 20,
      stallWindow: 8,
      memoryDir: path.join(root, 'memory'),
      workspaceDir: path.join(root, 'workspace'),
      workspaceMode: options.workspaceMode ?? 'files-only',
      ...(options.policyProfile ? { policyProfile: options.policyProfile } : {}),
      toolResultMaxChars: options.toolResultMaxChars ?? 24_000,
      ...(options.config ?? {}),
    },
  });
  return { root, agent, frame };
}

test('#402 toolRecoveryHint handles trajectory_frames_read, artifact_read, browser_exec/screenshot, and workspace_list without altering transcriptPolicySource', () => {
  const digest = crypto.createHash('sha256').update(transcriptPolicySource()).digest('hex');
  assert.equal(digest, '967486e5522516a1f8abfefd9887a470dfe768ed9e47a3d289e0f7dbcedbc40a');

  const task = { role: 'user', content: [{ type: 'text', text: 'task' }], timestamp: 0 };
  const pair = (id, toolName, details = {}) => ([
    { role: 'assistant', content: [{ type: 'toolCall', id, name: toolName, arguments: {} }], timestamp: 1 },
    { role: 'toolResult', toolCallId: id, toolName, content: [{ type: 'text', text: `payload-${id}` }], details, timestamp: 2 },
  ]);

  const messages = [
    task,
    ...pair('c-tf-actions', 'trajectory_frames_read', { view: 'actions', nextRequest: { view: 'actions', startSequence: 9, limit: 8 } }),
    ...pair('c-tf-frame', 'trajectory_frames_read', { view: 'frame', evidenceRef: 'evidence-000002-abcdef123456', nextRequest: { view: 'frame', ref: 'evidence-000002-abcdef123456', frameIndex: 1, offset: 4000 } }),
    ...pair('c-art', 'artifact_read', { ref: 'artifact-run1-abc123', offset: 6000, contentSha256: 'a'.repeat(64), nextOffset: 12000, nextRequest: { tool: 'artifact_read', arguments: { ref: 'artifact-run1-abc123', offset: 12000, expectedSha256: 'a'.repeat(64) } } }),
    ...pair('c-bexec', 'browser_exec', { refs: ['artifact-run1-stdout1', 'artifact-run1-stderr1'] }),
    ...pair('c-bshot', 'browser_screenshot', { refs: ['artifact-run1-stdout2', 'artifact-run1-png2'] }),
    ...pair('c-wlist', 'workspace_list', { files: [] }),
    ...pair('c-recent-1', 'observe', {}),
    ...pair('c-recent-2', 'observe', { evidenceRef: 'evidence-000099-000000000000' }),
  ];

  const bounded = boundTranscript(messages, { recentToolResults: 2, maxMessages: 160 });
  const textOf = (id) => bounded.find((m) => m.toolCallId === id)?.content?.[0]?.text || '';

  const tfActions = textOf('c-tf-actions');
  assert.match(tfActions, /trajectory_frames_read/);
  assert.match(tfActions, /\.read-allowance\.json/);
  assert.doesNotMatch(tfActions, /mutate durable state/);
  assert.doesNotMatch(tfActions, /trajectory_read/);

  const tfFrame = textOf('c-tf-frame');
  assert.match(tfFrame, /trajectory_frames_read/);
  assert.match(tfFrame, /evidence-000002-abcdef123456/);
  assert.match(tfFrame, /nextRequest/);
  assert.match(tfFrame, /\.read-allowance\.json/);
  assert.doesNotMatch(tfFrame, /trajectory_read\b/);

  const art = textOf('c-art');
  assert.match(art, /artifact_read/);
  assert.match(art, /artifact-run1-abc123/);
  assert.match(art, /offset=6000/);
  assert.match(art, /expectedSha256=a{64}/);
  assert.match(art, /"offset":12000/);
  assert.doesNotMatch(art, /mutate durable state/);

  const bexec = textOf('c-bexec');
  assert.match(bexec, /artifact_read/);
  assert.match(bexec, /artifact-run1-stdout1/);
  assert.match(bexec, /artifact-run1-stderr1/);
  assert.match(bexec, /do not repeat browser_exec/);

  const bshot = textOf('c-bshot');
  assert.match(bshot, /artifact_read/);
  assert.match(bshot, /artifact-run1-png2/);
  assert.match(bshot, /do not repeat browser_screenshot/);

  const wlist = textOf('c-wlist');
  assert.match(wlist, /workspace_list/);
  assert.doesNotMatch(wlist, /narrower bounds/);
  assert.doesNotMatch(wlist, /mutate durable state/);
});

test('#402 trajectory_read oversize error mentions part=region while keeping schema limit maximum=8', async (t) => {
  const bigGrid = Array.from({ length: 64 }, () => Array.from({ length: 64 }, () => 12));
  const { agent } = makeAgent(t, {
    toolResultMaxChars: 4000,
    environment: {
      async start() {
        return { game_id: 'fix-test-v1', frame: bigGrid, state: 'PLAYING', levels_completed: 0, win_levels: 1, guid: 'g', available_actions: ['ACTION1'] };
      },
    },
  });
  await agent.initialize();
  const readTool = agent.tools().find((tool) => tool.name === 'trajectory_read');
  assert.equal(readTool.parameters.properties.limit.maximum, 8);
  await assert.rejects(
    readTool.execute({ ref: agent.currentObservationRef, part: 'event' }),
    /part=before, part=after, or part=region/,
  );
});

test('#402 browser_exec bounded UTF-8 head avoids U+FFFD on multibyte boundary and stays under preview cap', async () => {
  const r = fixtureRuntime({ B: 24000 });
  try {
    // 3-byte '中' + 4-byte '😀' = 7 bytes repeated; 2048 % 7 = 4 (splits '😀').
    const out = await r.exec("import sys; sys.stdout.write(('中😀' * 50000) + 'TAIL_END')");
    assert.equal(out.details.ok, true);
    const parsed = JSON.parse(out.text);
    assert.equal(parsed.stdoutHead.includes('\uFFFD'), false, 'stdoutHead must not contain U+FFFD');
    assert.equal(parsed.stdout.includes('\uFFFD'), false, 'stdout tail must not contain U+FFFD');
    assert.ok(parsed.stdoutHead.length > 0 && parsed.stdoutHead.length <= 1200);
    assert.ok(parsed.stdoutHead.length + parsed.stdout.length + parsed.stderr.length <= 3200);
    assert.match(parsed.stdout, /TAIL_END$/);
  } finally {
    await r.close();
  }
});

test('#402 workspace walkSafe sorts deterministically, keeps list() as Array, and exposes listDetailed() truncation metadata', async (t) => {
  const { agent } = makeAgent(t, { workspaceMode: 'files-only', policyProfile: 'current-v1' });
  const ws = agent.workspace;
  ws.write('b.txt', 'b');
  ws.write('a.txt', 'a');
  const rawList = ws.list();
  assert.ok(Array.isArray(rawList));
  assert.deepEqual(rawList.map((e) => e.path), ['a.txt', 'b.txt']);
  const smallDetailed = ws.listDetailed();
  assert.equal(smallDetailed.truncated, false);
  assert.deepEqual(smallDetailed.truncatedReasons, []);

  const listTool = agent.tools().find((tool) => tool.name === 'workspace_list');
  const smallRes = await listTool.execute({});
  assert.deepEqual(JSON.parse(smallRes.text).map((e) => e.path), ['a.txt', 'b.txt']);
  assert.equal(smallRes.details.truncated, false);

  fs.truncateSync(path.join(ws.root, 'b.txt'), 8 * 1024 * 1024);
  const overBytes = ws.listDetailed();
  assert.deepEqual(overBytes.files.map((e) => e.path), ['a.txt']);
  assert.deepEqual(overBytes.truncatedReasons, ['max-bytes']);
  fs.truncateSync(path.join(ws.root, 'b.txt'), 1);

  // Exceed MAX_LIST_ENTRIES (500) and MAX_LIST_DEPTH (8)
  for (let i = 0; i < 505; i += 1) {
    const name = `f-${String(i).padStart(4, '0')}.txt`;
    fs.writeFileSync(path.join(ws.root, name), 'x');
  }
  const overEntries = ws.listDetailed();
  assert.equal(overEntries.files.length, 500);
  assert.equal(overEntries.truncated, true);
  assert.ok(overEntries.truncatedReasons.includes('max-entries'));
  assert.equal(overEntries.files[0].path, 'a.txt');
  assert.equal(overEntries.files[1].path, 'b.txt');
  assert.equal(overEntries.files[2].path, 'f-0000.txt');
  assert.equal(overEntries.files[499].path, 'f-0497.txt');

  const truncRes = await listTool.execute({});
  assert.equal(truncRes.details.truncated, true);
  assert.ok(truncRes.details.truncatedReasons.includes('max-entries'));
  assert.match(truncRes.text.slice(0, agent.toolResultMaxChars), /WORKSPACE_LIST_TRUNCATED/);

  // Depth truncation in a clean workspace
  const depthRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'avo-depth-'));
  t.after(() => fs.rmSync(depthRoot, { recursive: true, force: true }));
  const depthWs = new WorkspaceSandbox({ root: depthRoot, gameId: 'depth', mode: 'files-only' });
  let cur = depthWs.root;
  for (let d = 0; d <= 9; d += 1) {
    cur = path.join(cur, `d${d}`);
    fs.mkdirSync(cur);
  }
  fs.writeFileSync(path.join(cur, 'deep.txt'), 'deep');
  fs.writeFileSync(path.join(depthWs.root, 'top.txt'), 'top');
  const depthDetailed = depthWs.listDetailed();
  assert.equal(depthDetailed.truncated, true);
  assert.deepEqual(depthDetailed.truncatedReasons, ['max-depth']);
  assert.deepEqual(depthDetailed.files.map((e) => e.path), ['top.txt']);
});

test('#402 safe-boundary ARC AbortSignal cancels before dispatch and between act_sequence steps without aborting in-flight step RPC', async (t) => {
  let stepCalls = 0;
  const controller = new AbortController();
  const { agent, frame } = makeAgent(t, {
    policyProfile: 'current-v1',
    environment: {
      async start() { return frame(); },
      async step(action) {
        stepCalls += 1;
        // Simulate abort arriving while step 1 is already in-flight!
        if (stepCalls === 1) {
          controller.abort();
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        return frame({ frame: [[stepCalls, 1], [0, 0]] });
      },
      async reset() {
        stepCalls += 100;
        return frame();
      },
    },
  });
  await agent.initialize();

  // In-flight step 1 MUST complete & commit; step 2 MUST be skipped as CANCELLED.
  const seqRes = await agent.actSequence({
    steps: [{ action: 'ACTION1' }, { action: 'ACTION2' }],
  }, controller.signal);
  assert.equal(stepCalls, 1, 'in-flight step 1 completes; step 2 must not dispatch');
  assert.equal(agent.actions, 1);
  assert.equal(seqRes.details.executed.length, 1);
  assert.equal(seqRes.details.skipped.length, 1);
  assert.equal(seqRes.details.skipped[0].reason, 'CANCELLED');
  assert.equal(seqRes.details.stopReason, 'CANCELLED');
  assert.equal(seqRes.details.ok, false);

  // Pre-aborted act / reset must NOT dispatch or inflate rejectedCommands.
  const preRejected = agent.rejectedCommands;
  const actRes = await agent.act({ action: 'ACTION1' }, null, controller.signal);
  assert.equal(actRes.details.cancelled, true);
  assert.equal(actRes.details.code, 'ACTION_CANCELLED');
  const resetRes = await agent.reset({ rationale: 'try' }, controller.signal);
  assert.equal(resetRes.details.cancelled, true);
  assert.equal(resetRes.details.code, 'RESET_CANCELLED');
  assert.equal(stepCalls, 1);
  assert.equal(agent.rejectedCommands, preRejected);
});

test('#402 ARC AbortSignal cancels running workspace_python and requestWorkspaceOwner socket', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avo-abort-py-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fakeRuntime = path.join(root, 'sleep-runtime');
  fs.writeFileSync(fakeRuntime, `#!/usr/bin/env node
if (process.argv[2] === 'rm') process.exit(0);
setTimeout(() => console.log(JSON.stringify({ ok: true, stdout: 'late', stderr: '', error: null })), 30000);
`, { mode: 0o700 });
  const ws = new WorkspaceSandbox({ root, gameId: 'abort-py', mode: 'isolated-python', containerRuntime: fakeRuntime, timeoutMs: 30_000 });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 50);
  const started = Date.now();
  await assert.rejects(ws.runPython('import time; time.sleep(30)', null, { signal: controller.signal }), /aborted/);
  assert.ok(Date.now() - started < 5000, 'abort should cancel promptly');

  // Verify requestWorkspaceOwner closes socket on abort (which triggers server abort.abort()).
  let serverSocketClosed = false;
  const sockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avo-sock-'));
  t.after(() => fs.rmSync(sockDir, { recursive: true, force: true }));
  const server = net.createServer((socket) => {
    socket.resume();
    socket.once('close', () => { serverSocketClosed = true; });
  });
  await new Promise((resolve) => server.listen(path.join(sockDir, 'control.sock'), resolve));
  t.after(() => server.close());
  const ownerController = new AbortController();
  setTimeout(() => ownerController.abort(), 40);
  await assert.rejects(
    requestWorkspaceOwner({ pid: process.pid, group: process.pid, directory: sockDir, id: 'a'.repeat(32) }, { kind: 'run' }, { signal: ownerController.signal }),
    /aborted/,
  );
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(serverSocketClosed, true);
});

test('#402 ARC Pi SDK loop stops immediately on AbortSignal during tool turn without dispatching a second provider request', async (t) => {
  const controller = new AbortController();
  const { agent, frame } = makeAgent(t, {
    policyProfile: 'current-v1',
    environment: {
      async start() { return frame(); },
      async step() {
        controller.abort();
        return frame({ frame: [[2, 2], [2, 2]] });
      },
      async lifecycle() {
        return { gameplay_actions_forwarded: 1, post_terminal_gameplay_actions: 0 };
      },
    },
  });
  await withLoopback((index, response) => {
    sendToolCall(response, { responseId: `r${index}`, callId: `c${index}`, name: 'act', args: { action: 'ACTION1' } });
  }, async ({ url, bodies }) => {
    agent.loop = await createPiSdkLoop({
      provider: { baseUrl: url, apiKey: 'synthetic-key', model: 'abort-model', reasoningEffort: 'high', capabilities: providerCapabilities('high') },
      workspaceMode: 'files-only',
      policyProfile: 'current-v1',
      maxOuterTurns: 10,
      toolResultMaxChars: 24_000,
    });
    const result = await agent.run({ signal: controller.signal });
    assert.equal(bodies.length, 1, 'aborted ARC loop must not dispatch a follow-up request');
    assert.equal(agent.actions, 1, 'in-flight action committed cleanly');
    assert.equal(result.error, 'run aborted');
    assert.equal(result.terminationReason, null);
  });
});

test('#403 workspace_python preserves STDERR tail traceback, STDOUT head+tail, and truncation markers within toolResultMaxChars', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avo-py-tail-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const hugeStdout = `STDOUT_HEAD_MARKER\n${'A'.repeat(35_000)}\nSTDOUT_TAIL_MARKER`;
  const traceback = `Traceback (most recent call last):\n  File "<workspace>", line 42, in <module>\n    boom()\nValueError: CRITICAL_TAIL_SENTINEL`;
  const fakeRuntime = path.join(root, 'fake-py');
  fs.writeFileSync(fakeRuntime, `#!/usr/bin/env node
process.stdin.resume();
process.stdin.on('end', () => {
  console.log(JSON.stringify(${JSON.stringify({
    ok: false,
    stdout: hugeStdout,
    stderr: traceback,
    error: 'ValueError: CRITICAL_TAIL_SENTINEL',
    stdoutTruncated: false,
    stderrTruncated: false,
  })}));
});
`, { mode: 0o700 });

  const { agent } = makeAgent(t, {
    workspaceMode: 'isolated-python',
    policyProfile: 'current-v1',
    toolResultMaxChars: 24_000,
    config: { workspaceContainerRuntime: fakeRuntime },
  });
  const pyTool = agent.tools().find((tool) => tool.name === 'workspace_python');
  const res = await pyTool.execute({ code: 'boom()' });
  assert.ok(res.text.length <= 24_000, `length=${res.text.length}`);
  assert.match(res.text, /^PYTHON_ERROR: ValueError: CRITICAL_TAIL_SENTINEL/);
  assert.match(res.text, /STDOUT_HEAD_MARKER/);
  assert.match(res.text, /STDOUT_TAIL_MARKER/);
  assert.match(res.text, /File "<workspace>", line 42/);
  assert.match(res.text, /ValueError: CRITICAL_TAIL_SENTINEL/);
  assert.match(res.text, /STDOUT_TRUNCATED$/);

  // Also test huge stderr (>40k) keeping tail frame + both truncation markers.
  const hugeStderr = `${'noise\n'.repeat(8000)}${traceback}`;
  fs.writeFileSync(fakeRuntime, `#!/usr/bin/env node
process.stdin.resume();
process.stdin.on('end', () => {
  console.log(JSON.stringify(${JSON.stringify({
    ok: false,
    stdout: hugeStdout,
    stderr: hugeStderr,
    error: 'ValueError: CRITICAL_TAIL_SENTINEL',
    stdoutTruncated: false,
    stderrTruncated: false,
  })}));
});
`, { mode: 0o700 });
  const res2 = await pyTool.execute({ code: 'boom()' });
  assert.ok(res2.text.length <= 24_000, `length=${res2.text.length}`);
  assert.match(res2.text, /\[\.\.\.stderr head omitted\.\.\.\]/);
  assert.match(res2.text, /ValueError: CRITICAL_TAIL_SENTINEL/);
  assert.match(res2.text, /STDOUT_TRUNCATED\nSTDERR_TRUNCATED$/);
});
