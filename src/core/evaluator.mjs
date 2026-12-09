import crypto from 'node:crypto';
import { PROPOSAL_ID, RELAXATION_SCOPES } from './bounded-read.mjs';
import { gridDelta } from './observation.mjs';
import { canonicalJson } from '../local/canonical-json.mjs';

const MAX_TEXT = 4000;
const EXPECTED_KEYS = new Set([
  'changed',
  'levelDeltaAtLeast',
  'state',
  'afterHash',
  'changedCellCount',
  'changedBounds',
  'invariantRegion',
  'expectedCells',
]);
const FRAME_GRID_EXPECTED_KEYS = new Set([
  'changedCellCount',
  'changedBounds',
  'invariantRegion',
  'expectedCells',
]);
export const DEAD_END_ANCHOR_SCHEMA = 'avo.dead-end-anchor.v1';
export const CONFIRMED_INVARIANT_SCHEMA = 'avo.confirmed-local-invariant.v1';

/**
 * Normalize a hypothesis before it enters the durable proposal archive.
 * Predictions are intentionally structured so an external evaluator can check
 * them against later environment evidence instead of grading persuasive prose.
 */
export function normalizeHypothesis(input = {}) {
  const predictions = Array.isArray(input.predictions)
    ? input.predictions.slice(0, 32).map(normalizePrediction).filter(Boolean)
    : [];
  const relaxation = normalizeRelaxation(input);
  const hypothesis = {
    hypothesis: bounded(input.hypothesis),
    plan: bounded(input.plan),
    ...(relaxation ?? {}),
    predictions,
  };
  hypothesis.fingerprint = crypto.createHash('sha256')
    .update(JSON.stringify(hypothesis))
    .digest('hex')
    .slice(0, 16);
  return hypothesis;
}

function normalizeRelaxation(input) {
  const hasScope = input.scope !== undefined && input.scope !== null;
  const hasLevel = input.relaxationLevel !== undefined && input.relaxationLevel !== null;
  const hasParent = input.parentHypothesisId !== undefined && input.parentHypothesisId !== null;
  if (!hasScope && !hasLevel && !hasParent) return null;
  if (!hasScope || typeof input.scope !== 'string' || !RELAXATION_SCOPES.includes(input.scope)) {
    throw new Error(`hypothesis relaxation scope must be one of: ${RELAXATION_SCOPES.join(', ')}`);
  }
  const relaxationLevel = hasLevel ? input.relaxationLevel : 1;
  if (!Number.isSafeInteger(relaxationLevel) || relaxationLevel < 1 || relaxationLevel > 8) {
    throw new Error('hypothesis relaxationLevel must be an integer from 1 through 8');
  }
  let parentHypothesisId = null;
  if (hasParent) {
    if (typeof input.parentHypothesisId !== 'string' || !PROPOSAL_ID.test(input.parentHypothesisId)) {
      throw new Error('hypothesis parentHypothesisId must be a valid proposal- ID');
    }
    parentHypothesisId = input.parentHypothesisId;
  }
  return {
    scope: input.scope,
    relaxationLevel,
    parentHypothesisId,
  };
}

export function canonicalActionToken(action, data = {}) {
  const cleanData = data && typeof data === 'object' && !Array.isArray(data)
    ? Object.fromEntries(
      Object.entries(data)
        .filter(([, value]) => value !== undefined && value !== null)
        .map(([key, value]) => [String(key), primitive(value)]),
    )
    : {};
  return canonicalJson({ action: String(action || ''), data: cleanData });
}

