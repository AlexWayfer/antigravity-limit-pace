import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SETTINGS,
  SEVEN_DAYS_MS,
  normalizeSettings,
  parseQuotaSummary,
  parseUserStatus,
  measurePool,
  filterPools,
  formatFigures,
} from '../src/quota.mjs';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-11-28T00:00:00Z');

test('parseUserStatus groups Gemini and Claude pools separately even when both are untouched', () => {
  const reset = new Date(NOW + 5 * HOUR).toISOString();
  const raw = {
    userStatus: {
      userTier: { name: 'Google AI Ultra' },
      planStatus: { planInfo: { planName: 'Pro' } },
      cascadeModelConfigData: {
        clientModelConfigs: [
          { label: 'Gemini 4 Neon (High)', modelId: 'gemini-4-neon-high', quotaInfo: { remainingFraction: 1, resetTime: reset } },
          { label: 'Gemini 4 Carbon (Medium)', modelId: 'gemini-4-carbon-medium', quotaInfo: { remainingFraction: 1, resetTime: reset } },
          { label: 'Orchestrator (Neon)', modelId: 'gemini-pro-orchestrator-neon', quotaInfo: { remainingFraction: 1, resetTime: reset } },
          { label: 'Claude Opus 5.5 (High)', modelId: 'claude-opus-5-5-high', quotaInfo: { remainingFraction: 1, resetTime: reset } },
          { label: 'Claude Sonnet 5.5 (Medium)', modelId: 'claude-sonnet-5-5-medium', quotaInfo: { remainingFraction: 1, resetTime: reset } },
          { label: 'GPT-OSS 120B (Medium)', modelId: 'gpt-oss-120b-medium', quotaInfo: { remainingFraction: 1, resetTime: reset } },
        ],
      },
    },
  };

  const parsed = parseUserStatus(raw);
  assert.equal(parsed.plan, 'Google AI Ultra');
  assert.deepEqual(
    parsed.pools.map((p) => ({ key: p.key, label: p.label, remainingFraction: p.remainingFraction })),
    [
      { key: 'gemini', label: 'Gemini', remainingFraction: 1 },
      { key: 'claude', label: 'Claude', remainingFraction: 1 },
    ],
  );
});

test('measurePool detects 5h vs 7d windows and computes rounded diff and pace levels like claude-limit-pace', () => {
  // 5 days left out of 7d -> elapsed = 2/7 = 28.57% -> rounds to 29%
  const reset7d = new Date(NOW + 5 * DAY).toISOString();

  for (const [threshold, used, expectedLevel] of [
    [0, 29.4, 'close'],   // 29% / 29% -> diff 0 -> close (yellow)
    [0, 28, 'behind'],    // 28% / 29% -> diff -1 -> behind (green)
    [0, 30, 'ahead'],     // 30% / 29% -> diff +1 -> ahead (red)
    [5, 24, 'close'],     // 24% / 29% -> diff -5 -> within 5 -> close (yellow)
    [5, 23, 'behind'],    // 23% / 29% -> diff -6 -> behind (green)
    [5, 34, 'close'],     // 34% / 29% -> diff +5 -> within 5 -> close (yellow)
    [5, 35, 'ahead'],     // 35% / 29% -> diff +6 -> ahead (red)
  ]) {
    const m = measurePool(
      { key: 'gemini', label: 'Gemini', remainingFraction: 1 - used / 100, resetTime: reset7d },
      NOW,
      threshold,
    );
    assert.equal(m.windowKind, '7d');
    assert.equal(m.level, expectedLevel, `threshold=${threshold}, used=${used}`);
  }
});

test('measurePool keeps 0% untouched window green instead of yellow at 0% / 0%', () => {
  const m = measurePool(
    {
      key: 'claude',
      label: 'Claude',
      remainingFraction: 1,
      resetTime: new Date(NOW + 5 * HOUR - 30 * 1000).toISOString(),
    },
    NOW,
    0,
  );
  assert.equal(m.usedRounded, 0);
  assert.equal(m.elapsedRounded, 0);
  assert.equal(m.level, 'behind');
  assert.equal(m.forecast, null); // < 2% of window elapsed
});

