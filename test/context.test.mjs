import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_COMPACT_K,
  formatTokens,
  inferModelContextLimit,
  measureContext,
  parseTranscriptContext,
  readConversationContext,
} from '../src/context.mjs';

test('inferModelContextLimit returns 1M for Gemini and 200K for Claude', () => {
  assert.equal(inferModelContextLimit('gemini-4-hydrogen-medium'), 1_000_000);
  assert.equal(inferModelContextLimit('claude-sonnet-4-6'), 200_000);
  assert.equal(inferModelContextLimit('unknown-model'), 200_000);
});

test('formatTokens formats thousands and millions cleanly', () => {
  assert.equal(formatTokens(0), '0');
  assert.equal(formatTokens(850), '850');
  assert.equal(formatTokens(44_230), '44.2K');
  assert.equal(formatTokens(250_000), '250K');
  assert.equal(formatTokens(1_000_000), '1M');
});

test('parseTranscriptContext extracts latest PLANNER_RESPONSE token totals', () => {
  const jsonl = [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'hi' }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-hydrogen-medium',
      input_tokens: 10_000,
      cache_read_tokens: 0,
      output_tokens: 500,
    }),
    JSON.stringify({
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-hydrogen-medium',
      input_tokens: 2_500,
      cache_read_tokens: 40_000,
      output_tokens: 1_000,
    }),
    JSON.stringify({ step_index: 3, type: 'GENERIC', content: 'tool output' }),
  ].join('\n');

  const parsed = parseTranscriptContext(jsonl);
  assert.equal(parsed.model, 'gemini-4-hydrogen-medium');
  assert.equal(parsed.inputTokens, 2_500);
  assert.equal(parsed.cacheReadTokens, 40_000);
  assert.equal(parsed.outputTokens, 1_000);
  assert.equal(parsed.currentTokens, 43_500);
  assert.equal(parsed.maxTokens, 1_000_000);
  assert.equal(parsed.justCompacted, false);
  assert.equal(parsed.compactInFlight, false);
});

test('parseTranscriptContext detects CHECKPOINT compaction and resets justCompacted after new turn', () => {
  const compactedJsonl = [
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-carbon-medium',
      input_tokens: 10_000,
      cache_read_tokens: 180_000,
      output_tokens: 1_200,
    }),
    JSON.stringify({
      step_index: 2,
      type: 'USER_INPUT',
      content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>',
    }),
    JSON.stringify({
      step_index: 3,
      type: 'CHECKPOINT',
      status: 'DONE',
      output_tokens: 9_400,
    }),
  ].join('\n');

  const afterCompact = parseTranscriptContext(compactedJsonl);
  assert.equal(afterCompact.model, 'gemini-4-carbon-medium');
  assert.equal(afterCompact.currentTokens, 9_400);
  assert.equal(afterCompact.justCompacted, true);
  assert.equal(afterCompact.compactInFlight, false);

  const inFlightJsonl = [
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-carbon-medium',
      input_tokens: 5_000,
      cache_read_tokens: 80_000,
      output_tokens: 600,
    }),
    JSON.stringify({
      step_index: 2,
      type: 'USER_INPUT',
      content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>',
    }),
  ].join('\n');

  const inFlight = parseTranscriptContext(inFlightJsonl);
  assert.equal(inFlight.currentTokens, 85_600);
  assert.equal(inFlight.compactInFlight, true);
  assert.equal(inFlight.justCompacted, false);

  const resumedJsonl = [
    compactedJsonl,
    JSON.stringify({
      step_index: 4,
      type: 'USER_INPUT',
      content: '<CONTEXT_SUMMARY>sum</CONTEXT_SUMMARY>\n<USER_REQUEST>\nNext task\n</USER_REQUEST>',
    }),
  ].join('\n');

  const resumed = parseTranscriptContext(resumedJsonl);
  assert.equal(resumed.currentTokens, 9_400);
  assert.equal(resumed.justCompacted, false);
});

