import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ArcBridgeClient,
  ResidentArcBridgePool,
  assertOwnedBridgeWorkspace,
  parsePrewarmPoolSize,
} from '../src/arc/bridge-client.mjs';
import {
  ledgerBaseline,
  reconcileLedgerAccounting,
  summarizeExecutionLatency,
} from '../src/benchmark/execution-accounting.mjs';
import { EvidenceStore } from '../src/core/evidence-store.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
}

function writeSyntheticResidentBridge(root) {
  const bridgeDir = path.join(root, 'bridge');
  fs.mkdirSync(bridgeDir, { recursive: true });
  const scriptPath = path.join(bridgeDir, 'arc_bridge.py');
  fs.writeFileSync(scriptPath, String.raw`
import json, os, sys, time

# Verify provider secrets were stripped before entering bridge worker
if os.environ.get("OPENAI_API_KEY") or os.environ.get("GITHUB_TOKEN"):
    print(json.dumps({"ok": False, "error": "secret leaked into resident bridge"}), flush=True)
    sys.exit(2)

time.sleep(0.015)  # simulate cold-start runtime import overhead

open_environments = {}
lifecycles = {}
steps = {}
scorecard_games = []

def make_frame(handle):
    game_id = open_environments[handle]
    count = steps.get(handle, 0)
    return {
        "game_id": game_id,
        "frame": [[count, os.getpid() % 100]],
        "state": "WIN" if count >= 2 else "PLAYING",
        "levels_completed": 1 if count >= 2 else 0,
        "win_levels": 1,
        "guid": f"{game_id}-{handle}-{count}",
        "full_reset": False,
        "available_actions": ["ACTION1", "RESET"],
    }

for line in sys.stdin:
    req = json.loads(line)
    cmd = req.get("command")
    if cmd == "auth":
        resp = {"ok": True, "arc_auth": {"mode": "anonymous-auto", "keyAcquired": True, "pid": os.getpid()}}
    elif cmd == "list":
        resp = {"ok": True, "environments": [{"game_id": "g01-v1"}, {"game_id": "g02-v1"}, {"game_id": "g03-v1"}]}
    elif cmd == "open":
        handle = str(req.get("handle") or "default")
        game_id = str(req.get("game_id") or "")
        time.sleep(0.005)
        open_environments[handle] = game_id
        steps[handle] = 0
        lifecycles[handle] = {
            "state": "PLAYING",
            "gameplay_actions_forwarded": 0,
            "post_terminal_gameplay_actions": 0,
        }
        if game_id not in scorecard_games:
            scorecard_games.append(game_id)
        resp = {"ok": True, "game_id": game_id, "handle": handle, "frame": make_frame(handle)}
    elif cmd == "observe":
        handle = str(req.get("handle") or "default")
        if handle not in open_environments:
            resp = {"ok": False, "error": f"No environment is open for handle: {handle}"}
        else:
            resp = {"ok": True, "frame": make_frame(handle)}
    elif cmd == "step":
        handle = str(req.get("handle") or "default")
        if handle not in open_environments:
            resp = {"ok": False, "error": f"No environment is open for handle: {handle}"}
        else:
            steps[handle] = steps.get(handle, 0) + 1
            lifecycles[handle]["gameplay_actions_forwarded"] += 1
            frame = make_frame(handle)
            lifecycles[handle]["state"] = frame["state"]
            resp = {"ok": True, "frame": frame}
    elif cmd == "reset":
        handle = str(req.get("handle") or "default")
        if handle not in open_environments:
            resp = {"ok": False, "error": f"No environment is open for handle: {handle}"}
        else:
            time.sleep(0.004)
            steps[handle] = 0
            lifecycles[handle]["state"] = "PLAYING"
            resp = {"ok": True, "frame": make_frame(handle)}
    elif cmd == "lifecycle":
        handle = str(req.get("handle") or "default")
        if handle not in lifecycles:
            resp = {"ok": False, "error": f"No lifecycle for handle: {handle}"}
        else:
            resp = {"ok": True, "lifecycle": dict(lifecycles[handle])}
    elif cmd == "release":
        handle = str(req.get("handle") or "default")
        existed = handle in open_environments
        time.sleep(0.004)
        open_environments.pop(handle, None)
        lifecycles.pop(handle, None)
        steps.pop(handle, None)
        resp = {"ok": True, "handle": handle, "released": existed}
    elif cmd == "scorecard":
        resp = {
            "ok": True,
            "scorecard": {"games": list(scorecard_games), "count": len(scorecard_games)},
            "scorecard_session": {"started_at": "2026-12-09T00:00:00Z", "observed_at": "2026-12-09T00:01:00Z"},
        }
    elif cmd == "close":
        print(json.dumps({"ok": True}), flush=True)
        break
    else:
        resp = {"ok": False, "error": f"unknown command: {cmd}"}
    print(json.dumps(resp), flush=True)
`, { mode: 0o600 });
  return scriptPath;
}

