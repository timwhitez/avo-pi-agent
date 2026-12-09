import path from 'node:path';

import { EvidenceStore } from '../core/evidence-store.mjs';

// Final execution accounting (#346, #400) read after the child has been drained,
// from the committed durable evidence ledger of each game. Progress snapshots
// are never used as final counts. Environment actions are gameplay actions
// plus resets; initial observations and rejected commands are not actions.
// Attempt detail and game totals are reported side by side, never added.
// Bridge cold-start (bridgeStartupMs) and inter-game reset (bridgeResetMs)
// latencies are reported separately from provider inference (providerLatencyMs);
// unmeasured latency dimensions remain null, never fabricated zeros.

/**
 * High-water ledger sequence per game before an execution starts. Accounting
 * then counts only events this execution committed; warm-start or resumed
 * ledgers from earlier invocations are never attributed to it.
 */
export function ledgerBaseline({ memoryDir, gameIds }) {
  const baseline = {};
  for (const gameId of Array.isArray(gameIds) ? gameIds : []) {
    try {
      baseline[gameId] = new EvidenceStore(path.join(memoryDir, 'evidence'), gameId, { authorityRoot: memoryDir }).load().sequence;
    } catch {
      baseline[gameId] = null;
    }
  }
  return baseline;
}

export function summarizeExecutionLatency(timings = null, gameIds = []) {
  const ids = Array.isArray(gameIds) ? gameIds.map(String) : [];
  if (timings === null || timings === undefined) {
    return {
      bridgeStartupMs: null,
      bridgeResetMs: null,
      providerLatencyMs: null,
      byGame: new Map(ids.map((id) => [id, { bridgeStartupMs: null, bridgeResetMs: null, providerLatencyMs: null }])),
    };
  }
  if (typeof timings !== 'object' || Array.isArray(timings)) {
    throw new Error('execution latency timings must be an object or null');
  }

  const byGame = new Map();
  const accumulateGame = (gameId, entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`execution latency entry for ${gameId} must be an object`);
    }
    const key = String(gameId);
    const startup = optionalDurationMs(entry.bridgeStartupMs, `games[${key}].bridgeStartupMs`);
    const reset = optionalDurationMs(entry.bridgeResetMs, `games[${key}].bridgeResetMs`);
    const providerRaw = entry.providerLatencyMs !== undefined ? entry.providerLatencyMs : entry.modelLatencyMs;
    const provider = optionalDurationMs(providerRaw, `games[${key}].providerLatencyMs`);
    const existing = byGame.get(key);
    if (!existing) {
      byGame.set(key, { bridgeStartupMs: startup, bridgeResetMs: reset, providerLatencyMs: provider });
      return;
    }
    byGame.set(key, {
      bridgeStartupMs: addNullable(existing.bridgeStartupMs, startup),
      bridgeResetMs: addNullable(existing.bridgeResetMs, reset),
      providerLatencyMs: addNullable(existing.providerLatencyMs, provider),
    });
  };

  if (Array.isArray(timings.games)) {
    for (const entry of timings.games) {
      if (!entry || typeof entry.gameId !== 'string' || !entry.gameId) {
        throw new Error('execution latency game list entries require gameId');
      }
      accumulateGame(entry.gameId, entry);
    }
  } else if (timings.games !== undefined && timings.games !== null) {
    if (typeof timings.games !== 'object') {
      throw new Error('execution latency timings.games must be an array or object');
    }
    for (const [gameId, entry] of Object.entries(timings.games)) {
      accumulateGame(gameId, entry);
    }
  }

  for (const id of ids) {
    if (!byGame.has(id)) {
      byGame.set(id, { bridgeStartupMs: null, bridgeResetMs: null, providerLatencyMs: null });
    }
  }

  const explicitStartup = optionalDurationMs(timings.bridgeStartupMs, 'timings.bridgeStartupMs');
  const explicitReset = optionalDurationMs(timings.bridgeResetMs, 'timings.bridgeResetMs');
  const explicitProviderRaw = timings.providerLatencyMs !== undefined
    ? timings.providerLatencyMs
    : timings.modelLatencyMs;
  const explicitProvider = optionalDurationMs(explicitProviderRaw, 'timings.providerLatencyMs');

  const sumPerGame = (field) => {
    if (ids.length === 0) return null;
    let total = 0;
    for (const id of ids) {
      const value = byGame.get(id)?.[field] ?? null;
      if (value === null) return null;
      total += value;
    }
    return total;
  };

  return {
    bridgeStartupMs: explicitStartup !== null ? explicitStartup : sumPerGame('bridgeStartupMs'),
    bridgeResetMs: explicitReset !== null ? explicitReset : sumPerGame('bridgeResetMs'),
    providerLatencyMs: explicitProvider !== null ? explicitProvider : sumPerGame('providerLatencyMs'),
    byGame,
  };
}