export function canonicalActionCycle(tokens) {
  if (!Array.isArray(tokens) || tokens.length === 0) {
    return { period: 0, canonical: '[]', tokens: [] };
  }
  const list = tokens.map(String);
  let period = list.length;
  for (let candidate = 1; candidate <= Math.floor(list.length / 2); candidate += 1) {
    if (list.length % candidate !== 0) continue;
    let periodic = true;
    for (let index = candidate; index < list.length; index += 1) {
      if (list[index] !== list[index % candidate]) {
        periodic = false;
        break;
      }
    }
    if (periodic) {
      period = candidate;
      break;
    }
  }
  const base = list.slice(0, period);
  let bestTokens = base;
  let bestSerialized = JSON.stringify(base);
  for (let offset = 1; offset < base.length; offset += 1) {
    const rotated = [...base.slice(offset), ...base.slice(0, offset)];
    const serialized = JSON.stringify(rotated);
    if (serialized < bestSerialized) {
      bestSerialized = serialized;
      bestTokens = rotated;
    }
  }
  return { period, canonical: bestSerialized, tokens: bestTokens };
}

export function matchesDeadEndPhase(anchor, startFrameHash, candidateTokens) {
  if (!anchor
      || typeof startFrameHash !== 'string'
      || !startFrameHash
      || !Array.isArray(candidateTokens)
      || candidateTokens.length === 0) {
    return false;
  }
  const phases = Array.isArray(anchor.phaseAnchors) ? anchor.phaseAnchors : [];
  for (const phase of phases) {
    if (!Array.isArray(phase.startFrameHashes) || !phase.startFrameHashes.includes(startFrameHash)) {
      continue;
    }
    if (!Array.isArray(phase.tokens) || phase.tokens.length === 0) continue;
    if (phase.repeatable) {
      if (candidateTokens.length < phase.tokens.length
          || candidateTokens.length % phase.tokens.length !== 0) {
        continue;
      }
      if (candidateTokens.every((token, index) => token === phase.tokens[index % phase.tokens.length])) {
        return true;
      }
    } else if (candidateTokens.length === phase.tokens.length
        && candidateTokens.every((token, index) => token === phase.tokens[index])) {
      return true;
    }
  }
  return false;
}

/**
 * Compact environment-progress telemetry. It is not an official ARC score and
 * does not confirm, rank, install, or otherwise select a hypothesis.
 */
export function objectiveVector({ frame, actions, uniqueStates, baseline = {} }) {
  const won = String(frame?.state || '').toUpperCase().includes('WIN') ? 1 : 0;
  const levelsCompleted = nonNegativeInteger(frame?.levelsCompleted);
  const progressGain = Math.max(0, levelsCompleted - nonNegativeInteger(baseline.levelsCompleted));
  const actionsSinceProposal = Math.max(0, nonNegativeInteger(actions) - nonNegativeInteger(baseline.actionIndex));
  const actionEfficiency = -actionsSinceProposal;
  const stateCoverageGain = Math.max(0, nonNegativeInteger(uniqueStates) - nonNegativeInteger(baseline.uniqueStates));
  return {
    dimensions: ['won', 'levelsCompleted', 'progressGain', 'actionEfficiency', 'stateCoverageGain'],
    values: [won, levelsCompleted, progressGain, actionEfficiency, stateCoverageGain],
    named: { won, levelsCompleted, progressGain, actionEfficiency, stateCoverageGain },
  };
}

