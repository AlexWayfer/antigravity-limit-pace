export const MINUTE = 60 * 1000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const FIVE_HOURS_MS = 5 * HOUR;
export const SEVEN_DAYS_MS = 7 * DAY;

export const VISIBILITIES = ['Always', 'When close', 'Never'];
export const FIGURES_MODES = ['Used / pace', 'Deviation', 'Used + deviation', 'Used only'];
export const INDICATORS = ['Bar', 'Ring', 'Both', 'None'];

export const DEFAULT_SETTINGS = Object.freeze({
  gemini: 'Always',
  claude: 'Always',
  threshold: 0,
  figures: 'Used / pace',
  indicator: 'Bar',
  showForecast: true,
  showReset: true,
  showContext: true,
  contextCompactK: 150,
  autoCompact: true,
  showCompactionCount: true,
});

function toChoice(value, allowed, fallback) {
  return typeof value === 'string' && allowed.includes(value) ? value : fallback;
}

function toThreshold(value) {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : 0;
}

function toCompactK(value) {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? Math.min(1000, Math.max(0, Math.round(n))) : DEFAULT_SETTINGS.contextCompactK;
}

export function normalizeSettings(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    gemini: toChoice(src.gemini, VISIBILITIES, DEFAULT_SETTINGS.gemini),
    claude: toChoice(src.claude, VISIBILITIES, DEFAULT_SETTINGS.claude),
    threshold: toThreshold(src.threshold ?? DEFAULT_SETTINGS.threshold),
    figures: toChoice(src.figures, FIGURES_MODES, DEFAULT_SETTINGS.figures),
    indicator: toChoice(src.indicator, INDICATORS, DEFAULT_SETTINGS.indicator),
    showForecast: typeof src.showForecast === 'boolean' ? src.showForecast : DEFAULT_SETTINGS.showForecast,
    showReset: typeof src.showReset === 'boolean' ? src.showReset : DEFAULT_SETTINGS.showReset,
    showContext: typeof src.showContext === 'boolean' ? src.showContext : DEFAULT_SETTINGS.showContext,
    contextCompactK: toCompactK(src.contextCompactK ?? DEFAULT_SETTINGS.contextCompactK),
    autoCompact: typeof src.autoCompact === 'boolean' ? src.autoCompact : DEFAULT_SETTINGS.autoCompact,
    showCompactionCount:
      typeof src.showCompactionCount === 'boolean'
        ? src.showCompactionCount
        : DEFAULT_SETTINGS.showCompactionCount,
  };
}

