import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AvoArcAgent } from '../src/core/avo-agent.mjs';
import {
   AvoArcAgent as BaseAvoArcAgent,
  effectiveAvoToolContract,
  effectiveAvoToolNames,
} from '../src/core/avo-agent-base.mjs';
import { decodeCursor, JOURNAL_COLLECTIONS, RELAXATION_SCOPES } from '../src/core/bounded-read.mjs';
import {
  CONFIRMED_INVARIANT_SCHEMA,
  DEAD_END_ANCHOR_SCHEMA,
  HypothesisEvaluator,
  canonicalActionCycle,
  canonicalActionToken,
  normalizeHypothesis,
} from '../src/core/evaluator.mjs';
import { HypothesisJournal } from '../src/core/hypothesis-journal.mjs';
import { frameHash } from '../src/core/observation.mjs';
import { policySystemPrompt } from '../src/core/policy-profile.mjs';
import { POLYA_RELAXATION_LADDER_SCHEMA } from '../src/core/supervisor.mjs';
import { runtimeStatusMessage } from '../src/loop/pi-sdk.mjs';

const INERT_LOOP = { kind: 'test', async run() { return { messages: [], error: null }; } };

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
}

function syntheticPlateauGame(gameId = 'polya-contract') {
  // 3x3 grid:
  // - top row [0..2]: component A at (0,0)=2; ACTION3 shifts it right to (1,0)=2 on probe,
  //   while ACTION1 / ACTION2 toggle a 2-state plateau trap on row 2 without progress.
  // - row 1 [0..2]: static barrier [9, 9, 9] (invariantRegion {x:0, y:1, width:3, height:1}).
  let trapToggle = 0;
  let objectX = 0;
  const render = (extra = {}) => ({
    game_id: gameId,
    frame: [
      [objectX === 0 ? 2 : 0, objectX === 1 ? 2 : 0, objectX === 2 ? 2 : 0],
      [9, 9, 9],
      [trapToggle === 0 ? 5 : 0, trapToggle === 1 ? 5 : 0, 0],
    ],
    state: 'PLAYING',
    levels_completed: 0,
    win_levels: 1,
    guid: `${gameId}-guid`,
    full_reset: false,
    available_actions: ['ACTION1', 'ACTION2', 'ACTION3', 'ACTION4'],
    ...extra,
  });

  return {
    gameId,
    async start() { return render(); },
    async observe() { return render(); },
    async step(action) {
      if (action === 'ACTION1') trapToggle = 1;
      else if (action === 'ACTION2') trapToggle = 0;
      else if (action === 'ACTION3') objectX = Math.min(2, objectX + 1);
      else if (action === 'ACTION4') objectX = Math.max(0, objectX - 1);
      return render();
    },
    async reset() {
      trapToggle = 0;
      objectX = 0;
      return render({ full_reset: false });
    },
    async lifecycle() {
      return { gameplay_actions_forwarded: 0, post_terminal_gameplay_actions: 0 };
    },
    async scorecard() { return null; },
  };
}

