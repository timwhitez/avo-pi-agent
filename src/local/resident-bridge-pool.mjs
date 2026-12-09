import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { ArcBridgeClient, isChildRunning } from '../arc/bridge-client.mjs';
import { assertContained } from '../benchmark/report-safe-files.mjs';

const SAFE_HANDLE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const SAFE_GAME_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const MAX_POOL_SIZE = 8;

export function parsePrewarmPoolSize(env = process.env) {
  const raw = env?.AVO_BRIDGE_PREWARM_POOL;
  if (raw === undefined || String(raw).trim() === '' || String(raw).trim() === '0') return 0;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`AVO_BRIDGE_PREWARM_POOL must be an integer from 0 to ${MAX_POOL_SIZE}`);
  }
  const parsed = Number(text);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_POOL_SIZE) {
    throw new Error(`AVO_BRIDGE_PREWARM_POOL must be an integer from 0 to ${MAX_POOL_SIZE}`);
  }
  return parsed;
}

export function assertOwnedBridgeWorkspace({ cwd = process.cwd(), script = null } = {}) {
  const cwdInput = path.resolve(String(cwd || process.cwd()));
  const cwdStat = fs.lstatSync(cwdInput);
  if (cwdStat.isSymbolicLink() || !cwdStat.isDirectory()) {
    throw new Error('resident bridge pool cwd must be a regular non-symlink directory');
  }
  const realCwd = fs.realpathSync(cwdInput);
  const candidate = script
    ? (path.isAbsolute(script) ? path.resolve(script) : path.join(realCwd, script))
    : path.join(realCwd, 'bridge', 'arc_bridge.py');
  assertContained(realCwd, candidate);

  const relative = path.relative(realCwd, candidate);
  const segments = relative.split(path.sep).filter(Boolean);
  if (!segments.length) {
    throw new Error('resident bridge pool script must resolve to a regular file inside cwd');
  }
  let current = realCwd;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (segment === '.' || segment === '..') {
      throw new Error('resident bridge pool script contains an invalid path segment');
    }
    current = path.join(current, segment);
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink()) {
      throw new Error(`resident bridge pool rejects symlink path component: ${segment}`);
    }
    const isFinal = index === segments.length - 1;
    if (!isFinal && !stat.isDirectory()) {
      throw new Error(`resident bridge pool rejects non-directory component: ${segment}`);
    }
    if (isFinal && (!stat.isFile() || stat.nlink !== 1)) {
      throw new Error('resident bridge pool script must be a singly linked regular file');
    }
  }
  const realScript = fs.realpathSync(candidate);
  assertContained(realCwd, realScript);
  return { cwd: realCwd, script: realScript };
}

export class ResidentArcBridgePool {
  constructor({
    python,
    size = 1,
    cwd = process.cwd(),
    script = null,
    requestTimeoutMs = undefined,
    responseLimits = {},
  } = {}) {
    if (typeof python !== 'string' || !python.trim()) {
      throw new Error('resident bridge pool requires a python executable');
    }
    if (!Number.isSafeInteger(size) || size < 1 || size > MAX_POOL_SIZE) {
      throw new Error(`resident bridge pool size must be an integer from 1 to ${MAX_POOL_SIZE}`);
    }
    const owned = assertOwnedBridgeWorkspace({ cwd, script });
    this.python = python;
    this.size = size;
    this.cwd = owned.cwd;
    this.script = owned.script;
    this.requestTimeoutMs = requestTimeoutMs;
    this.responseLimits = responseLimits;

    this.workers = [];
    this.idleWorkers = [];
    this.waiters = [];
    this.activeHandles = new Set();
    this.activeLeases = new Set();
    this.gameTimings = [];
    this.reusedAcquisitions = 0;
    this.totalResetMs = 0;
    this.prewarmed = false;
    this.prewarmPromise = null;
    this.closed = false;
  }