export class HypothesisEvaluator {
  evaluate({ gameId, proposal, evidenceRefs, evidenceLedger }) {
    if (!proposal?.id || !proposal?.baseline) {
      throw new Error('hypothesis evaluation requires a durable proposal');
    }
    const hypothesis = normalizeHypothesis(proposal);
    const requestedRefs = Array.isArray(evidenceRefs)
      ? [...new Set(evidenceRefs.map(String))].slice(0, 64)
      : [];
    const events = Array.isArray(evidenceLedger) ? evidenceLedger : [];
    const byId = new Map(events.map((event) => [event.id, event]));
    const resolvedEvidence = requestedRefs.map((id) => byId.get(id)).filter(Boolean);
    const missingEvidenceRefs = requestedRefs.filter((id) => !byId.has(id));
    const proposalBelongsToGame = proposal.gameId === gameId;
    const evidenceBelongsToGame = resolvedEvidence.every((event) => event.gameId === gameId);
    const baseline = typeof proposal.baseline.evidenceRef === 'string' && proposal.baseline.evidenceRef
      ? byId.get(proposal.baseline.evidenceRef) : null;
    const baselineValid = Boolean(baseline && baseline.gameId === gameId
      && Number.isSafeInteger(baseline.sequence) && baseline.sequence > 0
      && typeof baseline.attemptId === 'string' && baseline.attemptId
      && typeof baseline.episodeId === 'string' && baseline.episodeId
      && Number.isSafeInteger(baseline.actionIndex) && baseline.actionIndex >= 0
      && typeof baseline.frameHash === 'string' && baseline.frameHash
      && baseline.actionIndex === proposal.baseline.actionIndex
      && baseline.frameHash === proposal.baseline.frameHash
      && (proposal.baseline.attemptId === undefined || baseline.attemptId === proposal.baseline.attemptId)
      && (proposal.baseline.episodeId === undefined || baseline.episodeId === proposal.baseline.episodeId));
    const evidencePostdatesProposal = baselineValid && resolvedEvidence.every((event) =>
      Number.isSafeInteger(event.sequence) && event.sequence > baseline.sequence);
    // Action counters restart at each attempt. Delayed evaluation may use the
    // original scope's later evidence, but a new attempt/episode needs a new
    // proposal rather than retrospectively confirming the old experiment.
    const evidenceScopeValid = baselineValid && resolvedEvidence.every((event) =>
      event.attemptId === baseline.attemptId && event.episodeId === baseline.episodeId);
    const actionEvidence = resolvedEvidence.filter((event) => event.type === 'environment-action');
    const { predictionChecks, missingExactFrames } = checkPredictions(hypothesis.predictions, actionEvidence);
    const hasEvidence = requestedRefs.length > 0 && missingEvidenceRefs.length === 0;
    const hasSubstantiveHypothesis = Boolean(
      hypothesis.hypothesis && hypothesis.plan && hypothesis.predictions.length,
    );
    const evidenceBoundaryValid = hasEvidence
      && evidenceBelongsToGame
      && evidencePostdatesProposal
      && evidenceScopeValid
      && hasSubstantiveHypothesis
      && proposalBelongsToGame
      && predictionChecks.totalClaims > 0
      && predictionChecks.unmatchedPredictions.length === 0
      && !missingExactFrames;
    const outcome = !evidenceBoundaryValid
      ? 'inconclusive'
      : predictionChecks.matchedClaims === predictionChecks.totalClaims
        ? 'confirmed'
        : 'contradicted';

    const reasons = [];
    if (!hasSubstantiveHypothesis) reasons.push('proposal requires a hypothesis, plan, and at least one structured prediction');
    if (!proposalBelongsToGame) reasons.push('proposal belongs to another game');
    if (!requestedRefs.length) reasons.push('evaluation supplied no evidence references');
    if (missingEvidenceRefs.length) reasons.push(`unknown evidence references: ${missingEvidenceRefs.join(', ')}`);
    if (!evidenceBelongsToGame) reasons.push('evidence references cross a game boundary');
    if (!baselineValid) reasons.push('proposal baseline must resolve to matching durable game evidence with sequence, attempt and episode identity');
    if (!evidencePostdatesProposal) reasons.push('all evaluation evidence must be produced after the proposal baseline');
    if (!evidenceScopeValid) reasons.push('evaluation evidence must stay in the proposal baseline attempt and episode; propose a new experiment after restart or reset');
    if (!predictionChecks.totalClaims) reasons.push('predictions contain no externally checkable expected fields');
    if (missingExactFrames) reasons.push('frame-diff or local-invariant predictions require exact before/after grids on the cited action evidence');
    if (predictionChecks.unmatchedPredictions.length) {
      reasons.push(`no matching post-proposal action evidence for predictions: ${predictionChecks.unmatchedPredictions.join(', ')}`);
    }
    if (predictionChecks.matchedClaims !== predictionChecks.totalClaims) {
      reasons.push(`only ${predictionChecks.matchedClaims}/${predictionChecks.totalClaims} prediction claims matched observed evidence`);
    }
    if (outcome === 'confirmed') {
      reasons.push('all declared prediction fields matched the cited later evidence; no policy or tool was installed');
    } else if (outcome === 'contradicted') {
      reasons.push('cited later evidence contradicted at least one declared prediction field');
    }

    const matchedEvidenceIds = new Set(
      predictionChecks.checks.map((check) => check.evidenceId).filter(Boolean),
    );
    const scopedActionEvidence = matchedEvidenceIds.size > 0
      ? actionEvidence.filter((event) => matchedEvidenceIds.has(event.id))
      : actionEvidence;
    const orderedActions = scopedActionEvidence
      .slice()
      .sort((a, b) => Number(a.sequence || 0) - Number(b.sequence || 0));
    let deadEndAnchor;
    let confirmedInvariant;
    if (hypothesis.scope && outcome === 'contradicted' && baseline) {
      const tokens = orderedActions.map((event) => canonicalActionToken(event.action, event.data));
      const cycle = canonicalActionCycle(tokens);
      const startHash = orderedActions[0]?.beforeHash ?? baseline.frameHash;
      const endHash = orderedActions.at(-1)?.afterHash ?? orderedActions.at(-1)?.frameHash ?? null;
      const contiguous = orderedActions.every((event, index) => (
        index === 0
        || String(orderedActions[index - 1].afterHash ?? orderedActions[index - 1].frameHash ?? '')
          === String(event.beforeHash ?? '')
      ));
      const closedStateLoop = Boolean(
        orderedActions.length > 0
        && contiguous
        && startHash
        && endHash
        && startHash === endHash,
      );
      const baseTokens = cycle.period > 0 ? tokens.slice(0, cycle.period) : tokens;
      const phaseAnchors = closedStateLoop
        ? Array.from({ length: cycle.period }, (_, offset) => {
          const phaseTokens = [...baseTokens.slice(offset), ...baseTokens.slice(0, offset)];
          const startFrameHashes = [...new Set([
            ...(offset === 0 && startHash ? [startHash] : []),
            ...orderedActions
              .filter((_, idx) => idx % cycle.period === offset)
              .map((event) => event.beforeHash)
              .filter(Boolean),
          ])];
          return {
            offset,
            startFrameHashes,
            tokens: phaseTokens,
            repeatable: true,
          };
        })
        : [{
          offset: 0,
          startFrameHashes: startHash ? [startHash] : [],
          tokens,
          repeatable: false,
        }];
      const anchorFrameHashes = [...new Set(phaseAnchors.flatMap((phase) => phase.startFrameHashes))];
      deadEndAnchor = {
        schema: DEAD_END_ANCHOR_SCHEMA,
        proposalId: proposal.id,
        scope: hypothesis.scope,
        relaxationLevel: hypothesis.relaxationLevel,
        parentHypothesisId: hypothesis.parentHypothesisId,
        gameId,
        attemptId: baseline.attemptId,
        episodeId: baseline.episodeId,
        baselineSequence: baseline.sequence,
        lastEvidenceSequence: orderedActions.at(-1)?.sequence ?? baseline.sequence,
        baselineEvidenceRef: baseline.id,
        evidenceRefs: orderedActions.map((event) => event.id),
        closedStateLoop,
        phaseAnchors,
        anchorFrameHashes,
        actionSignature: tokens,
        cyclePeriod: closedStateLoop ? cycle.period : tokens.length,
        canonicalCycle: closedStateLoop ? cycle.canonical : JSON.stringify(tokens),
      };
    } else if (hypothesis.scope && outcome === 'confirmed' && baseline) {
      confirmedInvariant = {
        schema: CONFIRMED_INVARIANT_SCHEMA,
        proposalId: proposal.id,
        scope: hypothesis.scope,
        relaxationLevel: hypothesis.relaxationLevel,
        parentHypothesisId: hypothesis.parentHypothesisId,
        gameId,
        attemptId: baseline.attemptId,
        episodeId: baseline.episodeId,
        baselineEvidenceRef: baseline.id,
        evidenceRefs: orderedActions.map((event) => event.id),
        verifiedPredictionCount: predictionChecks.totalPredictions,
        verifiedClaimCount: predictionChecks.matchedClaims,
      };
    }

    return deepFreeze({
      evaluator: 'arc-hypothesis-evidence-v2',
      evaluatedAt: new Date().toISOString(),
      proposalId: proposal.id,
      outcome,
      evidenceBoundaryValid,
      predictionChecks,
      evidence: resolvedEvidence.map((event) => ({
        id: event.id,
        type: event.type,
        action: event.action ?? null,
        data: event.data ?? {},
        beforeHash: event.beforeHash ?? null,
        afterHash: event.afterHash ?? event.frameHash ?? null,
        levelDelta: event.levelDelta ?? 0,
        state: event.state ?? null,
        actionIndex: event.actionIndex ?? null,
      })),
      ...(deadEndAnchor ? { deadEndAnchor } : {}),
      ...(confirmedInvariant ? { confirmedInvariant } : {}),
      missingEvidenceRefs,
      reasons,
    });
  }
}

