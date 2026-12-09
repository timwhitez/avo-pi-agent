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

/**
 * Pre-warms one shared resident ArcBridgeClient (preserving a single unified
 * official Arcade scorecard session across the run) and multiplexes up to
 * `size` (`maxConcurrentLeases`) isolated per-game handle leases over it.
 */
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
    this.maxConcurrentLeases = size;
    this.cwd = owned.cwd;
    this.script = owned.script;
    this.requestTimeoutMs = requestTimeoutMs;
    this.responseLimits = responseLimits;

    this.client = null;
    this.workers = [];
    this.slots = [];
    this.idleSlots = [];
    this.waiters = [];
    this.activeHandles = new Set();
    this.activeLeases = new Set();
    this.gameTimings = [];
    this.gamesServedTotal = 0;
    this.reusedAcquisitions = 0;
    this.totalResetMs = 0;
    this.prewarmed = false;
    this.prewarmPromise = null;
    this.fatalError = null;
    this.closed = false;
  }

  async prewarm() {
    this.#assertPoolOperational();
    if (this.prewarmed) return this.timingSnapshot();
    if (this.prewarmPromise) return this.prewarmPromise;

    this.prewarmPromise = (async () => {
      const client = new ArcBridgeClient({
        python: this.python,
        cwd: this.cwd,
        script: this.script,
        ...(this.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: this.requestTimeoutMs }),
        responseLimits: this.responseLimits,
      });
      this.client = client;
      const workerRecord = { id: 1, client, gamesServed: 0 };
      this.workers = [workerRecord];
      this.slots = Array.from({ length: this.size }, (_, index) => ({
        id: index + 1,
        gamesServed: 0,
        leased: false,
        lastHandle: null,
      }));
      this.idleSlots = [...this.slots];

      try {
        await client.prewarm();
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        this.#poisonPool(failure);
        await client.close().catch(() => {});
        throw failure;
      }

      const child = client.child;
      if (child && typeof child.once === 'function') {
        const onUnexpectedExit = (code, signal) => {
          if (this.closed || this.client !== client) return;
          this.#poisonPool(new Error(
            `resident bridge process exited unexpectedly with code ${code ?? 'null'}${signal ? ` (${signal})` : ''}`,
          ));
        };
        child.once('close', onUnexpectedExit);
        child.once('error', (error) => {
          if (this.closed || this.client !== client) return;
          this.#poisonPool(error instanceof Error ? error : new Error(String(error)));
        });
      }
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
    this.#assertPoolOperational();
    return this.client.list();
  }

  async scorecardEvidence() {
    this.#assertPoolOperational();
    if (!this.client || !isChildRunning(this.client.child)) {
      throw new Error('no healthy resident bridge worker is available for scorecard');
    }
    return this.client.scorecardEvidence();
  }

  async allScorecardEvidence() {
    return [await this.scorecardEvidence()];
  }

  async acquireGame({ gameId, handle = null } = {}) {
    this.#assertPoolOperational();
    const normalizedGameId = String(gameId ?? '').trim();
    if (!SAFE_GAME_ID_PATTERN.test(normalizedGameId)) {
      throw new Error('acquireGame requires a valid bounded gameId');
    }
    if (handle !== null && handle !== undefined && !SAFE_HANDLE_PATTERN.test(String(handle))) {
      throw new Error('acquireGame handle must match /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/');
    }
    if (!this.prewarmed) await this.prewarm();
    this.#assertPoolOperational();

    const requestedHandle = handle === null || handle === undefined ? null : String(handle);
    if (requestedHandle && this.activeHandles.has(requestedHandle)) {
      throw new Error(`ARC bridge handle is already leased: ${requestedHandle}`);
    }

    const slot = await this.#checkoutIdleSlot();
    try {
      this.#assertPoolOperational();
    } catch (error) {
      slot.leased = false;
      throw error;
    }

    const safeHandle = requestedHandle ?? `pool-s${slot.id}-g${slot.gamesServed + 1}`;
    if (this.activeHandles.has(safeHandle)) {
      this.#returnSlot(slot);
      throw new Error(`ARC bridge handle is already leased: ${safeHandle}`);
    }

    this.activeHandles.add(safeHandle);
    const reused = this.gamesServedTotal > 0 || slot.gamesServed > 0;
    if (reused) this.reusedAcquisitions += 1;

    const client = this.client;
    let gameResetMs = 0;
    let initialFrame;
    let openedInBridge = false;
    try {
      const resetStart = performance.now();
      if (slot.lastHandle) {
        await client.request({ command: 'release', handle: slot.lastHandle });
        slot.lastHandle = null;
      }
      const opened = await client.request({
        command: 'open',
        game_id: normalizedGameId,
        handle: safeHandle,
      });
      openedInBridge = true;
      initialFrame = opened.frame;
      if (!initialFrame || typeof initialFrame !== 'object' || Array.isArray(initialFrame)) {
        throw new Error(`resident bridge open returned a malformed frame for ${normalizedGameId}`);
      }
      if (initialFrame.game_id !== undefined && String(initialFrame.game_id) !== normalizedGameId) {
        throw new Error(`resident bridge handle ${safeHandle} opened ${initialFrame.game_id} instead of ${normalizedGameId}`);
      }
      const lifecycleResponse = await client.request({ command: 'lifecycle', handle: safeHandle });
      const lifecycle = lifecycleResponse.lifecycle;
      const forwarded = lifecycle?.gameplay_actions_forwarded ?? lifecycle?.gameplayActionsForwarded;
      const postTerminal = lifecycle?.post_terminal_gameplay_actions ?? lifecycle?.postTerminalGameplayActions;
      if (forwarded !== 0 || postTerminal !== 0) {
        throw new Error(`resident bridge handle ${safeHandle} lifecycle was not deterministically reset`);
      }
      const elapsed = Math.max(0, performance.now() - resetStart);
      gameResetMs += elapsed;
      this.totalResetMs += elapsed;
      slot.lastHandle = safeHandle;
    } catch (error) {
      this.activeHandles.delete(safeHandle);
      let cleanupFailed = false;
      if (openedInBridge && isChildRunning(client.child)) {
        try {
          await client.request({ command: 'release', handle: safeHandle });
          slot.lastHandle = null;
        } catch {
          cleanupFailed = true;
          this.#poisonPool(new Error(`resident bridge failed to release handle ${safeHandle} after open validation failure`));
          await client.close().catch(() => {});
        }
      }
      if (!cleanupFailed && !this.closed && !this.fatalError && isChildRunning(client.child)) {
        this.#returnSlot(slot);
      } else {
        slot.leased = false;
      }
      throw error;
    }

    const workerPid = client.child?.pid ?? null;
    let released = false;
    let releasePromise = null;
    let startConsumed = false;
    const pool = this;

    const isUsable = () => !released
      && !pool.closed
      && !pool.fatalError
      && isChildRunning(client.child);

    const assertActive = () => {
      if (released || pool.closed) {
        throw new Error(`ARC bridge handle lease ${safeHandle} has been released`);
      }
      if (pool.fatalError || !isChildRunning(client.child)) {
        throw pool.fatalError ?? new Error('resident bridge worker is no longer running');
      }
    };

    const releaseLease = async () => {
      if (releasePromise) return releasePromise;
      released = true;
      releasePromise = (async () => {
        let releaseError = null;
        try {
          if (isChildRunning(client.child)) {
            const releaseStart = performance.now();
            const response = await client.request({ command: 'release', handle: safeHandle });
            if (response.handle !== undefined && response.handle !== safeHandle) {
              throw new Error(`resident bridge release mismatched handle: ${response.handle}`);
            }
            const elapsed = Math.max(0, performance.now() - releaseStart);
            gameResetMs += elapsed;
            pool.totalResetMs += elapsed;
            slot.lastHandle = null;
          }
        } catch (error) {
          releaseError = error instanceof Error ? error : new Error(String(error));
        } finally {
          pool.activeHandles.delete(safeHandle);
          pool.activeLeases.delete(lease);
          slot.gamesServed += 1;
          pool.gamesServedTotal += 1;
          if (pool.workers[0]) pool.workers[0].gamesServed = pool.gamesServedTotal;
          pool.gameTimings.push(Object.freeze({
            gameId: normalizedGameId,
            handle: safeHandle,
            slotId: slot.id,
            workerId: 1,
            workerPid,
            reused,
            bridgeStartupMs: 0,
            bridgeResetMs: Math.round(gameResetMs),
          }));
          if (releaseError) {
            slot.leased = false;
            pool.#poisonPool(releaseError);
            await client.close().catch(() => {});
          } else if (!pool.closed && !pool.fatalError && isChildRunning(client.child)) {
            pool.#returnSlot(slot);
          } else {
            slot.leased = false;
          }
        }
        if (releaseError) throw releaseError;
      })();
      return releasePromise;
    };

    const lease = Object.freeze({
      gameId: normalizedGameId,
      handle: safeHandle,
      slotId: slot.id,
      workerId: 1,
      workerPid,
      reused,
      get released() { return released; },
      isUsable,
      async start() {
        assertActive();
        if (!startConsumed) {
          startConsumed = true;
          return initialFrame;
        }
        return (await client.request({ command: 'observe', handle: safeHandle })).frame;
      },
      async open(nextGameId = normalizedGameId) {
        assertActive();
        const resetStart = performance.now();
        const response = await client.request({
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
        return (await client.request({ command: 'observe', handle: safeHandle })).frame;
      },
      async step(action, data = {}, reasoning = undefined, temporalCapture = undefined) {
        assertActive();
        return (await client.request({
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
        const response = await client.request({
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
        return (await client.request({ command: 'lifecycle', handle: safeHandle })).lifecycle;
      },
      async scorecard() {
        assertActive();
        return (await client.request({ command: 'scorecard' })).scorecard;
      },
      async scorecardEvidence() {
        assertActive();
        return client.request({ command: 'scorecard' });
      },
      timing() {
        return Object.freeze({
          gameId: normalizedGameId,
          handle: safeHandle,
          slotId: slot.id,
          workerId: 1,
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
    const snap = this.client ? this.client.timingSnapshot() : null;
    const workerSnapshots = snap
      ? [Object.freeze({
        workerId: 1,
        pid: snap.pid,
        running: isChildRunning(this.client.child),
        gamesServed: this.gamesServedTotal,
        bridgeStartupMs: snap.bridgeStartupMs,
      })]
      : [];
    return Object.freeze({
      poolSize: this.size,
      maxConcurrentLeases: this.size,
      prewarmed: this.prewarmed,
      closed: this.closed,
      workersSpawned: this.client ? 1 : 0,
      gamesServed: this.gameTimings.length,
      reusedAcquisitions: this.reusedAcquisitions,
      bridgeStartupMs: snap ? snap.bridgeStartupMs : 0,
      bridgeResetMs: Math.round(this.totalResetMs),
      workers: Object.freeze(workerSnapshots),
      games: Object.freeze(this.gameTimings.slice()),
    });
  }

  async close() {
    this.closed = true;
    this.#rejectAllWaiters(new Error('resident bridge pool closed while waiting for an idle handle slot'));
    const leases = [...this.activeLeases];
    this.activeLeases.clear();
    this.activeHandles.clear();
    this.idleSlots.length = 0;
    await Promise.allSettled(leases.map((lease) => lease.release()));
    if (this.client) {
      await this.client.close().catch(() => {});
    }
  }

  #assertPoolOperational() {
    if (this.closed) throw new Error('resident bridge pool is closed');
    if (this.fatalError) throw this.fatalError;
    if (this.prewarmed && !isChildRunning(this.client?.child)) {
      const error = new Error('resident bridge process is no longer running');
      this.#poisonPool(error);
      throw error;
    }
  }

  #poisonPool(error) {
    if (!this.fatalError) {
      this.fatalError = error instanceof Error ? error : new Error(String(error));
    }
    this.idleSlots.length = 0;
    this.#rejectAllWaiters(this.fatalError);
  }

  #rejectAllWaiters(error) {
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      waiter.reject(error);
    }
  }

  async #checkoutIdleSlot() {
    this.#assertPoolOperational();
    while (this.idleSlots.length > 0) {
      const slot = this.idleSlots.shift();
      if (!slot.leased) {
        slot.leased = true;
        return slot;
      }
    }
    return new Promise((resolve, reject) => {
      if (this.closed) {
        reject(new Error('resident bridge pool is closed'));
        return;
      }
      if (this.fatalError) {
        reject(this.fatalError);
        return;
      }
      this.waiters.push({ resolve, reject });
    });
  }

  #returnSlot(slot) {
    if (this.closed || this.fatalError || !isChildRunning(this.client?.child)) {
      slot.leased = false;
      if (!this.closed && !this.fatalError && this.prewarmed) {
        this.#poisonPool(new Error('resident bridge process is no longer running'));
      }
      return;
    }
    const next = this.waiters.shift();
    if (next) {
      slot.leased = true;
      next.resolve(slot);
      return;
    }
    slot.leased = false;
    this.idleSlots.push(slot);
  }
}

export function createPooledGameOpener(pool, { index, gameId }) {
  let lease = null;
  return {
    async openEnvironment(versionedGameId) {
      if (lease) {
        if (lease.isUsable()) {
          try {
            await lease.open(versionedGameId);
            return lease;
          } catch (error) {
            await lease.release().catch(() => {});
            lease = null;
            throw error;
          }
        }
        await lease.release().catch(() => {});
        lease = null;
      }
      lease = await pool.acquireGame({
        gameId: versionedGameId,
        handle: `game-${index}-${gameId}`,
      });
      return lease;
    },
    async release() {
      if (!lease) return;
      const current = lease;
      lease = null;
      await current.release();
    },
    currentLease() {
      return lease;
    },
  };
}

export function createResidentBridgePool(options) {
  return new ResidentArcBridgePool(options);
}

function capturePayload(context) {
  if (!context) return {};
  const { schema, scope, beforeEpisodeId, intentRef } = context;
  return { temporal_capture: { schema, scope, beforeEpisodeId, intentRef } };
}