test('measurePool calculates forecast after 2% of window has elapsed', () => {
  // 3h 42m left of 5h -> 1h 18m elapsed = 26% of window
  const reset5h = new Date(NOW + (3 * HOUR + 42 * MINUTE)).toISOString();

  // Behind pace: 11.24% used at 26% elapsed -> ~43% used / 57% remaining at reset
  const behind = measurePool(
    { key: 'gemini', label: 'Gemini', remainingFraction: 1 - 0.1124, resetTime: reset5h },
    NOW,
    0,
  );
  assert.equal(behind.usedRounded, 11);
  assert.equal(behind.elapsedRounded, 26);
  assert.equal(behind.diff, -15);
  assert.equal(behind.level, 'behind');
  assert.deepEqual(behind.forecast, {
    runsOut: false,
    projectedAtReset: 43,
    remainingAtReset: 57,
    text: '57% at reset',
  });

  // Untouched after 2% elapsed -> 100% at reset
  const untouched = measurePool(
    { key: 'claude', label: 'Claude', remainingFraction: 1, resetTime: reset5h },
    NOW,
    0,
  );
  assert.equal(untouched.forecast?.text, '100% at reset');

  // Ahead of pace: 50% used after 1h (20% of 5h) -> remaining 50% runs out in 1h 0m
  const ahead = measurePool(
    { key: 'gemini', label: 'Gemini', remainingFraction: 0.5, resetTime: new Date(NOW + 4 * HOUR).toISOString() },
    NOW,
    0,
  );
  assert.equal(ahead.diff, 30);
  assert.equal(ahead.level, 'ahead');
  assert.equal(ahead.forecast?.runsOut, true);
  assert.equal(ahead.forecast?.text, 'Runs out in 1h 0m');
});

test('formatFigures and filterPools honor configurable settings', () => {
  const settings = normalizeSettings({
    gemini: 'Always',
    claude: 'When close',
    threshold: 5,
    figures: 'Deviation',
    indicator: 'Ring',
    showForecast: false,
    showReset: true,
  });
  assert.equal(settings.figures, 'Deviation');
  assert.equal(settings.indicator, 'Ring');
  assert.equal(DEFAULT_SETTINGS.figures, 'Used / pace');
  assert.equal(DEFAULT_SETTINGS.indicator, 'Bar');

  const geminiBehind = measurePool(
    { key: 'gemini', label: 'Gemini', remainingFraction: 0.89, resetTime: new Date(NOW + 3 * HOUR + 42 * MINUTE).toISOString() },
    NOW,
    settings.threshold,
  );
  const claudeBehind = measurePool(
    { key: 'claude', label: 'Claude', remainingFraction: 1, resetTime: new Date(NOW + 5 * HOUR).toISOString() },
    NOW,
    settings.threshold,
  );

  assert.equal(formatFigures(geminiBehind, 'Used / pace'), '11% / 26%');
  assert.equal(formatFigures(geminiBehind, 'Deviation'), '-15%');
  assert.equal(formatFigures(geminiBehind, 'Used + deviation'), '11% / 26% · -15%');
  assert.equal(formatFigures(geminiBehind, 'Used only'), '11% used');

  const visible = filterPools([geminiBehind, claudeBehind], settings);
  assert.deepEqual(visible.map((p) => p.key), ['gemini']);
});

test('parseQuotaSummary extracts weekly and 5h buckets per group and keeps 7d windowKind without resetTime', () => {
  const summaryRaw = {
    response: {
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            {
              bucketId: 'gemini-5h',
              displayName: 'Five Hour Limit Remaining',
              window: '5h',
              remainingFraction: 0.42,
              resetTime: '2026-11-28T03:00:00Z',
            },
            {
              bucketId: 'gemini-weekly',
              displayName: 'Weekly Limit Remaining',
              window: 'weekly',
              remainingFraction: 0.73,
              resetTime: '2026-12-04T14:43:04Z',
            },
          ],
        },
        {
          displayName: 'Claude and GPT models',
          buckets: [
            {
              bucketId: '3p-weekly',
              displayName: 'Weekly Limit Remaining',
              window: 'weekly',
              remainingFraction: 1,
            },
            {
              bucketId: '3p-5h',
              displayName: 'Five Hour Limit Remaining',
              window: '5h',
              remainingFraction: 1,
            },
          ],
        },
      ],
    },
  };

  const userStatusRaw = {
    userStatus: {
      userTier: { name: 'Google AI Ultra' },
    },
  };

  const parsed = parseQuotaSummary(summaryRaw, userStatusRaw);
  assert.equal(parsed.plan, 'Google AI Ultra');
  assert.deepEqual(
    parsed.pools.map((p) => ({
      key: p.key,
      visibilityKey: p.visibilityKey,
      label: p.label,
      windowKind: p.windowKind,
    })),
    [
      { key: 'gemini-7d', visibilityKey: 'gemini', label: 'Gemini', windowKind: '7d' },
      { key: 'gemini-5h', visibilityKey: 'gemini', label: 'Gemini', windowKind: '5h' },
      { key: 'claude-7d', visibilityKey: 'claude', label: 'Claude', windowKind: '7d' },
      { key: 'claude-5h', visibilityKey: 'claude', label: 'Claude', windowKind: '5h' },
    ],
  );

  // Explicit windowKind='7d' must win even when untouched bucket has no resetTime
  const untouchedWeekly = measurePool(parsed.pools[2], NOW, 0);
  assert.equal(untouchedWeekly.windowKind, '7d');
  assert.equal(untouchedWeekly.windowMs, SEVEN_DAYS_MS);
  assert.equal(untouchedWeekly.level, 'behind');
  assert.equal(untouchedWeekly.resetText, '');
});