export function formatLeft(ms) {
  const minutes = Math.max(0, Math.round(ms / MINUTE));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes % 60}m`;
  return `${minutes}m`;
}

function classifyFamily(cfg) {
  const id = String(cfg?.modelId ?? '');
  const label = String(cfg?.label ?? '');
  if (/gemini|orchestrator/i.test(id) || /gemini|orchestrator/i.test(label)) {
    return 'gemini';
  }
  if (/claude/i.test(id) || /claude/i.test(label)) {
    return 'claude';
  }
  return 'other';
}

function bucketSignature(quotaInfo) {
  const rem = Number(quotaInfo?.remainingFraction ?? 1).toFixed(6);
  const rst = String(quotaInfo?.resetTime ?? '');
  return `${rem}|${rst}`;
}

function extractPlan(raw) {
  const us = raw?.userStatus ?? raw ?? {};
  return (
    us?.userTier?.name ||
    us?.planStatus?.planInfo?.planName ||
    null
  );
}

export function parseUserStatus(raw) {
  const us = raw?.userStatus ?? raw ?? {};
  const plan = extractPlan(raw);

  const configs = Array.isArray(us?.cascadeModelConfigData?.clientModelConfigs)
    ? us.cascadeModelConfigData.clientModelConfigs
    : [];

  const byFamily = { gemini: new Map(), claude: new Map(), other: new Map() };

  for (const cfg of configs) {
    const q = cfg?.quotaInfo;
    if (!q || (q.remainingFraction == null && !q.resetTime)) continue;
    const fam = classifyFamily(cfg);
    const sig = bucketSignature(q);
    if (!byFamily[fam].has(sig)) {
      byFamily[fam].set(sig, {
        remainingFraction: Number(q.remainingFraction ?? 1),
        resetTime: q.resetTime ?? null,
        models: [],
      });
    }
    byFamily[fam].get(sig).models.push(cfg.label || cfg.modelId || '');
  }

  // Merge 'other' (e.g. GPT-OSS) into 'claude' when they share the exact same quota bucket.
  for (const [sig, entry] of byFamily.other.entries()) {
    if (byFamily.claude.has(sig)) {
      byFamily.claude.get(sig).models.push(...entry.models);
      byFamily.other.delete(sig);
    }
  }

  const pools = [];
  const pushBuckets = (fam, baseKey, baseLabel) => {
    const entries = [...byFamily[fam].values()];
    entries.forEach((entry, idx) => {
      const suffix = entries.length > 1 ? ` ${idx + 1}` : '';
      const key = entries.length > 1 && idx > 0 ? `${baseKey}-${idx + 1}` : baseKey;
      pools.push({
        key,
        visibilityKey: baseKey === 'other' ? 'claude' : baseKey,
        label: `${baseLabel}${suffix}`,
        remainingFraction: entry.remainingFraction,
        resetTime: entry.resetTime,
      });
    });
  };

  pushBuckets('gemini', 'gemini', 'Gemini');
  pushBuckets('claude', 'claude', 'Claude');
  pushBuckets('other', 'other', 'Other');

  return { plan, pools };
}

function classifySummaryGroup(group) {
  const text = `${group?.displayName ?? ''} ${group?.description ?? ''}`;
  if (/gemini/i.test(text)) {
    return { fam: 'gemini', baseKey: 'gemini', baseLabel: 'Gemini', visibilityKey: 'gemini' };
  }
  if (/claude|anthropic|gpt|3p/i.test(text)) {
    return { fam: 'claude', baseKey: 'claude', baseLabel: 'Claude', visibilityKey: 'claude' };
  }
  return { fam: 'other', baseKey: 'other', baseLabel: 'Other', visibilityKey: 'claude' };
}

function detectBucketWindow(bucket) {
  const win = String(bucket?.window ?? '').trim().toLowerCase();
  if (win === 'weekly' || win === '7d' || win === '168h') return '7d';
  if (win === '5h' || win === 'five_hour') return '5h';

  const hint = `${bucket?.bucketId ?? ''} ${bucket?.displayName ?? ''}`;
  if (/week|7d|168h/i.test(hint)) return '7d';
  if (/5h|5\s*h|five\s*hour|hour/i.test(hint)) return '5h';
  return null;
}

export function parseQuotaSummary(summaryRaw, userStatusRaw = null) {
  const plan = userStatusRaw ? extractPlan(userStatusRaw) : null;
  const root = summaryRaw?.response ?? summaryRaw ?? {};
  const groups = Array.isArray(root?.groups) ? root.groups : [];

  const bucketsByFam = { gemini: [], claude: [], other: [] };

  for (const group of groups) {
    const info = classifySummaryGroup(group);
    const buckets = Array.isArray(group?.buckets) ? group.buckets : [];
    for (const b of buckets) {
      if (!b || b.disabled) continue;
      if (b.remainingFraction == null && !b.resetTime) continue;
      bucketsByFam[info.fam].push({
        info,
        windowKind: detectBucketWindow(b),
        remainingFraction: Number(b.remainingFraction ?? 1),
        resetTime: b.resetTime ?? null,
      });
    }
  }

  const orderRank = (w) => (w === '7d' ? 0 : w === '5h' ? 1 : 2);
  const pools = [];
  const usedKeys = new Set();

  for (const fam of ['gemini', 'claude', 'other']) {
    const list = bucketsByFam[fam].sort((a, b) => orderRank(a.windowKind) - orderRank(b.windowKind));
    for (let i = 0; i < list.length; i += 1) {
      const item = list[i];
      const suffix = item.windowKind || String(i + 1);
      let key = `${item.info.baseKey}-${suffix}`;
      if (usedKeys.has(key)) {
        key = `${key}-${i + 1}`;
      }
      usedKeys.add(key);
      pools.push({
        key,
        visibilityKey: item.info.visibilityKey,
        label: item.info.baseLabel,
        windowKind: item.windowKind,
        remainingFraction: item.remainingFraction,
        resetTime: item.resetTime,
      });
    }
  }

  if (pools.length === 0 && userStatusRaw) {
    return parseUserStatus(userStatusRaw);
  }

  return { plan, pools };
}

export function measurePool(pool, now = Date.now(), threshold = 0) {
  const remaining = Math.min(1, Math.max(0, Number(pool?.remainingFraction ?? 1)));
  const used = Math.min(100, Math.max(0, (1 - remaining) * 100));
  const resetMs = pool?.resetTime ? Date.parse(pool.resetTime) : NaN;
  const hasReset = Number.isFinite(resetMs);
  const rawLeftMs = hasReset ? resetMs - now : 0;
  const leftMs = Math.max(0, rawLeftMs);

  const isWeekly =
    pool?.windowKind === '7d'
      ? true
      : pool?.windowKind === '5h'
        ? false
        : hasReset && leftMs > FIVE_HOURS_MS + 5 * MINUTE;
  const windowMs = isWeekly ? SEVEN_DAYS_MS : FIVE_HOURS_MS;
  const windowKind = isWeekly ? '7d' : '5h';

  const elapsed = !hasReset
    ? 0
    : rawLeftMs <= 0
      ? 100
      : Math.min(100, Math.max(0, (1 - leftMs / windowMs) * 100));

  const usedRounded = Math.round(used);
  const elapsedRounded = Math.round(elapsed);
  const diff = usedRounded - elapsedRounded;

  const margin = toThreshold(threshold);
  const level =
    used <= 0
      ? 'behind'
      : diff > margin
        ? 'ahead'
        : diff >= -margin
          ? 'close'
          : 'behind';

  let forecast = null;
  let forecastPendingText = '';
  if (hasReset && rawLeftMs > 0) {
    if (elapsed >= 2) {
      if (used <= 0) {
        forecast = {
          runsOut: false,
          projectedAtReset: 0,
          remainingAtReset: 100,
          text: '100% at reset',
        };
      } else {
        const elapsedMs = windowMs - leftMs;
        const timeToEmptyMs = ((100 - used) / used) * elapsedMs;
        if (timeToEmptyMs < leftMs) {
          forecast = {
            runsOut: true,
            timeToEmptyMs,
            text: `Runs out in ${formatLeft(timeToEmptyMs)}`,
          };
        } else {
          const projectedAtReset = Math.min(100, Math.round((used / elapsed) * 100));
          const remainingAtReset = Math.max(0, 100 - projectedAtReset);
          forecast = {
            runsOut: false,
            projectedAtReset,
            remainingAtReset,
            text: `${remainingAtReset}% at reset`,
          };
        }
      }
    } else if (used > 0) {
      const elapsedMs = windowMs - leftMs;
      const waitMs = Math.max(MINUTE, windowMs * 0.02 - elapsedMs);
      forecastPendingText = `Forecast in ${formatLeft(waitMs)}`;
    }
  }

  const resetText = !hasReset
    ? ''
    : rawLeftMs <= 0
      ? 'Resetting…'
      : `Resets in ${formatLeft(leftMs)}`;

  return {
    key: pool.key,
    visibilityKey: pool.visibilityKey || pool.key,
    label: pool.label,
    windowKind,
    windowMs,
    remainingFraction: remaining,
    resetTime: pool.resetTime ?? null,
    leftMs,
    used,
    elapsed,
    usedRounded,
    elapsedRounded,
    diff,
    level,
    forecast,
    forecastPendingText,
    resetText,
  };
}

export function formatFigures(measured, figuresMode = DEFAULT_SETTINGS.figures) {
  const signedDiff = `${measured.diff > 0 ? '+' : ''}${measured.diff}%`;
  switch (figuresMode) {
    case 'Deviation':
      return signedDiff;
    case 'Used + deviation':
      return `${measured.usedRounded}% / ${measured.elapsedRounded}% · ${signedDiff}`;
    case 'Used only':
      return `${measured.usedRounded}% used`;
    case 'Used / pace':
    default:
      return `${measured.usedRounded}% / ${measured.elapsedRounded}%`;
  }
}

export function filterPools(measuredList, settings = DEFAULT_SETTINGS) {
  return measuredList.filter((pool) => {
    const vis = settings[pool.visibilityKey] ?? settings[pool.key] ?? 'Always';
    if (vis === 'Never') return false;
    if (vis === 'When close') return pool.level !== 'behind';
    return true;
  });
}
