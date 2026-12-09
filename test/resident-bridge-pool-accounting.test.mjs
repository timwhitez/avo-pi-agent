import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ArcBridgeClient,
  ResidentArcBridgePool,
  assertOwnedBridgeWorkspace,
  createPooledGameOpener,
  parsePrewarmPoolSize,
} from '../src/arc/bridge-client.mjs';
import {
  extractReportExecutionTimings,
  ledgerBaseline,
  reconcileLedgerAccounting,
  summarizeExecutionLatency,
} from '../src/benchmark/execution-accounting.mjs';
import { extractGameRecords } from '../src/benchmark/report-records.mjs';
import {
  evaluateScorecardCoverage,
  hashExecutionId,
  normalizeScorecardSnapshot,
} from '../src/benchmark/scorecard-evidence.mjs';
import { spawn } from 'node:child_process';
import { EvidenceStore } from '../src/core/evidence-store.mjs';
import { providerEnvironment } from './support/provider.mjs';
import { sendToolCall, withLoopback } from './support/responses-loopback.mjs';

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

    // [P3] #6: versionedGameId <-> short gameId normalization & extractReportExecutionTimings
    const syntheticReport = {
      schemaVersion: 2,
      runId: 'run-400',
      kind: 'official-public-environments',
      bridgeTiming: {
        mode: 'resident-pool',
        prewarmed: true,
        bridgeStartupMs: 140,
        bridgeResetMs: 38,
        games: {
          'g01-00000001': { bridgeStartupMs: 0, bridgeResetMs: 21 },
          'g02-00000002': { bridgeStartupMs: 0, bridgeResetMs: 17 },
        },
      },
      results: [
        {
          gameId: 'g01',
          versionedGameId: 'g01-00000001',
          state: 'WIN',
          levelsCompleted: 1,
          totalLevels: 1,
          actions: 2,
          outerTurns: 2,
          gameplayActions: 1,
          resets: 1,
          rejectedCommands: 0,
          terminalRejectedCommands: 0,
          postTerminalGameplayActions: 0,
          fullResets: 0,
          actionSequences: 0,
          sequenceActionsRequested: 0,
          sequenceActionsExecuted: 0,
          sequenceActionsSkipped: 0,
          sequenceCancellations: 0,
          memoryClaimsProposed: 0,
          memoryClaimsConfirmed: 0,
          memoryClaimsCorrected: 0,
          memoryClaimsSurfaced: 0,
          episodeId: 'episode-000001',
          won: true,
          loop: 'pi-sdk',
          mechanismMetrics: { modelLatencyMs: 730 },
        },
        {
          gameId: 'g02',
          versionedGameId: 'g02-00000002',
          state: 'GAME_OVER',
          levelsCompleted: 0,
          totalLevels: 1,
          actions: 1,
          outerTurns: 1,
          gameplayActions: 1,
          resets: 0,
          rejectedCommands: 0,
          terminalRejectedCommands: 0,
          postTerminalGameplayActions: 0,
          fullResets: 0,
          actionSequences: 0,
          sequenceActionsRequested: 0,
          sequenceActionsExecuted: 0,
          sequenceActionsSkipped: 0,
          sequenceCancellations: 0,
          memoryClaimsProposed: 0,
          memoryClaimsConfirmed: 0,
          memoryClaimsCorrected: 0,
          memoryClaimsSurfaced: 0,
          episodeId: 'episode-000001',
          won: false,
          loop: 'pi-sdk',
          mechanismMetrics: { modelLatencyMs: 510 },
        },
      ],
    };

    // bridgeTiming must not be mistaken for game records by extractGameRecords().
    assert.equal(extractGameRecords({ bridgeTiming: syntheticReport.bridgeTiming }).length, 0);

    const extractedTimings = extractReportExecutionTimings(syntheticReport);
    const normalizedAccounting = reconcileLedgerAccounting({
      memoryDir: root,
      gameIds: ['g01', 'g02'],
      timings: extractedTimings,
    });
    assert.equal(normalizedAccounting.bridgeStartupMs, 140);
    assert.equal(normalizedAccounting.bridgeResetMs, 38);
    assert.equal(normalizedAccounting.providerLatencyMs, 1240);
    assert.deepEqual(
      normalizedAccounting.games.map((g) => [g.gameId, g.bridgeResetMs, g.providerLatencyMs]),
      [
        ['g01', 21, 730],
        ['g02', 17, 510],
      ],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('[P1] ResidentArcBridgePool(size >= 2) multiplexes concurrent handle leases on ONE shared Arcade session accepted by evaluateScorecardCoverage()', async () => {
  const root = makeTempDir('avo-resident-single-session-');
  try {
    const bridgeDir = path.join(root, 'bridge');
    fs.mkdirSync(bridgeDir, { recursive: true });
    fs.writeFileSync(path.join(bridgeDir, 'arc_bridge.py'), String.raw`
import json, os, sys

SESSION_CARD_ID = f"single-arcade-card-{os.getpid()}"
open_envs = {}
lifecycles = {}
runs_by_game = {}

def current_frame(handle):
    info = open_envs[handle]
    return {
        "game_id": info["game_id"],
        "frame": [[info["actions"]]],
        "state": info["state"],
        "levels_completed": info["levels_completed"],
        "total_levels": 1,
        "guid": info["guid"],
        "full_reset": False,
        "available_actions": ["ACTION1", "RESET"],
    }

for line in sys.stdin:
    req = json.loads(line)
    cmd = req.get("command")
    if cmd == "auth":
        resp = {"ok": True, "arc_auth": {"mode": "anonymous-auto", "keyAcquired": True}}
    elif cmd == "open":
        handle = str(req.get("handle") or "default")
        gid = str(req["game_id"])
        run_list = runs_by_game.setdefault(gid, [])
        guid = f"{gid}-guid-{len(run_list) + 1}"
        entry = {
            "id": gid,
            "guid": guid,
            "score": 0,
            "levels_completed": 0,
            "actions": 0,
            "resets": 0,
            "state": "PLAYING",
            "completed": False,
        }
        run_list.append(entry)
        open_envs[handle] = {"game_id": gid, "guid": guid, "actions": 0, "levels_completed": 0, "state": "PLAYING", "entry": entry}
        lifecycles[handle] = {"state": "PLAYING", "gameplay_actions_forwarded": 0, "post_terminal_gameplay_actions": 0}
        resp = {"ok": True, "game_id": gid, "handle": handle, "frame": current_frame(handle)}
    elif cmd == "step":
        handle = str(req.get("handle") or "default")
        info = open_envs[handle]
        info["actions"] += 1
        info["levels_completed"] = 1
        info["state"] = "WIN"
        info["entry"]["actions"] = info["actions"]
        info["entry"]["levels_completed"] = 1
        info["entry"]["state"] = "WIN"
        info["entry"]["completed"] = True
        info["entry"]["score"] = 100
        lifecycles[handle]["gameplay_actions_forwarded"] += 1
        lifecycles[handle]["state"] = "WIN"
        resp = {"ok": True, "frame": current_frame(handle)}
    elif cmd == "lifecycle":
        handle = str(req.get("handle") or "default")
        resp = {"ok": True, "lifecycle": dict(lifecycles[handle])}
    elif cmd == "release":
        handle = str(req.get("handle") or "default")
        existed = handle in open_envs
        open_envs.pop(handle, None)
        lifecycles.pop(handle, None)
        resp = {"ok": True, "handle": handle, "released": existed}
    elif cmd == "scorecard":
        envs = []
        total_actions = 0
        total_levels_completed = 0
        for gid, runs in sorted(runs_by_game.items()):
            lc = max(r["levels_completed"] for r in runs)
            done = any(r["completed"] for r in runs)
            total_actions += sum(r["actions"] for r in runs)
            total_levels_completed += lc
            envs.append({
                "id": gid,
                "level_count": 1,
                "levels_completed": lc,
                "completed": done,
                "runs": runs,
            })
        resp = {
            "ok": True,
            "scorecard": {
                "card_id": SESSION_CARD_ID,
                "score": 100.0,
                "total_environments": len(envs),
                "total_actions": total_actions,
                "total_levels_completed": total_levels_completed,
                "total_levels": len(envs),
                "environments": envs,
            },
            "scorecard_session": {
                "started_at": "2026-12-09T00:00:00.000Z",
                "observed_at": "2026-12-09T00:01:00.000Z",
            },
        }
    elif cmd == "close":
        print(json.dumps({"ok": True}), flush=True)
        break
    else:
        resp = {"ok": False, "error": f"unsupported: {cmd}"}
    print(json.dumps(resp), flush=True)
`, { mode: 0o600 });

    const pool = new ResidentArcBridgePool({ python: 'python3', size: 2, cwd: root });
    try {
      const snap = await pool.prewarm();
      assert.equal(snap.workersSpawned, 1, 'size=2 must pre-warm ONE shared resident Python bridge');
      assert.equal(snap.maxConcurrentLeases, 2);
      const sharedPid = snap.workers[0].pid;

      // Acquire 2 concurrent game leases simultaneously on the same shared bridge PID!
      const [leaseA, leaseB] = await Promise.all([
        pool.acquireGame({ gameId: 'g01-00000001', handle: 'game-0-g01' }),
        pool.acquireGame({ gameId: 'g02-00000002', handle: 'game-1-g02' }),
      ]);
      assert.equal(leaseA.workerPid, sharedPid);
      assert.equal(leaseB.workerPid, sharedPid);

      const [initA, initB] = await Promise.all([leaseA.start(), leaseB.start()]);
      const [winA, winB] = await Promise.all([leaseA.step('ACTION1'), leaseB.step('ACTION1')]);
      assert.equal(winA.state, 'WIN');
      assert.equal(winB.state, 'WIN');
      await Promise.all([leaseA.release(), leaseB.release()]);

      // Third game reuses a slot on the same resident session.
      const leaseC = await pool.acquireGame({ gameId: 'g03-00000003', handle: 'game-2-g03' });
      assert.equal(leaseC.workerPid, sharedPid);
      assert.equal(leaseC.reused, true);
      const initC = await leaseC.start();
      await leaseC.step('ACTION1');
      await leaseC.release();

      const rawScorecards = await pool.allScorecardEvidence();
      assert.equal(rawScorecards.length, 1, 'all multiplexed games belong to one official Arcade session');
      const normalizedScorecards = rawScorecards.map((raw) => normalizeScorecardSnapshot(raw));

      const publishedRecords = [
        ['g01', 'g01-00000001', initA.guid],
        ['g02', 'g02-00000002', initB.guid],
        ['g03', 'g03-00000003', initC.guid],
      ].map(([gameId, versionedGameId, guid]) => ({
        gameId,
        versionedGameId,
        actions: 1,
        resets: 0,
        fullResets: 0,
        levelsCompleted: 1,
        totalLevels: 1,
        won: true,
        executions: [{
          versionedGameId,
          executionIdSha256: hashExecutionId(guid),
          executionOccurrence: 0,
        }],
      }));

      const coverage = evaluateScorecardCoverage(normalizedScorecards, publishedRecords);
      assert.equal(coverage.scoreStatus, 'official', coverage.rejectionReason ?? '');
      assert.equal(coverage.rejectionReason, null);
      assert.equal(coverage.coverage.exact, true);
      assert.equal(coverage.coverage.sessionCount, 1);
      assert.equal(coverage.officialScore.value, 100);
    } finally {
      await pool.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('[P1] mid-game worker exit wakes queued waiters without deadlock, createPooledGameOpener recovers across attempt retries, and post-open/release failures clean up handles & processes', async () => {
  const root = makeTempDir('avo-resident-faults-');
  try {
    const bridgeDir = path.join(root, 'bridge');
    fs.mkdirSync(bridgeDir, { recursive: true });
    fs.writeFileSync(path.join(bridgeDir, 'arc_bridge.py'), String.raw`
import json, sys

open_envs = {}
fail_release_handles = set()

for line in sys.stdin:
    req = json.loads(line)
    cmd = req.get("command")
    if cmd == "auth":
        resp = {"ok": True, "arc_auth": {"mode": "anonymous-auto", "keyAcquired": True}}
    elif cmd == "open":
        handle = str(req.get("handle") or "default")
        gid = str(req["game_id"])
        open_envs[handle] = gid
        if gid == "fail-release-v1":
            fail_release_handles.add(handle)
        resp = {
            "ok": True,
            "game_id": "wrong-id-v1" if gid == "mismatch-v1" else gid,
            "handle": handle,
            "frame": {
                "game_id": "wrong-id-v1" if gid == "mismatch-v1" else gid,
                "frame": [[0]],
                "state": "PLAYING",
                "levels_completed": 0,
                "win_levels": 1,
                "guid": f"{gid}-{handle}",
                "full_reset": False,
                "available_actions": ["ACTION1"],
            },
        }
    elif cmd == "observe":
        handle = str(req.get("handle") or "default")
        if handle not in open_envs:
            resp = {"ok": False, "error": f"No environment is open for handle: {handle}"}
        else:
            resp = {"ok": True, "frame": {"game_id": open_envs[handle], "frame": [[0]]}}
    elif cmd == "lifecycle":
        handle = str(req.get("handle") or "default")
        gid = open_envs.get(handle, "")
        forwarded = 7 if gid == "dirty-lifecycle-v1" else 0
        resp = {
            "ok": True,
            "lifecycle": {
                "state": "PLAYING",
                "gameplay_actions_forwarded": forwarded,
                "post_terminal_gameplay_actions": 0,
            },
        }
    elif cmd == "release":
        handle = str(req.get("handle") or "default")
        if handle in fail_release_handles:
            resp = {"ok": False, "error": f"injected release failure for {handle}"}
        else:
            existed = handle in open_envs
            open_envs.pop(handle, None)
            resp = {"ok": True, "handle": handle, "released": existed}
    elif cmd == "close":
        print(json.dumps({"ok": True}), flush=True)
        break
    else:
        resp = {"ok": False, "error": f"unknown: {cmd}"}
    print(json.dumps(resp), flush=True)
`, { mode: 0o600 });

    // 1. Post-open validation error cleanup + createPooledGameOpener retry recovery
    const pool1 = new ResidentArcBridgePool({ python: 'python3', size: 1, cwd: root });
    try {
      await pool1.prewarm();

      // Post-open game_id mismatch and dirty lifecycle both release the opened handle in Python!
      await assert.rejects(
        () => pool1.acquireGame({ gameId: 'mismatch-v1', handle: 'slot-check' }),
        /opened wrong-id-v1 instead of mismatch-v1/,
      );
      await assert.rejects(
        () => pool1.client.request({ command: 'observe', handle: 'slot-check' }),
        /No environment is open for handle: slot-check/,
      );

      await assert.rejects(
        () => pool1.acquireGame({ gameId: 'dirty-lifecycle-v1', handle: 'slot-check' }),
        /lifecycle was not deterministically reset/,
      );
      await assert.rejects(
        () => pool1.client.request({ command: 'observe', handle: 'slot-check' }),
        /No environment is open for handle: slot-check/,
      );

      // createPooledGameOpener recovers cleanly across attempts when prior lease was released/invalidated!
      const opener = createPooledGameOpener(pool1, { index: 0, gameId: 'g01' });
      const attempt1Lease = await opener.openEnvironment('g01-v1');
      assert.equal(attempt1Lease.isUsable(), true);
      // Simulate attempt 1 lease becoming released/unusable before attempt 2 retry:
      await attempt1Lease.release();
      assert.equal(attempt1Lease.isUsable(), false);
      const attempt2Lease = await opener.openEnvironment('g01-v1');
      assert.notEqual(attempt2Lease, attempt1Lease, 'attempt 2 acquired a fresh usable lease');
      assert.equal(attempt2Lease.isUsable(), true);
      const startFrame = await attempt2Lease.start();
      assert.equal(startFrame.game_id, 'g01-v1');
      await opener.release();
    } finally {
      await pool1.close();
    }

    // 2. releaseLease() failure poisons & terminates the resident child so no unpooled process leaks!
    const pool2 = new ResidentArcBridgePool({ python: 'python3', size: 1, cwd: root });
    try {
      const snap2 = await pool2.prewarm();
      const pid2 = snap2.workers[0].pid;
      const badReleaseLease = await pool2.acquireGame({
        gameId: 'fail-release-v1',
        handle: 'bad-rel',
      });
      await assert.rejects(() => badReleaseLease.release(), /injected release failure/);
      assert.throws(() => process.kill(pid2, 0), /ESRCH/, 'poisoned resident bridge process was closed cleanly');
      await assert.rejects(
        () => pool2.acquireGame({ gameId: 'g01-v1' }),
        /injected release failure/,
      );
    } finally {
      await pool2.close();
    }

    // 3. Mid-game unexpected child exit immediately rejects queued acquireGame() waiters (zero deadlock)!
    const pool3 = new ResidentArcBridgePool({ python: 'python3', size: 1, cwd: root });
    try {
      const snap3 = await pool3.prewarm();
      const pid3 = snap3.workers[0].pid;
      const activeLease = await pool3.acquireGame({ gameId: 'g01-v1', handle: 'active-h1' });
      assert.equal(activeLease.isUsable(), true);

      // Queue a second caller while size=1 slot is busy, then kill the resident child mid-game.
      const queuedPromise = pool3.acquireGame({ gameId: 'g02-v1', handle: 'queued-h2' });
      process.kill(pid3, 'SIGKILL');

      await assert.rejects(queuedPromise, /exited unexpectedly|closed/);
      assert.equal(activeLease.isUsable(), false);
      // Subsequent acquireGame calls reject immediately rather than queuing onto waiters.
      await assert.rejects(
        () => pool3.acquireGame({ gameId: 'g03-v1', handle: 'after-crash' }),
        /exited unexpectedly|no longer running/,
      );
    } finally {
      await pool3.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('[P1/P3] production CLI run-public with AVO_BRIDGE_PREWARM_POOL=2 and AVO_GAME_CONCURRENCY=2 produces an official single-session scorecard and reconciles short-ID split timings', async () => {
  const root = makeTempDir('avo-cli-prewarm-e2e-');
  try {
    fs.cpSync(path.resolve('src'), path.join(root, 'src'), { recursive: true });
    fs.symlinkSync(path.resolve('node_modules'), path.join(root, 'node_modules'));
    fs.mkdirSync(path.join(root, 'runs'), { recursive: true });
    const bridgeDir = path.join(root, 'bridge');
    fs.mkdirSync(bridgeDir, { recursive: true });
    fs.writeFileSync(path.join(bridgeDir, 'arc_bridge.py'), String.raw`
import json, os, sys, time

CARD_ID = f"cli-single-session-{os.getpid()}"
open_envs = {}
lifecycles = {}
runs_by_game = {}

def render(handle):
    info = open_envs[handle]
    return {
        "game_id": info["game_id"],
        "frame": [[info["actions"]]],
        "state": info["state"],
        "levels_completed": info["levels_completed"],
        "total_levels": 1,
        "guid": info["guid"],
        "full_reset": False,
        "available_actions": ["ACTION1"],
    }

for line in sys.stdin:
    req = json.loads(line)
    cmd = req.get("command")
    if cmd == "auth":
        time.sleep(0.01)
        resp = {"ok": True, "arc_auth": {"mode": "anonymous-auto", "keyAcquired": True}}
    elif cmd == "list":
        resp = {
            "ok": True,
            "environments": [
                {"game_id": "g01-00000001", "total_levels": 1, "baseline_actions": [5]},
                {"game_id": "g02-00000002", "total_levels": 1, "baseline_actions": [5]},
                {"game_id": "g03-00000003", "total_levels": 1, "baseline_actions": [5]},
            ],
        }
    elif cmd == "open":
        handle = str(req.get("handle") or "default")
        gid = str(req["game_id"])
        time.sleep(0.004)
        run_list = runs_by_game.setdefault(gid, [])
        guid = f"{gid}-run-{len(run_list) + 1}"
        entry = {
            "id": gid,
            "guid": guid,
            "score": 0,
            "levels_completed": 0,
            "actions": 0,
            "resets": 0,
            "state": "PLAYING",
            "completed": False,
        }
        run_list.append(entry)
        open_envs[handle] = {"game_id": gid, "guid": guid, "actions": 0, "levels_completed": 0, "state": "PLAYING", "entry": entry}
        lifecycles[handle] = {"state": "PLAYING", "gameplay_actions_forwarded": 0, "post_terminal_gameplay_actions": 0}
        resp = {"ok": True, "game_id": gid, "handle": handle, "frame": render(handle)}
    elif cmd == "step":
        handle = str(req.get("handle") or "default")
        info = open_envs[handle]
        info["actions"] += 1
        info["levels_completed"] = 1
        info["state"] = "WIN"
        info["entry"]["actions"] = info["actions"]
        info["entry"]["levels_completed"] = 1
        info["entry"]["state"] = "WIN"
        info["entry"]["completed"] = True
        info["entry"]["score"] = 100
        lifecycles[handle]["gameplay_actions_forwarded"] += 1
        lifecycles[handle]["state"] = "WIN"
        resp = {"ok": True, "frame": render(handle)}
    elif cmd == "lifecycle":
        handle = str(req.get("handle") or "default")
        resp = {"ok": True, "lifecycle": dict(lifecycles[handle])}
    elif cmd == "release":
        handle = str(req.get("handle") or "default")
        existed = handle in open_envs
        open_envs.pop(handle, None)
        lifecycles.pop(handle, None)
        resp = {"ok": True, "handle": handle, "released": existed}
    elif cmd == "scorecard":
        envs = []
        total_actions = 0
        total_levels_completed = 0
        for gid, runs in sorted(runs_by_game.items()):
            lc = max(r["levels_completed"] for r in runs)
            done = any(r["completed"] for r in runs)
            total_actions += sum(r["actions"] for r in runs)
            total_levels_completed += lc
            envs.append({
                "id": gid,
                "level_count": 1,
                "levels_completed": lc,
                "completed": done,
                "runs": runs,
            })
        resp = {
            "ok": True,
            "scorecard": {
                "card_id": CARD_ID,
                "score": 100.0,
                "total_environments": len(envs),
                "total_actions": total_actions,
                "total_levels_completed": total_levels_completed,
                "total_levels": len(envs),
                "environments": envs,
            },
            "scorecard_session": {
                "started_at": "2026-12-09T00:00:00.000Z",
                "observed_at": "2026-12-09T00:01:00.000Z",
            },
        }
    elif cmd == "close":
        print(json.dumps({"ok": True}), flush=True)
        break
    else:
        resp = {"ok": False, "error": f"unknown: {cmd}"}
    print(json.dumps(resp), flush=True)
`, { mode: 0o600 });

    const script = (index, response) => {
      sendToolCall(response, {
        responseId: `r${index}`,
        callId: `cli_act_${index}`,
        name: 'act',
        args: { action: 'ACTION1', reasoning: 'win in one step' },
      });
    };

    await withLoopback(script, async ({ url }) => {
      const memoryDir = path.join(root, 'memory');
      const workspaceDir = path.join(root, 'workspace');
      const child = await new Promise((resolve, reject) => {
        const proc = spawn(
          process.execPath,
          ['src/cli.mjs', 'run-public', '--all'],
          {
            cwd: root,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: {
            PATH: process.env.PATH,
            TMPDIR: fs.realpathSync(os.tmpdir()),
            ...providerEnvironment({
              OPENAI_BASE_URL: url,
              OPENAI_API_KEY: 'local-test-key',
              OPENAI_MODEL: 'offline-production-model',
            }),
            ARC_PYTHON: 'python3',
            AVO_DISABLE_DOTENV: '1',
            AVO_POLICY_PROFILE: 'minimal-v1',
            AVO_WORKSPACE_MODE: 'disabled',
            AVO_BRIDGE_PREWARM_POOL: '2',
            AVO_GAME_CONCURRENCY: '2',
            AVO_REAL_RUN_ID: 'prewarm-e2e-400',
              AVO_MEMORY_DIR: memoryDir,
              AVO_WORKSPACE_DIR: workspaceDir,
            },
          },
        );
        let stdout = '';
        let stderr = '';
        proc.stdout.setEncoding('utf8');
        proc.stderr.setEncoding('utf8');
        proc.stdout.on('data', (chunk) => { stdout += chunk; });
        proc.stderr.on('data', (chunk) => { stderr += chunk; });
        proc.once('error', reject);
        proc.once('close', (status) => resolve({ status, stdout, stderr }));
      });
      assert.equal(child.status, 0, `CLI failed: ${child.stderr || child.stdout}`);

      const reportFile = path.join(root, 'runs', 'prewarm-e2e-400-official-public-environments.json');
      const report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
      assert.equal(report.scoreStatus, 'official', report.scoreRejectionReason ?? '');
      assert.equal(report.officialScore.value, 100);
      assert.equal(report.scorecardCoverage.exact, true);
      assert.equal(report.scorecardCoverage.sessionCount, 1);
      assert.equal(report.bridgeTiming.mode, 'resident-pool');
      assert.equal(report.bridgeTiming.prewarmed, true);
      assert.ok(report.bridgeTiming.bridgeStartupMs > 0);

      const timings = extractReportExecutionTimings(report);
      const accounting = reconcileLedgerAccounting({
        memoryDir,
        gameIds: ['g01', 'g02', 'g03'],
        timings,
      });
      assert.equal(accounting.coverage, 'complete');
      assert.equal(accounting.environmentActions, 3);
      assert.equal(accounting.bridgeStartupMs, report.bridgeTiming.bridgeStartupMs);
      assert.ok(accounting.bridgeResetMs >= 0);
      assert.ok(accounting.providerLatencyMs !== null && accounting.providerLatencyMs >= 0);
      for (const game of accounting.games) {
        assert.ok(game.bridgeResetMs !== null && game.bridgeResetMs >= 0);
        assert.ok(game.providerLatencyMs !== null && game.providerLatencyMs >= 0);
      }
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