export function reconcileLedgerAccounting({ memoryDir, gameIds, baseline = null, timings = null }) {
  const normalizedIds = Array.isArray(gameIds) ? gameIds : [];
  const latency = summarizeExecutionLatency(timings, normalizedIds);
  const games = [];
  const gaps = [];
  for (const gameId of normalizedIds) {
    const gameLatency = latency.byGame.get(String(gameId)) ?? {
      bridgeStartupMs: null,
      bridgeResetMs: null,
      providerLatencyMs: null,
    };
    let store;
    try {
      store = new EvidenceStore(path.join(memoryDir, 'evidence'), gameId, { authorityRoot: memoryDir }).load();
    } catch {
      gaps.push(`LEDGER_UNREADABLE:${gameId}`);
      games.push({
        gameId,
        coverage: 'unreadable',
        environmentActions: null,
        gameplayActions: null,
        resets: null,
        lastCommittedEvidenceRef: null,
        bridgeStartupMs: gameLatency.bridgeStartupMs,
        bridgeResetMs: gameLatency.bridgeResetMs,
        providerLatencyMs: gameLatency.providerLatencyMs,
        attempts: [],
      });
      continue;
    }
    const since = baseline === null ? 0 : baseline[gameId];
    if (since === null || since === undefined) {
      if (baseline !== null) gaps.push(`LEDGER_BASELINE_UNKNOWN:${gameId}`);
    }
    const events = store.events.filter((event) => event.sequence > (since ?? 0));
    if (!store.historyComplete) gaps.push(`LEDGER_HISTORY_INCOMPLETE:${gameId}`);
    const count = (type, list = events) => list.filter((event) => event.type === type).length;
    const attempts = [...new Set(events.map((event) => event.attemptId).filter(Boolean))].map((attemptId) => {
      const own = events.filter((event) => event.attemptId === attemptId);
      return { attemptId, gameplayActions: count('environment-action', own), resets: count('environment-reset', own) };
    });
    games.push({
      gameId,
      coverage: baseline !== null && (since === null || since === undefined) ? 'partial'
        : events.length === 0 ? 'empty' : store.historyComplete ? 'complete' : 'partial',
      environmentActions: count('environment-action') + count('environment-reset'),
      gameplayActions: count('environment-action'),
      resets: count('environment-reset'),
      baselineSequence: since ?? null,
      lastCommittedEvidenceRef: events.at(-1)?.id ?? null,
      bridgeStartupMs: gameLatency.bridgeStartupMs,
      bridgeResetMs: gameLatency.bridgeResetMs,
      providerLatencyMs: gameLatency.providerLatencyMs,
      attempts,
    });
  }
  const complete = games.length > 0 && games.every((game) => game.coverage === 'complete' || game.coverage === 'empty');
  const sum = (field) => (complete ? games.reduce((total, game) => total + game[field], 0) : null);
  return {
    environmentActions: sum('environmentActions'),
    gameplayActions: sum('gameplayActions'),
    resets: sum('resets'),
    bridgeStartupMs: latency.bridgeStartupMs,
    bridgeResetMs: latency.bridgeResetMs,
    providerLatencyMs: latency.providerLatencyMs,
    lastCommittedEvidenceRef: null,
    games,
    coverage: complete ? 'complete' : 'partial',
    // Forwarded-but-unacknowledged actions are not observable from the ledger.
    unconfirmedForwardedActions: null,
    discrepancies: [],
    gaps,
  };
}

function optionalDurationMs(value, label) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`${label} must be a finite non-negative number in milliseconds`);
  }
  return Math.round(value);
}

function addNullable(left, right) {
  if (left === null) return right;
  if (right === null) return left;
  return left + right;
}