  async prewarm() {
    if (this.closed) throw new Error('resident bridge pool is closed');
    if (this.prewarmed) return this.timingSnapshot();
    if (this.prewarmPromise) return this.prewarmPromise;

    this.prewarmPromise = (async () => {
      while (this.workers.length < this.size) {
        const workerId = this.workers.length + 1;
        const client = new ArcBridgeClient({
          python: this.python,
          cwd: this.cwd,
          script: this.script,
          ...(this.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: this.requestTimeoutMs }),
          responseLimits: this.responseLimits,
        });
        const worker = {
          id: workerId,
          client,
          gamesServed: 0,
          leased: false,
          lastHandle: null,
        };
        this.workers.push(worker);
        this.idleWorkers.push(worker);
      }
      await Promise.all(this.workers.map((worker) => worker.client.prewarm()));
      this.prewarmed = true;
      return this.timingSnapshot();
    })();

    try {
      return await this.prewarmPromise;
    } finally {
      this.prewarmPromise = null;
    }
  }

  async list() {
    await this.prewarm();
    const worker = this.workers.find((item) => isChildRunning(item.client.child));
    if (!worker) throw new Error('no healthy resident bridge worker is available');
    return worker.client.list();
  }

  async scorecardEvidence() {
    const healthy = this.workers.filter((item) => isChildRunning(item.client.child));
    if (!healthy.length) throw new Error('no healthy resident bridge worker is available for scorecard');
    return healthy[0].client.scorecardEvidence();
  }

  async allScorecardEvidence() {
    const active = this.workers.filter((item) => item.gamesServed > 0 && isChildRunning(item.client.child));
    const targets = active.length
      ? active
      : this.workers.filter((item) => isChildRunning(item.client.child)).slice(0, 1);
    return Promise.all(targets.map((worker) => worker.client.scorecardEvidence()));
  }

  async acquireGame({ gameId, handle = null } = {}) {
    if (this.closed) throw new Error('resident bridge pool is closed');
    const normalizedGameId = String(gameId ?? '').trim();
    if (!SAFE_GAME_ID_PATTERN.test(normalizedGameId)) {
      throw new Error('acquireGame requires a valid bounded gameId');
    }
    if (handle !== null && handle !== undefined && !SAFE_HANDLE_PATTERN.test(String(handle))) {
      throw new Error('acquireGame handle must match /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/');
    }
    if (!this.prewarmed) await this.prewarm();

    const requestedHandle = handle === null || handle === undefined ? null : String(handle);
    if (requestedHandle && this.activeHandles.has(requestedHandle)) {
      throw new Error(`ARC bridge handle is already leased: ${requestedHandle}`);
    }

    const worker = await this.#checkoutIdleWorker();
    const safeHandle = requestedHandle ?? `pool-w${worker.id}-g${worker.gamesServed + 1}`;
    if (this.activeHandles.has(safeHandle)) {
      this.#returnWorker(worker);
      throw new Error(`ARC bridge handle is already leased: ${safeHandle}`);
    }
    if (!isChildRunning(worker.client.child)) {
      worker.leased = false;
      throw new Error(`resident bridge worker ${worker.id} exited unexpectedly`);
    }

    this.activeHandles.add(safeHandle);
    const reused = worker.gamesServed > 0;
    if (reused) this.reusedAcquisitions += 1;

    let gameResetMs = 0;
    let initialFrame;
    try {
      const resetStart = performance.now();
      if (worker.lastHandle) {
        await worker.client.request({ command: 'release', handle: worker.lastHandle });
        worker.lastHandle = null;
      }
      const opened = await worker.client.request({
        command: 'open',
        game_id: normalizedGameId,
        handle: safeHandle,
      });
      initialFrame = opened.frame;
      if (!initialFrame || typeof initialFrame !== 'object' || Array.isArray(initialFrame)) {
        throw new Error(`resident bridge open returned a malformed frame for ${normalizedGameId}`);
      }
      if (initialFrame.game_id !== undefined && String(initialFrame.game_id) !== normalizedGameId) {
        throw new Error(`resident bridge handle ${safeHandle} opened ${initialFrame.game_id} instead of ${normalizedGameId}`);
      }
      const lifecycleResponse = await worker.client.request({ command: 'lifecycle', handle: safeHandle });
      const lifecycle = lifecycleResponse.lifecycle;
      const forwarded = lifecycle?.gameplay_actions_forwarded ?? lifecycle?.gameplayActionsForwarded;
      const postTerminal = lifecycle?.post_terminal_gameplay_actions ?? lifecycle?.postTerminalGameplayActions;
      if (forwarded !== 0 || postTerminal !== 0) {
        throw new Error(`resident bridge handle ${safeHandle} lifecycle was not deterministically reset`);
      }
      const elapsed = Math.max(0, performance.now() - resetStart);
      gameResetMs += elapsed;
      this.totalResetMs += elapsed;
      worker.lastHandle = safeHandle;
    } catch (error) {
      this.activeHandles.delete(safeHandle);
      this.#returnWorker(worker);
      throw error;
    }

    const workerPid = worker.client.child?.pid ?? null;
    let released = false;
    let releasePromise = null;
    let startConsumed = false;
    const pool = this;

    const assertActive = () => {
      if (released || pool.closed) {
        throw new Error(`ARC bridge handle lease ${safeHandle} has been released`);
      }
      if (!isChildRunning(worker.client.child)) {
        throw new Error(`resident bridge worker ${worker.id} is no longer running`);
      }
    };

    const releaseLease = async () => {
      if (releasePromise) return releasePromise;
      released = true;
      releasePromise = (async () => {
        let releaseError = null;
        try {
          if (isChildRunning(worker.client.child)) {
            const releaseStart = performance.now();
            const response = await worker.client.request({ command: 'release', handle: safeHandle });
            if (response.handle !== undefined && response.handle !== safeHandle) {
              throw new Error(`resident bridge release mismatched handle: ${response.handle}`);
            }
            const elapsed = Math.max(0, performance.now() - releaseStart);
            gameResetMs += elapsed;
            pool.totalResetMs += elapsed;
            worker.lastHandle = null;
          }
        } catch (error) {
          releaseError = error;
        } finally {
          pool.activeHandles.delete(safeHandle);
          pool.activeLeases.delete(lease);
          worker.gamesServed += 1;
          pool.gameTimings.push(Object.freeze({
            gameId: normalizedGameId,
            handle: safeHandle,
            workerId: worker.id,
            workerPid,
            reused,
            bridgeStartupMs: 0,
            bridgeResetMs: Math.round(gameResetMs),
          }));
          if (!releaseError && !pool.closed && isChildRunning(worker.client.child)) {
            pool.#returnWorker(worker);
          } else {
            worker.leased = false;
          }
        }
        if (releaseError) throw releaseError;
      })();
      return releasePromise;
    };

    const lease = Object.freeze({
      gameId: normalizedGameId,
      handle: safeHandle,
      workerId: worker.id,
      workerPid,
      reused,
      async start() {
        assertActive();
        if (!startConsumed) {
          startConsumed = true;
          return initialFrame;
        }
        return (await worker.client.request({ command: 'observe', handle: safeHandle })).frame;
      },
      async open(nextGameId = normalizedGameId) {
        assertActive();
        const resetStart = performance.now();
        const response = await worker.client.request({
          command: 'open',
          game_id: nextGameId,
          handle: safeHandle,
        });
        const elapsed = Math.max(0, performance.now() - resetStart);
        gameResetMs += elapsed;
        pool.totalResetMs += elapsed;
        startConsumed = true;
        return response.frame;
      },
      async observe() {
        assertActive();
        return (await worker.client.request({ command: 'observe', handle: safeHandle })).frame;
      },
      async step(action, data = {}, reasoning = undefined, temporalCapture = undefined) {
        assertActive();
        return (await worker.client.request({
          command: 'step',
          action,
          data,
          reasoning,
          handle: safeHandle,
          ...capturePayload(temporalCapture),
        })).frame;
      },
      async reset(reasoning = undefined, temporalCapture = undefined) {
        assertActive();
        const resetStart = performance.now();
        const response = await worker.client.request({
          command: 'reset',
          reasoning,
          handle: safeHandle,
          ...capturePayload(temporalCapture),
        });
        const elapsed = Math.max(0, performance.now() - resetStart);
        gameResetMs += elapsed;
        pool.totalResetMs += elapsed;
        return response.frame;
      },
      async lifecycle() {
        assertActive();
        return (await worker.client.request({ command: 'lifecycle', handle: safeHandle })).lifecycle;
      },
      async scorecard() {
        assertActive();
        return (await worker.client.request({ command: 'scorecard' })).scorecard;
      },
      async scorecardEvidence() {
        assertActive();
        return worker.client.request({ command: 'scorecard' });
      },
      timing() {
        return Object.freeze({
          gameId: normalizedGameId,
          handle: safeHandle,
          workerId: worker.id,
          workerPid,
          reused,
          bridgeStartupMs: 0,
          bridgeResetMs: Math.round(gameResetMs),
        });
      },
      release: releaseLease,
      close: releaseLease,
    });

    this.activeLeases.add(lease);
    return lease;
  }

  timingSnapshot() {
    const workerSnapshots = this.workers.map((worker) => {
      const snap = worker.client.timingSnapshot();
      return Object.freeze({
        workerId: worker.id,
        pid: snap.pid,
        running: isChildRunning(worker.client.child),
        gamesServed: worker.gamesServed,
        bridgeStartupMs: snap.bridgeStartupMs,
      });
    });
    const totalStartupMs = this.workers.reduce(
      (sum, worker) => sum + worker.client.bridgeStartupMs,
      0,
    );
    return Object.freeze({
      poolSize: this.size,
      prewarmed: this.prewarmed,
      closed: this.closed,
      workersSpawned: this.workers.length,
      gamesServed: this.gameTimings.length,
      reusedAcquisitions: this.reusedAcquisitions,
      bridgeStartupMs: Math.round(totalStartupMs),
      bridgeResetMs: Math.round(this.totalResetMs),
      workers: Object.freeze(workerSnapshots),
      games: Object.freeze(this.gameTimings.slice()),
    });
  }

  async close() {
    this.closed = true;
    while (this.waiters.length) {
      const waiter = this.waiters.shift();
      waiter.reject(new Error('resident bridge pool closed while waiting for an idle worker'));
    }
    const leases = [...this.activeLeases];
    this.activeLeases.clear();
    this.activeHandles.clear();
    this.idleWorkers.length = 0;
    await Promise.allSettled(leases.map((lease) => lease.release()));
    await Promise.allSettled(this.workers.map((worker) => worker.client.close()));
  }

  async #checkoutIdleWorker() {
    while (this.idleWorkers.length > 0) {
      const worker = this.idleWorkers.shift();
      if (!worker.leased) {
        worker.leased = true;
        return worker;
      }
    }
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  #returnWorker(worker) {
    if (this.closed || !isChildRunning(worker.client.child)) {
      worker.leased = false;
      return;
    }
    const next = this.waiters.shift();
    if (next) {
      worker.leased = true;
      next.resolve(worker);
      return;
    }
    worker.leased = false;
    this.idleWorkers.push(worker);
  }
}

export function createResidentBridgePool(options) {
  return new ResidentArcBridgePool(options);
}

function capturePayload(context) {
  if (!context) return {};
  const { schema, scope, beforeEpisodeId, intentRef } = context;
  return { temporal_capture: { schema, scope, beforeEpisodeId, intentRef } };
}