function normalizePrediction(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const action = bounded(value.action, 64);
  const expectedInput = value.expected && typeof value.expected === 'object' && !Array.isArray(value.expected)
    ? value.expected
    : {};
  const expected = {};
  if (typeof expectedInput.changed === 'boolean') expected.changed = expectedInput.changed;
  if (expectedInput.levelDeltaAtLeast !== undefined) {
    expected.levelDeltaAtLeast = nonNegativeInteger(expectedInput.levelDeltaAtLeast);
  }
  if (expectedInput.state !== undefined) expected.state = bounded(expectedInput.state, 128);
  if (expectedInput.afterHash !== undefined) expected.afterHash = bounded(expectedInput.afterHash, 128);
  if (expectedInput.changedCellCount !== undefined) {
    if (!Number.isSafeInteger(expectedInput.changedCellCount)
        || expectedInput.changedCellCount < 0
        || expectedInput.changedCellCount > 4096) {
      throw new Error('prediction expected.changedCellCount must be an integer from 0 through 4096');
    }
    expected.changedCellCount = expectedInput.changedCellCount;
  }
  if (expectedInput.changedBounds !== undefined) {
    expected.changedBounds = expectedInput.changedBounds === null
      ? null
      : normalizeGridRegion(expectedInput.changedBounds, 'expected.changedBounds');
  }
  if (expectedInput.invariantRegion !== undefined) {
    expected.invariantRegion = normalizeGridRegion(expectedInput.invariantRegion, 'expected.invariantRegion');
  }
  if (expectedInput.expectedCells !== undefined) {
    expected.expectedCells = normalizeExpectedCells(expectedInput.expectedCells);
  }
  const data = value.data && typeof value.data === 'object' && !Array.isArray(value.data)
    ? Object.fromEntries(Object.entries(value.data).slice(0, 16).map(([key, item]) => [bounded(key, 64), primitive(item)]))
    : {};
  return {
    action,
    data,
    expected,
    rationale: bounded(value.rationale, 1000),
  };
}

