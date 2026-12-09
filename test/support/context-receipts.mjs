import assert from 'node:assert/strict';

import { extractStaticRequestPrefix } from '../../src/loop/pi-sdk.mjs';
import { buildContextReceipt, sha256 } from '../../src/trajectory/audit-events.mjs';

// Real-shaped context receipts for one run/game (#359, #400). The production Pi loop
// emits one `prepared` receipt per logical model request and, per HTTP attempt,
// a `dispatch-attempt` followed by a `response-observed`, preserving a frozen
// static prefix digest (systemPrompt + tool definitions) across non-compacting turns.
export function contextReceiptsFor({
  runId,
  versionedGameId,
  modelCalls,
  cliAttempt = 1,
  attemptId = null,
  startSequence = 1,
  systemPromptSha256 = 's'.repeat(64).replace(/s/g, 'b'),
  toolDefinitionsSha256 = 't'.repeat(64).replace(/t/g, 'c'),
}) {
  const staticPrefixSha256 = sha256(`${systemPromptSha256}\n${toolDefinitionsSha256}`);
  const receipts = [];
  let recordSequence = 0;
  for (let index = 0; index < modelCalls; index += 1) {
    const requestSequence = startSequence + index;
    const scope = { runId, versionedGameId, attemptId };
    const timing = () => {
      recordSequence += 1;
      return { recordSequence, monotonicTime: recordSequence * 1_000, clockDomain: 'fixture-context-receipts' };
    };
    const digest = String(index + 1).padStart(64, 'a');
    receipts.push(buildContextReceipt({
      scope,
      requestSequence,
      phase: 'prepared',
      payloadCanonicalSha256: digest,
      systemPromptSha256,
      toolDefinitionsSha256,
      staticPrefixSha256,
      inputChars: 512 + index,
      ...timing(),
    }));
    receipts.push(buildContextReceipt({
      scope,
      requestSequence,
      phase: 'dispatch-attempt',
      httpAttempt: 1,
      coverage: { complete: true, omittedCount: 0, reason: null },
      payloadCanonicalSha256: digest,
      systemPromptSha256,
      toolDefinitionsSha256,
      staticPrefixSha256,
      wireBodySha256: digest,
      wireMatchesPayload: true,
      wireBytes: 512 + index,
      ...timing(),
    }));
    receipts.push(buildContextReceipt({
      scope,
      requestSequence,
      phase: 'response-observed',
      httpAttempt: 1,
      responseStatus: 200,
      payloadCanonicalSha256: digest,
      ...timing(),
    }));
  }
  return receipts.map((receipt) => (cliAttempt === null ? receipt : { ...receipt, cliAttempt }));
}

/**
 * Asserts single-window prefix byte-freeze across consecutive non-compacting
 * wire requests: systemPrompt bytes, tool definitions bytes, and all prior
 * non-status conversation items remain 100% byte-identical, while dynamic
 * runtime counters and supervisor hints appear exclusively in trailing items.
 */
export function assertSingleWindowPrefixFreeze({
  rawBodies,
  receipts = [],
  expectedSystemPrompt = null,
}) {
  assert.ok(Array.isArray(rawBodies) && rawBodies.length >= 2, 'requires at least 2 wire requests');
  const parsed = rawBodies.map((raw) => JSON.parse(raw));
  const prefixes = parsed.map((payload) => extractStaticRequestPrefix(payload));
  const first = prefixes[0];
  if (expectedSystemPrompt !== null) {
    assert.equal(first.systemPromptText, expectedSystemPrompt);
  }
  assert.equal(
    /AVO_RUNTIME_STATUS|SUPERVISOR_INTERVENTION|POLYA_RELAXATION_LADDER|environment_actions=|outer_turns=/.test(first.systemPromptBytes),
    false,
    'dynamic runtime counters or supervisor guidance must never enter systemPrompt',
  );
  assert.equal(
    /AVO_RUNTIME_STATUS|SUPERVISOR_INTERVENTION|POLYA_RELAXATION_LADDER|environment_actions=|outer_turns=/.test(first.toolDefinitionsBytes),
    false,
    'dynamic runtime counters or supervisor guidance must never enter tool schemas',
  );

  for (let turn = 1; turn < parsed.length; turn += 1) {
    const current = prefixes[turn];
    assert.equal(
      current.systemPromptBytes,
      first.systemPromptBytes,
      `turn ${turn + 1} systemPrompt wire bytes drifted from turn 1`,
    );
    assert.equal(
      current.toolDefinitionsBytes,
      first.toolDefinitionsBytes,
      `turn ${turn + 1} tool definitions wire bytes drifted from turn 1`,
    );
    assert.equal(current.staticPrefixSha256, first.staticPrefixSha256);

    // Every item before the previous turn's trailing runtime-status message
    // must remain 100% byte-identical in the next non-compacted turn.
    const prevInput = parsed[turn - 1].input;
    const currInput = parsed[turn].input;
    assert.ok(currInput.length > prevInput.length, `turn ${turn + 1} should append trailing items`);
    for (let idx = 0; idx < prevInput.length - 1; idx += 1) {
      assert.equal(
        JSON.stringify(currInput[idx]),
        JSON.stringify(prevInput[idx]),
        `turn ${turn + 1} mutated non-compacted historical input[${idx}]`,
      );
    }
    const trailingStatusText = JSON.stringify(currInput.at(-1));
    assert.match(trailingStatusText, /\[AVO_RUNTIME_STATUS v2\]/);
  }

  const relevantReceipts = receipts.filter(
    (receipt) => receipt.phase === 'prepared' || receipt.phase === 'dispatch-attempt',
  );
  for (const receipt of relevantReceipts) {
    assert.equal(receipt.systemPromptSha256, first.systemPromptSha256);
    assert.equal(receipt.toolDefinitionsSha256, first.toolDefinitionsSha256);
    assert.equal(receipt.staticPrefixSha256, first.staticPrefixSha256);
  }
  return first;
}