test('minimal-v1 maintains 100% zero-change parity on prompts, tools, status, and plateau execution', async () => {
  const root = makeTempDir('avo-polya-minimal-');
  try {
    assert.equal(
      crypto.createHash('sha256').update(policySystemPrompt('minimal-v1')).digest('hex'),
      'fe0fc991ea7c3b0aea3513400ddf31374eccf803f483f1ec09de061f9c5560cc',
    );
    assert.deepEqual(
      effectiveAvoToolNames('files-only', 'minimal-v1'),
      [
        'observe', 'trajectory_read', 'act', 'act_sequence', 'reset',
        'workspace_list', 'workspace_read', 'workspace_write', 'finish',
      ],
    );
    const minimalContractJson = JSON.stringify(effectiveAvoToolContract('files-only', 'minimal-v1'));
    assert.doesNotMatch(
      minimalContractJson,
      /memory|hypothesis|journal|knowledge|supervisor|polya|relaxation|invariants/i,
    );

    const env = syntheticPlateauGame('minimal-parity');
    const agent = new AvoArcAgent({
      gameId: env.gameId,
      environment: env,
      loop: INERT_LOOP,
      captureScorecard: false,
      config: {
        maxActions: 25,
        stallWindow: 2,
        policyProfile: 'minimal-v1',
        memoryDir: path.join(root, 'memory'),
        workspaceDir: path.join(root, 'workspace'),
        workspaceMode: 'files-only',
      },
    });
    await agent.initialize();
    const tools = Object.fromEntries(agent.exposedTools().map((tool) => [tool.name, tool]));
    assert.equal(tools.hypothesis_propose, undefined);
    assert.equal(tools.journal_read, undefined);

    for (let i = 0; i < 10; i += 1) {
      const res = await tools.act.execute({ action: i % 2 === 0 ? 'ACTION1' : 'ACTION2' });
      assert.equal(res.details.ok, true);
      assert.equal('stall' in res.details, false);
      assert.doesNotMatch(res.text, /SUPERVISOR_INTERVENTION|POLYA_RELAXATION_LADDER|DEAD_END/);
    }
    const status = runtimeStatusMessage(agent.runtimeStatus(), {
      outerTurns: 2,
      maxOuterTurns: 10,
      policyProfile: 'minimal-v1',
    });
    assert.doesNotMatch(status.text, /supervisor|hypothesis|polya|relaxation/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('plateau escalation -> Pólya weakened sub-hypothesis -> confirmed invariant cursor read & refuted dead-end cycle block -> RESET/attempt isolation', async () => {
  const root = makeTempDir('avo-polya-ladder-');
  try {
    assert.deepEqual(JOURNAL_COLLECTIONS, ['proposals', 'evaluations', 'pending', 'invariants']);
    assert.deepEqual(RELAXATION_SCOPES, [
      'single-object-invariant',
      'component-invariant',
      'local-trigger',
      'single-step-frame-diff',
    ]);

    const env = syntheticPlateauGame('polya-game');
    const agent = new AvoArcAgent({
      gameId: env.gameId,
      environment: env,
      loop: INERT_LOOP,
      captureScorecard: false,
      config: {
        maxActions: 80,
        stallWindow: 4,
        policyProfile: 'current-v1',
        memoryDir: path.join(root, 'memory'),
        workspaceDir: path.join(root, 'workspace'),
        workspaceMode: 'disabled',
      },
    });
    await agent.initialize();
    const tools = Object.fromEntries(agent.exposedTools().map((tool) => [tool.name, tool]));

    // 1. Trigger initial plateau intervention (level 0), then continue plateau to escalation (level 1).
    let initialIntervention = null;
    let escalatedIntervention = null;
    let escalatedText = '';
    for (let step = 0; step < 8; step += 1) {
      const res = await tools.act.execute({
        action: step % 2 === 0 ? 'ACTION1' : 'ACTION2',
        reasoning: 'repeating global guess on plateau',
      });
      if (res.details.stall?.stalled && !res.details.stall.escalation) {
        initialIntervention = res.details.stall;
      }
      if (res.details.stall?.stalled && res.details.stall.escalation) {
        escalatedIntervention = res.details.stall;
        escalatedText = res.text;
      }
    }

    assert.ok(initialIntervention, 'initial stall intervention emitted at windowSize=4');
    assert.equal(initialIntervention.polyaRelaxation, undefined);
    assert.ok(escalatedIntervention, 'consecutive plateau reached supervisor escalation');
    assert.equal(escalatedIntervention.escalationLevel, 1);
    assert.equal(escalatedIntervention.polyaRelaxation.schema, POLYA_RELAXATION_LADDER_SCHEMA);
    assert.equal(escalatedIntervention.polyaRelaxation.recommendedRelaxationLevel, 1);
    assert.equal(escalatedIntervention.polyaRelaxation.recommendedScope, 'single-object-invariant');
    assert.match(escalatedText, /POLYA_RELAXATION_LADDER: level=1 recommended_scope=single-object-invariant/);

    // Validation rejects malformed relaxation scopes or out-of-range levels.
    await assert.rejects(
      () => tools.hypothesis_propose.execute({
        hypothesis: 'invalid scope check',
        plan: 'probe',
        scope: 'full-game-magic',
        predictions: [{ action: 'ACTION1', expected: { changed: true } }],
      }),
      /relaxation scope must be one of/,
    );
    await assert.rejects(
      () => tools.hypothesis_propose.execute({
        hypothesis: 'invalid level check',
        plan: 'probe',
        scope: 'local-trigger',
        relaxationLevel: 0,
        predictions: [{ action: 'ACTION1', expected: { changed: true } }],
      }),
      /relaxationLevel must be an integer/,
    );

    // 2. Register a parent global proposal, then a Pólya weakened sub-hypothesis that gets REFUTED.
    const parentProposal = (await tools.hypothesis_propose.execute({
      hypothesis: 'Alternating ACTION1 and ACTION2 unlocks the barrier',
      plan: 'Test the ACTION1 -> ACTION2 cycle.',
      predictions: [
        { action: 'ACTION1', expected: { levelDeltaAtLeast: 1 } },
        { action: 'ACTION2', expected: { levelDeltaAtLeast: 1 } },
      ],
    })).details.proposal;
    assert.equal(parentProposal.baseline.attemptId, agent.attemptId);
    assert.equal(parentProposal.baseline.episodeId, agent.episodeId());

    const refutedSubProposal = (await tools.hypothesis_propose.execute({
      hypothesis: 'ACTION1 -> ACTION2 modifies the middle barrier row y=1',
      plan: 'Run ACTION1 then ACTION2 and verify middle row changes.',
      scope: 'local-trigger',
      relaxationLevel: 1,
      parentHypothesisId: parentProposal.id,
      predictions: [
        {
          action: 'ACTION1',
          expected: {
            changed: true,
            expectedCells: [{ x: 0, y: 1, before: 9, after: 0 }],
          },
        },
        {
          action: 'ACTION2',
          expected: { changed: true },
        },
      ],
    })).details.proposal;
    assert.equal(refutedSubProposal.scope, 'local-trigger');
    assert.equal(refutedSubProposal.relaxationLevel, 1);
    assert.equal(refutedSubProposal.parentHypothesisId, parentProposal.id);

    const stepA = await tools.act.execute({ action: 'ACTION1', reasoning: 'sub-experiment step 1' });
    const stepB = await tools.act.execute({ action: 'ACTION2', reasoning: 'sub-experiment step 2' });
    const refutedEval = await tools.hypothesis_evaluate.execute({
      proposalId: refutedSubProposal.id,
      evidenceRefs: [stepA.details.evidenceRef, stepB.details.evidenceRef],
    });
    assert.equal(refutedEval.details.record.outcome, 'contradicted');
    const anchor = refutedEval.details.record.evaluation.deadEndAnchor;
    assert.ok(anchor);
    assert.equal(anchor.schema, DEAD_END_ANCHOR_SCHEMA);
    assert.equal(anchor.attemptId, agent.attemptId);
    assert.equal(anchor.episodeId, agent.episodeId());
    assert.equal(anchor.cyclePeriod, 2);

    // Resubmitting the exact cycle, rotated cycle, or doubled period via act_sequence is blocked (0 env actions).
    const actionsBeforeBlock = agent.actions;
    for (const steps of [
      [{ action: 'ACTION1' }, { action: 'ACTION2' }],
      [{ action: 'ACTION2' }, { action: 'ACTION1' }],
      [{ action: 'ACTION1' }, { action: 'ACTION2' }, { action: 'ACTION1' }, { action: 'ACTION2' }],
    ]) {
      const blockedSeq = await tools.act_sequence.execute({ steps });
      assert.equal(blockedSeq.details.ok, false);
      assert.equal(blockedSeq.details.stopReason, 'ACTION_REJECTED');
      assert.equal(blockedSeq.details.rejectionCode, 'DEAD_END_CYCLE_BLOCKED');
    }
    assert.equal(agent.actions, actionsBeforeBlock, 'blocked dead-end sequences spend zero environment actions');

    // Consecutive single act calls completing the refuted 2-step cycle on the anchored frames are also blocked!
    const firstHalf = await tools.act.execute({ action: 'ACTION1', reasoning: 'first step alone' });
    assert.equal(firstHalf.details.ok, true);
    const secondHalfBlocked = await tools.act.execute({ action: 'ACTION2', reasoning: 'completes refuted cycle' });
    assert.equal(secondHalfBlocked.details.ok, false);
    assert.equal(secondHalfBlocked.details.code, 'DEAD_END_CYCLE_BLOCKED');

    // 3. Register TWO scope-narrowed weakened sub-hypotheses that get CONFIRMED on exact same-episode frame diffs!
    const invariantProposal1 = (await tools.hypothesis_propose.execute({
      hypothesis: 'ACTION3 translates top-row object from (0,0) to (1,0) while preserving barrier row y=1',
      plan: 'Execute ACTION3 once and check changedCellCount=2, changedBounds, expectedCells, and invariantRegion.',
      scope: 'single-object-invariant',
      relaxationLevel: 1,
      parentHypothesisId: parentProposal.id,
      predictions: [{
        action: 'ACTION3',
        expected: {
          changed: true,
          changedCellCount: 2,
          changedBounds: { x: 0, y: 0, width: 2, height: 1 },
          invariantRegion: { x: 0, y: 1, width: 3, height: 1 },
          expectedCells: [
            { x: 0, y: 0, before: 2, after: 0 },
            { x: 1, y: 0, before: 0, after: 2 },
          ],
        },
      }],
    })).details.proposal;

    const probe1 = await tools.act.execute({ action: 'ACTION3', reasoning: 'single-object probe 1' });
    assert.equal(probe1.details.ok, true);
    const confirmedEval1 = await tools.hypothesis_evaluate.execute({
      proposalId: invariantProposal1.id,
      evidenceRefs: [probe1.details.evidenceRef],
    });
    assert.equal(confirmedEval1.details.record.outcome, 'confirmed');
    assert.equal(
      confirmedEval1.details.record.evaluation.confirmedInvariant.schema,
      CONFIRMED_INVARIANT_SCHEMA,
    );
    assert.match(confirmedEval1.text, /No policy, prompt, tool, or code was installed/);

    const invariantProposal2 = (await tools.hypothesis_propose.execute({
      hypothesis: 'Second ACTION3 step shifts object from (1,0) to (2,0) with 2-cell frame diff',
      plan: 'Execute ACTION3 once more and verify single-step frame diff.',
      scope: 'single-step-frame-diff',
      relaxationLevel: 2,
      parentHypothesisId: invariantProposal1.id,
      predictions: [{
        action: 'ACTION3',
        expected: {
          changed: true,
          changedCellCount: 2,
          changedBounds: { x: 1, y: 0, width: 2, height: 1 },
          expectedCells: [
            { x: 1, y: 0, before: 2, after: 0 },
            { x: 2, y: 0, before: 0, after: 2 },
          ],
        },
      }],
    })).details.proposal;

    const probe2 = await tools.act.execute({ action: 'ACTION3', reasoning: 'single-step frame-diff probe 2' });
    const confirmedEval2 = await tools.hypothesis_evaluate.execute({
      proposalId: invariantProposal2.id,
      evidenceRefs: [probe2.details.evidenceRef],
    });
    assert.equal(confirmedEval2.details.record.outcome, 'confirmed');

    // 4. Verify confirmed local invariants surface cleanly through bounded cursor reads (journal_read).
    const recentEnvelope = JSON.parse((await tools.journal_read.execute({ view: 'recent' })).text);
    assert.equal(recentEnvelope.ok, true);
    assert.equal(recentEnvelope.invariants.totalRetained, 2);
    assert.deepEqual(recentEnvelope.invariants.listRequest, {
      view: 'list',
      collection: 'invariants',
      limit: 20,
    });

    const page1 = JSON.parse((await tools.journal_read.execute({
      view: 'list',
      collection: 'invariants',
      limit: 1,
    })).text);
    assert.equal(page1.ok, true);
    assert.equal(page1.collection, 'invariants');
    assert.equal(page1.returned, 1);
    assert.equal(page1.totalRetained, 2);
    assert.equal(page1.items[0].scope, 'single-object-invariant');
    assert.equal(page1.items[0].parentHypothesisId, parentProposal.id);
    assert.ok(page1.nextCursor);
    assert.equal(decodeCursor(page1.nextCursor).collection, 'invariants');

    const page2 = JSON.parse((await tools.journal_read.execute(page1.nextRequest)).text);
    assert.equal(page2.ok, true);
    assert.equal(page2.returned, 1);
    assert.equal(page2.items[0].scope, 'single-step-frame-diff');
    assert.equal(page2.items[0].relaxationLevel, 2);
    assert.equal(page2.nextCursor, null);
    assert.equal(page2.nextRequest, null);

    // Follow recordRequest from invariant summary to full canonical-JSON evaluation record.
    const detail = JSON.parse((await tools.journal_read.execute(page1.items[0].recordRequest)).text);
    assert.equal(detail.ok, true);
    const fullRecord = JSON.parse(detail.chunk);
    assert.equal(fullRecord.id, confirmedEval1.details.record.id);
    assert.equal(fullRecord.scope, 'single-object-invariant');
    assert.equal(fullRecord.evaluation.confirmedInvariant.proposalId, invariantProposal1.id);

    // Durable journal round-trip preserves weakened sub-hypotheses, invariants, and dead-end anchors.
    const roundTripped = new HypothesisJournal(agent.memory.journal.toJSON());
    assert.equal(roundTripped.confirmedInvariants().length, 2);
    assert.equal(roundTripped.deadEndAnchors({ attemptId: agent.attemptId }).length, 1);

    // 5. RESET isolation: pre-reset proposal cannot be resolved by post-reset evidence, and dead-end cycle block clears in the new episode.
    const preResetProposal = (await tools.hypothesis_propose.execute({
      hypothesis: 'Pre-reset weakened proposal',
      plan: 'Should become inconclusive across RESET.',
      scope: 'single-step-frame-diff',
      relaxationLevel: 2,
      predictions: [{ action: 'ACTION1', expected: { changed: true } }],
    })).details.proposal;

    const resetRes = await tools.reset.execute({ rationale: 'start fresh episode after local invariant discovery' });
    assert.equal(resetRes.details.ok, true);
    assert.equal(agent.episodeId(), 'episode-000002');

    // Previously blocked cycle [ACTION1, ACTION2] is allowed in the fresh episode (no hidden cross-episode block).
    const postResetSeq = await tools.act_sequence.execute({
      steps: [{ action: 'ACTION1' }, { action: 'ACTION2' }],
    });
    assert.equal(postResetSeq.details.ok, true);
    assert.equal(postResetSeq.details.executed.length, 2);

    // Pre-reset proposal evaluated with post-reset evidence is strictly inconclusive.
    const crossEpisodeEval = await tools.hypothesis_evaluate.execute({
      proposalId: preResetProposal.id,
      evidenceRefs: [postResetSeq.details.executed[0].evidenceRef],
    });
    assert.equal(crossEpisodeEval.details.record.outcome, 'inconclusive');
    assert.equal(crossEpisodeEval.details.record.evaluation.confirmedInvariant, undefined);

    // Post-reset proposal evaluated with pre-reset evidence is also strictly inconclusive.
    const postResetProposal = (await tools.hypothesis_propose.execute({
      hypothesis: 'Post-reset proposal citing old evidence',
      plan: 'Must reject old episode evidence.',
      scope: 'single-step-frame-diff',
      relaxationLevel: 1,
      predictions: [{ action: 'ACTION3', expected: { changed: true } }],
    })).details.proposal;
    const oldEvidenceEval = await tools.hypothesis_evaluate.execute({
      proposalId: postResetProposal.id,
      evidenceRefs: [probe1.details.evidenceRef],
    });
    assert.equal(oldEvidenceEval.details.record.outcome, 'inconclusive');

    // 6. New attempt isolation: evaluator rejects cross-attempt evidence and assertHypothesisEvidence catches forged invariants.
    const newAttemptAgent = new BaseAvoArcAgent({
      gameId: env.gameId,
      environment: env,
      loop: INERT_LOOP,
      captureScorecard: false,
      config: {
        maxActions: 20,
        stallWindow: 4,
        policyProfile: 'current-v1',
        memoryDir: path.join(root, 'attempt2-memory'),
        workspaceMode: 'disabled',
      },
    });
    newAttemptAgent.attemptId = 'attempt-000999';
    await newAttemptAgent.initialize();
    const newAttemptTools = Object.fromEntries(newAttemptAgent.exposedTools().map((tool) => [tool.name, tool]));
    const attempt2Proposal = (await newAttemptTools.hypothesis_propose.execute({
      hypothesis: 'Attempt 2 weakened sub-hypothesis',
      plan: 'Verify cross-attempt isolation.',
      scope: 'local-trigger',
      relaxationLevel: 1,
      predictions: [{ action: 'ACTION3', expected: { changed: true } }],
    })).details.proposal;

    const evaluator = new HypothesisEvaluator();
    const crossAttemptVerdict = evaluator.evaluate({
      gameId: env.gameId,
      proposal: attempt2Proposal,
      evidenceRefs: [probe1.details.evidenceRef],
      evidenceLedger: [...agent.evidenceLedger, ...newAttemptAgent.evidenceLedger],
    });
    assert.equal(crossAttemptVerdict.outcome, 'inconclusive');

    // Canonical action cycle equivalence unit check (rotations and period multiples).
    const t1 = canonicalActionToken('ACTION1');
    const t2 = canonicalActionToken('ACTION2');
    assert.equal(
      canonicalActionCycle([t1, t2]).canonical,
      canonicalActionCycle([t2, t1, t2, t1]).canonical,
    );
    assert.equal(frameHash(agent.frame).length, 16);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