function normalizeGridRegion(region, label) {
  if (!region || typeof region !== 'object' || Array.isArray(region)) {
    throw new Error(`prediction ${label} must be a region object`);
  }
  const { x, y, width, height } = region;
  if (!Number.isSafeInteger(x) || x < 0 || x > 63
      || !Number.isSafeInteger(y) || y < 0 || y > 63
      || !Number.isSafeInteger(width) || width < 1 || width > 64
      || !Number.isSafeInteger(height) || height < 1 || height > 64
      || x + width > 64 || y + height > 64) {
    throw new Error(`prediction ${label} coordinates must fit within a 64x64 grid`);
  }
  return { x, y, width, height };
}

function normalizeExpectedCells(cells) {
  if (!Array.isArray(cells) || cells.length < 1 || cells.length > 32) {
    throw new Error('prediction expected.expectedCells must contain 1 through 32 cell expectations');
  }
  return cells.map((cell, index) => {
    if (!cell || typeof cell !== 'object' || Array.isArray(cell)
        || !Number.isSafeInteger(cell.x) || cell.x < 0 || cell.x > 63
        || !Number.isSafeInteger(cell.y) || cell.y < 0 || cell.y > 63
        || cell.after === undefined) {
      throw new Error(`prediction expected.expectedCells[${index}] requires integer x, y (0..63) and after`);
    }
    return {
      x: cell.x,
      y: cell.y,
      ...(cell.before !== undefined ? { before: primitive(cell.before) } : {}),
      after: primitive(cell.after),
    };
  });
}

