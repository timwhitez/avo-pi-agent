import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AvoArcAgent } from '../src/core/avo-agent.mjs';
import { policySystemPrompt } from '../src/core/policy-profile.mjs';
import { createPiSdkLoop, effectivePiSystemPrompt } from '../src/loop/pi-sdk.mjs';
import {
  assertSingleWindowPrefixFreeze,
  contextReceiptsFor,
} from './support/context-receipts.mjs';
import { environment, runAgent, scripted } from './support/pi-agent-run.mjs';
import { providerCapabilities } from './support/provider.mjs';
import { sendText, sendToolCall, withLoopback } from './support/responses-loopback.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
}

test('current-v1 non-compacting multi-turn run (including plateau escalation & Pólya sub-experiment) keeps systemPrompt and tools 100% byte-identical on the wire', async () => {
  const root = makeTempDir('avo-prefix-freeze-current-');
  try {
    // Environment repeats a plateau on ACTION1 so supervisor intervenes at turn 2 and escalates at turn 4,
    // while ACTION6 advances to WIN so the loop finishes cleanly without transcript compaction.
    let won = false;
    const plateauEnv = environment({
      gameId: 'prefix-current-v1',
      step(action, data) {
        if (action === 'ACTION6' && data?.x === 1 && data?.y === 1) {
          won = true;
        }
        return {
          game_id: 'prefix-current-v1',
          frame: [[won ? 9 : 1, 0], [0, won ? 9 : 0]],
          state: won ? 'WIN' : 'PLAYING',
          levels_completed: won ? 3 : 0,
          win_levels: 3,
          guid: 'guid-1',
          available_actions: ['ACTION1', 'ACTION6'],
        };
      },
    });

    const turns = [
      { callId: 'c1', name: 'act', args: { action: 'ACTION1', reasoning: 'probe 1' } },
      { callId: 'c2', name: 'act', args: { action: 'ACTION1', reasoning: 'probe 2 triggers stall' } },
      { callId: 'c3', name: 'act', args: { action: 'ACTION1', reasoning: 'probe 3' } },
      { callId: 'c4', name: 'act', args: { action: 'ACTION1', reasoning: 'probe 4' } },
      { callId: 'c5', name: 'act', args: { action: 'ACTION1', reasoning: 'probe 5' } },
      { callId: 'c6', name: 'act', args: { action: 'ACTION1', reasoning: 'probe 6 triggers escalation' } },
      {
        callId: 'c7',
        name: 'hypothesis_propose',
        args: {
          hypothesis: 'ACTION6 at (1,1) changes the frame and completes the level',
          plan: 'Single-step weakened sub-experiment at (1,1).',
          scope: 'single-step-frame-diff',
          relaxationLevel: 1,
          predictions: [{ action: 'ACTION6', data: { x: 1, y: 1 }, expected: { changed: true } }],
        },
      },
      { callId: 'c8', name: 'act', args: { action: 'ACTION6', x: 1, y: 1, reasoning: 'execute discriminating probe' } },
    ];

    await withLoopback(scripted(turns), async ({ url, raw, bodies }) => {
      const run = await runAgent({
        url,
        root,
        policyProfile: 'current-v1',
        env: plateauEnv,
        stallWindow: 2,
        maxOuterTurns: 12,
        gameId: 'prefix-current-v1',
      });

      assert.equal(run.result.won, true);
      assert.equal(run.result.mechanismMetrics.contextCompactions, 0, 'no compaction occurred in single window');
      assert.ok(run.result.mechanismMetrics.supervisorInterventions >= 2, 'supervisor intervened and escalated');
      assert.equal(raw.length, 8, 'eight consecutive non-compacting provider requests were dispatched');

      const frozen = assertSingleWindowPrefixFreeze({
        rawBodies: raw,
        receipts: run.context,
        expectedSystemPrompt: effectivePiSystemPrompt(policySystemPrompt('current-v1'), 'disabled'),
      });

      // Verify all avo_provider_request telemetry events carry the exact same static prefix digests.
      const requestEvents = run.events.filter((event) => event.type === 'avo_provider_request');
      assert.equal(requestEvents.length, raw.length);
      for (const reqEvent of requestEvents) {
        assert.equal(reqEvent.effective.systemPromptSha256, frozen.systemPromptSha256);
        assert.equal(reqEvent.effective.toolDefinitionsSha256, frozen.toolDefinitionsSha256);
        assert.equal(reqEvent.effective.staticPrefixSha256, frozen.staticPrefixSha256);
      }

      // Dynamic supervisor escalation & Pólya ladder hints appear solely in trailing function_call_output items,
      // and dynamic outer_turns/environment_actions appear solely in the final runtime-status user item.
      const postEscalationBody = bodies[6];
      const prefixItemsJson = JSON.stringify([postEscalationBody.input[0], postEscalationBody.tools]);
      assert.doesNotMatch(prefixItemsJson, /SUPERVISOR_INTERVENTION|POLYA_RELAXATION_LADDER|AVO_RUNTIME_STATUS/);
      const trailingItemsJson = JSON.stringify(postEscalationBody.input.slice(2));
      assert.match(trailingItemsJson, /SUPERVISOR_INTERVENTION/);
      assert.match(trailingItemsJson, /POLYA_RELAXATION_LADDER/);
      assert.match(JSON.stringify(postEscalationBody.input.at(-1)), /outer_turns=6\/12/);
    }, { AVO_TRANSCRIPT_RECENT_TOOL_RESULTS: '12' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('minimal-v1 consecutive non-compacting turns preserve 100% byte-identical systemPrompt and tool definitions', async () => {
  const root = makeTempDir('avo-prefix-freeze-minimal-');
  try {
    let steps = 0;
    const minimalEnv = environment({
      gameId: 'prefix-minimal-v1',
      step() {
        steps += 1;
        return {
          game_id: 'prefix-minimal-v1',
          frame: [[steps, 0], [0, 0]],
          state: steps >= 3 ? 'WIN' : 'PLAYING',
          levels_completed: steps >= 3 ? 3 : steps,
          win_levels: 3,
          guid: 'guid-1',
          available_actions: ['ACTION1', 'ACTION6'],
        };
      },
    });

    const turns = [
      { callId: 'm1', name: 'observe', args: {} },
      { callId: 'm2', name: 'act', args: { action: 'ACTION1', reasoning: 's1' } },
      { callId: 'm3', name: 'act', args: { action: 'ACTION1', reasoning: 's2' } },
      { callId: 'm4', name: 'act', args: { action: 'ACTION1', reasoning: 's3' } },
    ];

    await withLoopback(scripted(turns), async ({ url, raw }) => {
      const run = await runAgent({
        url,
        root,
        policyProfile: 'minimal-v1',
        env: minimalEnv,
        stallWindow: 4,
        maxOuterTurns: 10,
        gameId: 'prefix-minimal-v1',
      });

      assert.equal(run.result.won, true);
      assert.equal(run.result.mechanismMetrics.contextCompactions, 0);
      assert.equal(raw.length, 4);

      assertSingleWindowPrefixFreeze({
        rawBodies: raw,
        receipts: run.context,
        expectedSystemPrompt: effectivePiSystemPrompt(policySystemPrompt('minimal-v1'), 'disabled'),
      });
    });

    // Fixture helper produces constant staticPrefixSha256 across turns.
    const syntheticReceipts = contextReceiptsFor({
      runId: 'run-prefix',
      versionedGameId: 'g01-v1',
      modelCalls: 3,
    });
    const prepared = syntheticReceipts.filter((r) => r.phase === 'prepared');
    assert.equal(prepared.length, 3);
    assert.equal(new Set(prepared.map((r) => r.staticPrefixSha256)).size, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('pi-sdk prefix-freeze guard rejects mid-run systemPrompt or tool schema drift before HTTP dispatch', async () => {
  for (const driftKind of ['systemPrompt', 'tools']) {
    const root = makeTempDir(`avo-prefix-drift-${driftKind}-`);
    try {
      const events = [];
      let turnCounter = 0;
      const script = (index, response) => {
        if (index === 1) {
          sendToolCall(response, {
            responseId: 'r1',
            callId: 'drift_call_1',
            name: 'observe',
            args: {},
          });
        } else {
          sendText(response, 'r2', 'unreachable');
        }
      };

      await withLoopback(script, async ({ url, raw }) => {
        const loop = await createPiSdkLoop({
          provider: {
            baseUrl: url,
            apiKey: process.env.OPENAI_API_KEY,
            model: 'offline-production-model',
            reasoningEffort: 'max',
            capabilities: providerCapabilities('max'),
          },
          workspaceMode: 'disabled',
          policyProfile: 'minimal-v1',
          maxOuterTurns: 4,
          toolResultMaxChars: 24_000,
        }, {
          onEvent: (event) => events.push(event),
          onPayload: (payload) => {
            turnCounter += 1;
            if (turnCounter < 2) return undefined;
            if (driftKind === 'systemPrompt') {
              const mutatedInput = payload.input.slice();
              mutatedInput[0] = { ...mutatedInput[0], content: `${mutatedInput[0].content}\ndynamic_turn=2` };
              return { ...payload, input: mutatedInput };
            }
            const mutatedTools = payload.tools.map((tool, i) => (
              i === 0 ? { ...tool, description: `${tool.description} (turn 2)` } : tool
            ));
            return { ...payload, tools: mutatedTools };
          },
        });

        const agent = new AvoArcAgent({
          gameId: 'drift-guard-v1',
          environment: environment({ gameId: 'drift-guard-v1' }),
          loop,
          captureScorecard: false,
          config: {
            maxActions: 10,
            stallWindow: 4,
            memoryDir: path.join(root, 'memory'),
            workspaceMode: 'disabled',
            policyProfile: 'minimal-v1',
            toolResultMaxChars: 24_000,
          },
        });
        await agent.initialize();
        const result = await agent.run();
        assert.match(String(result.error || ''), /drifted across turns|differs from the frozen policy prompt/);
        assert.equal(raw.length, 1, 'drifted second turn was blocked before HTTP dispatch');
        const failedReceipts = events
          .filter((e) => e.type === 'avo_audit_receipt' && e.receipt?.phase === 'failed-before-dispatch')
          .map((e) => e.receipt);
        assert.equal(failedReceipts.length, 1);
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test('current-v2 and minimal-v2 preserve 100% byte-identical static prefix across multi-turn runs', async () => {
  for (const policyProfile of ['current-v2', 'minimal-v2']) {
    const root = makeTempDir(`avo-prefix-freeze-${policyProfile}-`);
    try {
      let steps = 0;
      const v2Env = environment({
        gameId: `prefix-${policyProfile}`,
        step() {
          steps += 1;
          const won = steps >= 2;
          return {
            game_id: `prefix-${policyProfile}`,
            frame: [[steps, 0], [0, won ? 9 : 0]],
            state: won ? 'WIN' : 'PLAYING',
            levels_completed: won ? 3 : 0,
            win_levels: 3,
            guid: 'guid-v2',
            available_actions: ['ACTION1'],
          };
        },
      });
      const turns = [
        { callId: 'w1', name: 'write', args: { path: 'note.txt', content: 'v2 prefix check\n' } },
        { callId: 'r1', name: 'read', args: { path: 'note.txt' } },
        { callId: 'a1', name: 'act', args: { action: 'ACTION1', reasoning: 'step 1' } },
        { callId: 'a2', name: 'act', args: { action: 'ACTION1', reasoning: 'step 2 win' } },
      ];
      await withLoopback(scripted(turns), async ({ url, raw }) => {
        const run = await runAgent({
          url,
          root,
          policyProfile,
          workspaceMode: 'files-only',
          env: v2Env,
          stallWindow: 4,
          maxOuterTurns: 10,
          gameId: `prefix-${policyProfile}`,
        });
        assert.equal(run.result.won, true);
        assert.equal(raw.length, 4);
        assertSingleWindowPrefixFreeze({
          rawBodies: raw,
          receipts: run.context,
          expectedSystemPrompt: effectivePiSystemPrompt(
            policySystemPrompt(policyProfile, { workspaceMode: 'files-only' }),
            'files-only',
          ),
        });
      }, { AVO_TRANSCRIPT_RECENT_TOOL_RESULTS: '12' });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});
