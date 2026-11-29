import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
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