function checkPredictions(predictions, evidence) {
  const remaining = evidence.slice().sort((a, b) => Number(a.sequence || 0) - Number(b.sequence || 0));
  const checks = [];
  const unmatchedPredictions = [];
  let totalClaims = 0;
  let matchedClaims = 0;
  let missingExactFrames = false;

  predictions.forEach((prediction, predictionIndex) => {
    const evidenceIndex = remaining.findIndex((event) => matchesAction(prediction, event));
    if (evidenceIndex < 0) {
      unmatchedPredictions.push(`prediction-${predictionIndex + 1}`);
      const claimCount = Object.keys(prediction.expected).filter((key) => EXPECTED_KEYS.has(key)).length;
      totalClaims += claimCount;
      checks.push({ predictionIndex, prediction, evidenceId: null, claims: [], matched: false });
      return;
    }
    const event = remaining.splice(evidenceIndex, 1)[0];
    const claims = [];
    for (const [key, expected] of Object.entries(prediction.expected)) {
      if (!EXPECTED_KEYS.has(key)) continue;
      if (FRAME_GRID_EXPECTED_KEYS.has(key) && !hasRectangularBeforeAfter(event)) {
        missingExactFrames = true;
        totalClaims += 1;
        claims.push({ field: key, expected, actual: null, matched: false });
        continue;
      }
      const { actual, matched } = evaluateClaim(key, expected, event);
      totalClaims += 1;
      if (matched) matchedClaims += 1;
      claims.push({ field: key, expected, actual, matched });
    }
    checks.push({
      predictionIndex,
      prediction,
      evidenceId: event.id,
      claims,
      matched: claims.length > 0 && claims.every((claim) => claim.matched),
    });
  });

  return {
    missingExactFrames,
    predictionChecks: deepFreeze({
      totalPredictions: predictions.length,
      totalClaims,
      matchedClaims,
      accuracy: totalClaims ? matchedClaims / totalClaims : 0,
      unmatchedPredictions,
      checks,
    }),
  };
}

function matchesAction(prediction, event) {
  if (!prediction.action || event.action !== prediction.action) return false;
  const eventData = event.data && typeof event.data === 'object' ? event.data : {};
  return Object.entries(prediction.data || {}).every(([key, value]) => String(eventData[key]) === String(value));
}

function hasRectangularBeforeAfter(event) {
  return isRectangularGrid(event?.beforeObservation?.frame) && isRectangularGrid(event?.observation?.frame);
}