test('measureContext computes percentages, compact tick, and warning levels', () => {
  const low = measureContext({ model: 'gemini-4-hydrogen-medium', currentTokens: 50_000 }, 250);
  assert.equal(low.maxTokens, 1_000_000);
  assert.equal(low.compactTokens, 250_000);
  assert.equal(low.usedPct, 5);
  assert.equal(low.compactPct, 25);
  assert.equal(low.level, 'behind');

  const warn = measureContext({ model: 'gemini-4-hydrogen-medium', currentTokens: 210_000 }, 250);
  assert.equal(warn.level, 'close');

  const high = measureContext({ model: 'gemini-4-hydrogen-medium', currentTokens: 260_000 }, 250);
  assert.equal(high.level, 'ahead');

  const claude = measureContext({ model: 'claude-sonnet-4-6', currentTokens: 170_000 }, 250);
  assert.equal(claude.maxTokens, 200_000);
  assert.equal(claude.compactPct, null);
  assert.equal(claude.level, 'close');

  assert.equal(DEFAULT_COMPACT_K, 150);
  const atDefault = measureContext({ model: 'gemini-4-hydrogen-medium', currentTokens: 150_000 });
  assert.equal(atDefault.compactTokens, 150_000);
  assert.equal(atDefault.level, 'ahead');
});

test('parseTranscriptContext exposes stepIndex and hasPostTurnActivity for clean turn-end detection', () => {
  const cleanEnd = parseTranscriptContext(
    [
      JSON.stringify({ step_index: 10, type: 'USER_INPUT', content: 'hello' }),
      JSON.stringify({
        step_index: 11,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-carbon-medium',
        input_tokens: 15_000,
        cache_read_tokens: 190_000,
        output_tokens: 1_200,
      }),
    ].join('\n'),
  );
  assert.equal(cleanEnd.stepIndex, 11);
  assert.equal(cleanEnd.hasPostTurnActivity, false);

  const withToolStepAfter = parseTranscriptContext(
    [
      JSON.stringify({
        step_index: 11,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-carbon-medium',
        input_tokens: 15_000,
        cache_read_tokens: 190_000,
        output_tokens: 1_200,
      }),
      JSON.stringify({ step_index: 12, type: 'GENERIC', content: 'tool result' }),
    ].join('\n'),
  );
  assert.equal(withToolStepAfter.stepIndex, 11);
  assert.equal(withToolStepAfter.hasPostTurnActivity, true);

  const withUserFollowUp = parseTranscriptContext(
    [
      JSON.stringify({
        step_index: 11,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-carbon-medium',
        input_tokens: 15_000,
        cache_read_tokens: 190_000,
        output_tokens: 1_200,
      }),
      JSON.stringify({ step_index: 12, type: 'USER_INPUT', content: '<USER_REQUEST>wait</USER_REQUEST>' }),
    ].join('\n'),
  );
  assert.equal(withUserFollowUp.hasPostTurnActivity, true);
});

test('readConversationContext reads specified conversationId or falls back to newest transcript', async () => {
  const brain = await mkdtemp(join(tmpdir(), 'limit-pace-brain-'));
  try {
    const convA = join(brain, 'conv-a', '.system_generated', 'logs');
    const convB = join(brain, 'conv-b', '.system_generated', 'logs');
    await mkdir(convA, { recursive: true });
    await mkdir(convB, { recursive: true });

    await writeFile(
      join(convA, 'transcript.jsonl'),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-hydrogen-medium',
        input_tokens: 1000,
        cache_read_tokens: 2000,
        output_tokens: 300,
      }) + '\n',
      'utf8',
    );
    await writeFile(
      join(convB, 'transcript.jsonl'),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        model: 'claude-sonnet-4-6',
        input_tokens: 5000,
        cache_read_tokens: 15000,
        output_tokens: 500,
      }) + '\n',
      'utf8',
    );

    const byId = await readConversationContext({ brainDir: brain, conversationId: 'conv-a' });
    assert.equal(byId.conversationId, 'conv-a');
    assert.equal(byId.currentTokens, 3300);

    const latest = await readConversationContext({ brainDir: brain });
    assert.ok(latest.currentTokens > 0);
  } finally {
    await rm(brain, { recursive: true, force: true });
  }
});