test('pre-warmed resident bridge pool reuses worker PIDs, enforces handle reset & isolation, validates filesystem ownership, and tears down cleanly', async () => {
  assert.equal(parsePrewarmPoolSize({}), 0);
  assert.equal(parsePrewarmPoolSize({ AVO_BRIDGE_PREWARM_POOL: '0' }), 0);
  assert.equal(parsePrewarmPoolSize({ AVO_BRIDGE_PREWARM_POOL: '2' }), 2);
  assert.throws(() => parsePrewarmPoolSize({ AVO_BRIDGE_PREWARM_POOL: '9' }), /integer from 0 to 8/);
  assert.throws(() => parsePrewarmPoolSize({ AVO_BRIDGE_PREWARM_POOL: 'invalid' }), /integer from 0 to 8/);

  const root = makeTempDir('avo-resident-pool-');
  const outside = makeTempDir('avo-resident-outside-');
  const savedOpenAiKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = ['sk', 'test-must-not-enter-bridge'].join('-');
  try {
    writeSyntheticResidentBridge(root);

    // Filesystem boundary checks: reject symlinked script or symlinked cwd.
    const outsideScript = path.join(outside, 'evil.py');
    fs.writeFileSync(outsideScript, 'print("{}")\n');
    const symlinkScript = path.join(root, 'bridge', 'linked.py');
    fs.symlinkSync(outsideScript, symlinkScript);
    assert.throws(
      () => assertOwnedBridgeWorkspace({ cwd: root, script: 'bridge/linked.py' }),
      /symlink/,
    );
    fs.unlinkSync(symlinkScript);

    const pool = new ResidentArcBridgePool({
      python: 'python3',
      size: 1,
      cwd: root,
    });

    const prewarmTiming = await pool.prewarm();
    assert.equal(prewarmTiming.prewarmed, true);
    assert.equal(prewarmTiming.workersSpawned, 1);
    assert.ok(prewarmTiming.bridgeStartupMs >= 10, `expected startup >= 10ms, got ${prewarmTiming.bridgeStartupMs}`);
    assert.equal(prewarmTiming.bridgeResetMs, 0);
    const residentPid = prewarmTiming.workers[0].pid;
    assert.ok(Number.isInteger(residentPid) && residentPid > 0);

    const available = await pool.list();
    assert.equal(available.length, 3);

    // Game 1 lease
    const lease1 = await pool.acquireGame({ gameId: 'g01-v1', handle: 'slot-game-1' });
    assert.equal(lease1.workerPid, residentPid);
    assert.equal(lease1.reused, false);

    // Colliding active handle is rejected immediately without corrupting lease1.
    await assert.rejects(
      () => pool.acquireGame({ gameId: 'g02-v1', handle: 'slot-game-1' }),
      /already leased/,
    );
    await assert.rejects(
      () => pool.acquireGame({ gameId: 'g02-v1', handle: '../bad handle!' }),
      /handle must match/,
    );

    const g1Initial = await lease1.start();
    assert.equal(g1Initial.game_id, 'g01-v1');
    assert.deepEqual(g1Initial.frame[0], [0, residentPid % 100]);
    const g1Step1 = await lease1.step('ACTION1', {}, { text: 'step 1' });
    assert.equal(g1Step1.frame[0][0], 1);
    const g1Lifecycle = await lease1.lifecycle();
    assert.equal(g1Lifecycle.gameplay_actions_forwarded, 1);
    await lease1.release();

    // Post-release stale access on lease1 is deterministically blocked.
    await assert.rejects(() => lease1.observe(), /has been released/);
    await assert.rejects(() => lease1.step('ACTION1'), /has been released/);

    // Verify underlying worker actually released 'slot-game-1' in Python.
    await assert.rejects(
      () => pool.workers[0].client.request({ command: 'observe', handle: 'slot-game-1' }),
      /No environment is open for handle: slot-game-1/,
    );

    // Game 2 reuses the SAME pre-warmed resident worker PID with freshly reset handle & lifecycle!
    const lease2 = await pool.acquireGame({ gameId: 'g02-v1', handle: 'slot-game-1' });
    assert.equal(lease2.workerPid, residentPid, 'must reuse resident bridge worker process');
    assert.equal(lease2.reused, true);
    const g2Initial = await lease2.start();
    assert.equal(g2Initial.game_id, 'g02-v1');
    assert.equal(g2Initial.frame[0][0], 0, 'step counter reset deterministically between games');
    const g2Lifecycle = await lease2.lifecycle();
    assert.equal(g2Lifecycle.gameplay_actions_forwarded, 0, 'lifecycle reset deterministically between games');
    await lease2.reset({ text: 'explicit episode reset' });
    await lease2.step('ACTION1');
    await lease2.step('ACTION1');
    const scorecards = await pool.allScorecardEvidence();
    assert.deepEqual(scorecards[0].scorecard.games, ['g01-v1', 'g02-v1']);
    await lease2.close();

    const finalSnap = pool.timingSnapshot();
    assert.equal(finalSnap.workersSpawned, 1);
    assert.equal(finalSnap.gamesServed, 2);
    assert.equal(finalSnap.reusedAcquisitions, 1);
    assert.equal(finalSnap.bridgeStartupMs, prewarmTiming.bridgeStartupMs, 'no second cold-start incurred');
    assert.ok(finalSnap.bridgeResetMs >= 10, `expected inter-game reset timing >= 10ms, got ${finalSnap.bridgeResetMs}`);

    // Clean process teardown: worker PID must exit completely after pool.close().
    await pool.close();
    assert.throws(() => process.kill(residentPid, 0), /ESRCH/, 'resident bridge worker must be terminated cleanly');

    // Direct ArcBridgeClient.releaseHandle test
    const singleClient = new ArcBridgeClient({ python: 'python3', cwd: root });
    try {
      await singleClient.prewarm();
      const singlePid = singleClient.child.pid;
      const tracked = await singleClient.openTracked('g03-v1', 'direct-handle');
      await tracked.step('ACTION1');
      const released = await singleClient.releaseHandle('direct-handle');
      assert.equal(released.released, true);
      await assert.rejects(() => tracked.observe(), /No environment is open for handle: direct-handle/);
      assert.ok(singleClient.timingSnapshot().bridgeStartupMs > 0);
      assert.ok(singleClient.timingSnapshot().bridgeResetMs >= 0);
      await singleClient.close();
      assert.throws(() => process.kill(singlePid, 0), /ESRCH/);
    } finally {
      await singleClient.close();
    }
  } finally {
    if (savedOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = savedOpenAiKey;
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('execution-accounting separates bridgeStartupMs and bridgeResetMs from providerLatencyMs while preserving legacy fields', () => {
  const root = makeTempDir('avo-accounting-split-');
  try {
    const g1Store = new EvidenceStore(path.join(root, 'evidence'), 'g01', { authorityRoot: root }).load();
    g1Store.append({ type: 'initial-observation', attemptId: 'attempt-000001', observation: {} });
    g1Store.append({ type: 'environment-action', attemptId: 'attempt-000001', observation: {} });
    g1Store.append({ type: 'environment-reset', attemptId: 'attempt-000001', observation: {} });

    const g2Store = new EvidenceStore(path.join(root, 'evidence'), 'g02', { authorityRoot: root }).load();
    g2Store.append({ type: 'environment-action', attemptId: 'attempt-000001', observation: {} });

    // 1. Legacy caller without timings keeps unmeasured latency fields explicitly null (never fabricated 0).
    const legacy = reconcileLedgerAccounting({ memoryDir: root, gameIds: ['g01', 'g02'] });
    assert.equal(legacy.coverage, 'complete');
    assert.equal(legacy.environmentActions, 3);
    assert.equal(legacy.gameplayActions, 2);
    assert.equal(legacy.resets, 1);
    assert.equal(legacy.bridgeStartupMs, null);
    assert.equal(legacy.bridgeResetMs, null);
    assert.equal(legacy.providerLatencyMs, null);
    assert.equal(legacy.games[0].bridgeStartupMs, null);
    assert.equal(legacy.games[0].bridgeResetMs, null);
    assert.equal(legacy.games[0].providerLatencyMs, null);

    // 2. Split timing accounting with pool-level startup + per-game reset + per-game modelLatencyMs.
    const baseline = ledgerBaseline({ memoryDir: root, gameIds: ['g01', 'g02'] });
    assert.deepEqual(baseline, { g01: 3, g02: 1 });

    const accounted = reconcileLedgerAccounting({
      memoryDir: root,
      gameIds: ['g01', 'g02'],
      timings: {
        bridgeStartupMs: 185,
        games: [
          { gameId: 'g01', bridgeStartupMs: 0, bridgeResetMs: 24, modelLatencyMs: 1420 },
          { gameId: 'g02', bridgeStartupMs: 0, bridgeResetMs: 19, providerLatencyMs: 980 },
        ],
      },
    });

    assert.equal(accounted.bridgeStartupMs, 185);
    assert.equal(accounted.bridgeResetMs, 43);
    assert.equal(accounted.providerLatencyMs, 2400);
    assert.deepEqual(
      accounted.games.map((g) => ({
        gameId: g.gameId,
        bridgeStartupMs: g.bridgeStartupMs,
        bridgeResetMs: g.bridgeResetMs,
        providerLatencyMs: g.providerLatencyMs,
      })),
      [
        { gameId: 'g01', bridgeStartupMs: 0, bridgeResetMs: 24, providerLatencyMs: 1420 },
        { gameId: 'g02', bridgeStartupMs: 0, bridgeResetMs: 19, providerLatencyMs: 980 },
      ],
    );

    // Partial per-game provider latency without an explicit run total remains null rather than a partial sum.
    const partialLatency = summarizeExecutionLatency({
      bridgeStartupMs: 120,
      games: { g01: { bridgeResetMs: 15, modelLatencyMs: 500 }, g02: { bridgeResetMs: 12 } },
    }, ['g01', 'g02']);
    assert.equal(partialLatency.bridgeStartupMs, 120);
    assert.equal(partialLatency.bridgeResetMs, 27);
    assert.equal(partialLatency.providerLatencyMs, null);

    // Negative or NaN durations fail closed.
    assert.throws(
      () => summarizeExecutionLatency({ bridgeStartupMs: -5 }, ['g01']),
      /finite non-negative number/,
    );
    assert.throws(
      () => summarizeExecutionLatency({ games: { g01: { providerLatencyMs: Number.NaN } } }, ['g01']),
      /finite non-negative number/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