function isRectangularGrid(grid) {
  return Array.isArray(grid)
    && grid.length > 0
    && Array.isArray(grid[0])
    && grid[0].length > 0
    && grid.every((row) => Array.isArray(row) && row.length === grid[0].length);
}

function evaluateClaim(key, expected, event) {
  if (key === 'levelDeltaAtLeast') {
    const actual = actualFor(key, event);
    return { actual, matched: Number(actual) >= Number(expected) };
  }
  if (key === 'changed' || key === 'state' || key === 'afterHash') {
    const actual = actualFor(key, event);
    return { actual, matched: String(actual) === String(expected) };
  }
  const beforeGrid = event.beforeObservation.frame;
  const afterGrid = event.observation.frame;
  const delta = gridDelta(beforeGrid, afterGrid);
  if (key === 'changedCellCount') {
    const actual = delta.changed === null ? null : delta.changed.length;
    return { actual, matched: actual === expected };
  }
  if (key === 'changedBounds') {
    const actual = computeChangedBounds(delta.changed);
    return { actual, matched: canonicalJson(actual) === canonicalJson(expected) };
  }
  if (key === 'invariantRegion') {
    const { x, y, width, height } = expected;
    const inBounds = y + height <= beforeGrid.length
      && y + height <= afterGrid.length
      && x + width <= beforeGrid[0].length
      && x + width <= afterGrid[0].length;
    let preserved = inBounds;
    if (inBounds) {
      for (let ry = y; ry < y + height && preserved; ry += 1) {
        for (let rx = x; rx < x + width; rx += 1) {
          if (String(beforeGrid[ry][rx]) !== String(afterGrid[ry][rx])) {
            preserved = false;
            break;
          }
        }
      }
    }
    const actual = preserved ? expected : { ...expected, preserved: false };
    return { actual, matched: preserved };
  }
  if (key === 'expectedCells') {
    const actual = expected.map((cell) => {
      const beforeVal = cell.y < beforeGrid.length && cell.x < beforeGrid[0].length
        ? beforeGrid[cell.y][cell.x]
        : null;
      const afterVal = cell.y < afterGrid.length && cell.x < afterGrid[0].length
        ? afterGrid[cell.y][cell.x]
        : null;
      return {
        x: cell.x,
        y: cell.y,
        ...(cell.before !== undefined ? { before: beforeVal } : {}),
        after: afterVal,
      };
    });
    const matched = expected.every((cell, index) => {
      const observed = actual[index];
      const inBounds = cell.y < afterGrid.length && cell.x < afterGrid[0].length
        && (cell.before === undefined || (cell.y < beforeGrid.length && cell.x < beforeGrid[0].length));
      if (!inBounds) return false;
      if (cell.before !== undefined && String(observed.before) !== String(cell.before)) return false;
      return String(observed.after) === String(cell.after);
    });
    return { actual, matched };
  }
  return { actual: null, matched: false };
}

function computeChangedBounds(changed) {
  if (!changed || !changed.length) return null;
  const xs = changed.map(([x]) => x);
  const ys = changed.map(([, y]) => y);
  return {
    x: Math.min(...xs),
    y: Math.min(...ys),
    width: Math.max(...xs) - Math.min(...xs) + 1,
    height: Math.max(...ys) - Math.min(...ys) + 1,
  };
}

function actualFor(key, event) {
  switch (key) {
    case 'changed': return String(event.beforeHash || '') !== String(event.afterHash || event.frameHash || '');
    case 'levelDeltaAtLeast': return Number(event.levelDelta || 0);
    case 'state': return String(event.state || '');
    case 'afterHash': return String(event.afterHash || event.frameHash || '');
    default: return null;
  }
}

function primitive(value) {
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  return bounded(value, 256);
}

function bounded(value, limit = MAX_TEXT) {
  return String(value ?? '').trim().slice(0, limit);
}

function nonNegativeInteger(value) {
  const parsed = Number.parseInt(value ?? 0, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
  return value;
}
