export const DEFAULT_COMPACT_K = 150;

/**
 * Infer a model's maximum context window in tokens from its identifier.
 */
export function inferModelContextLimit(model) {
  const id = String(model ?? '').toLowerCase();
  if (/gemini|orchestrator/.test(id)) return 1_000_000;
  if (/claude/.test(id)) return 200_000;
  return 200_000;
}

/**
 * Return a short family label for a model identifier.
 */
export function modelFamilyLabel(model) {
  const id = String(model ?? '').toLowerCase();
  if (/gemini|orchestrator/.test(id)) return 'Gemini';
  if (/claude/.test(id)) return 'Claude';
  return model ? String(model) : 'Model';
}

/**
 * Format a token count concisely (e.g. 44.2K, 250K, 1M).
 */
export function formatTokens(n) {
  const val = Math.max(0, Math.round(Number(n) || 0));
  if (val >= 1_000_000) {
    const m = val / 1_000_000;
    return `${Number.isInteger(m) || val % 1_000_000 === 0 ? m.toFixed(0) : m.toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (val >= 1_000) {
    const k = val / 1_000;
    const str = val >= 100_000 ? Math.round(k).toString() : k.toFixed(1).replace(/\.0$/, '');
    return `${str}K`;
  }
  return String(val);
}

function isCompactUserInput(content) {
  const raw = String(content ?? '');
  const openTag = '<USER_REQUEST>';
  const closeTag = '</USER_REQUEST>';
  const openIdx = raw.lastIndexOf(openTag);
  if (openIdx >= 0) {
    const rest = raw.slice(openIdx + openTag.length);
    const closeIdx = rest.indexOf(closeTag);
    const inner = (closeIdx >= 0 ? rest.slice(0, closeIdx) : rest).trim();
    return /^\/compact(?:\s|$)/i.test(inner);
  }
  return /^\/compact(?:\s|$)/i.test(raw.trim());
}

/**
 * Return true when a transcript JSONL entry represents a completed context compaction checkpoint.
 */
export function isCompactionCheckpoint(entry) {
  if (!entry || entry.type !== 'CHECKPOINT' || typeof entry.output_tokens !== 'number') {
    return false;
  }
  const status = String(entry.status ?? '').toUpperCase();
  return status !== 'FAILED' && status !== 'CANCELLED' && status !== 'CANCELED';
}

/**
 * Count completed CHECKPOINT compaction entries in a transcript.jsonl chunk.
 */
export function countTranscriptCompactions(jsonlText) {
  if (typeof jsonlText !== 'string' || !jsonlText.includes('CHECKPOINT')) return 0;
  const lines = jsonlText.split(/\r?\n/);
  let count = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.includes('CHECKPOINT')) continue;
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      if (isCompactionCheckpoint(JSON.parse(trimmed))) {
        count += 1;
      }
    } catch {
      // ignore malformed line
    }
  }
  return count;
}

/**
 * Extract the latest PLANNER_RESPONSE or CHECKPOINT token usage from transcript.jsonl text.
 */
export function parseTranscriptContext(jsonlText) {
  if (typeof jsonlText !== 'string' || !jsonlText) return null;
  const lines = jsonlText.split(/\r?\n/);

  let result = null;
  let sawActivityAfterTokenStep = false;
  let compactInFlight = false;
  let sawTerminalSinceCompactCmd = false;

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }

    if (result) {
      if (entry?.model) {
        result.model = String(entry.model);
        break;
      }
      continue;
    }

    const type = entry?.type;
    if (isCompactionCheckpoint(entry)) {
      const outputTokens = Math.max(0, Number(entry.output_tokens) || 0);
      result = {
        model: entry.model ? String(entry.model) : null,
        stepIndex: typeof entry.step_index === 'number' ? entry.step_index : null,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens,
        currentTokens: outputTokens,
        updatedAt: entry.created_at || null,
        justCompacted: !sawActivityAfterTokenStep,
        compactInFlight,
        hasPostTurnActivity: sawActivityAfterTokenStep,
      };
      if (result.model) break;
      continue;
    }

    const hasTokens =
      typeof entry?.input_tokens === 'number' || typeof entry?.cache_read_tokens === 'number';
    if ((type === 'PLANNER_RESPONSE' || hasTokens) && hasTokens) {
      const inputTokens = Math.max(0, Number(entry.input_tokens) || 0);
      const cacheReadTokens = Math.max(0, Number(entry.cache_read_tokens) || 0);
      const outputTokens = Math.max(0, Number(entry.output_tokens) || 0);
      result = {
        model: entry.model ? String(entry.model) : null,
        stepIndex: typeof entry.step_index === 'number' ? entry.step_index : null,
        inputTokens,
        cacheReadTokens,
        outputTokens,
        currentTokens: inputTokens + cacheReadTokens + outputTokens,
        updatedAt: entry.created_at || null,
        justCompacted: false,
        compactInFlight,
        hasPostTurnActivity: sawActivityAfterTokenStep,
      };
      break;
    }

    const status = String(entry?.status ?? '').toUpperCase();
    const isFailed =
      type === 'ERROR_MESSAGE' ||
      status === 'FAILED' ||
      status === 'CANCELLED' ||
      status === 'CANCELED';

    if (type === 'USER_INPUT') {
      if (isCompactUserInput(entry?.content)) {
        if (!sawTerminalSinceCompactCmd) {
          compactInFlight = true;
        }
      } else {
        sawActivityAfterTokenStep = true;
        sawTerminalSinceCompactCmd = true;
      }
    } else if (isFailed) {
      sawActivityAfterTokenStep = true;
      sawTerminalSinceCompactCmd = true;
    } else if (type === 'GENERIC') {
      sawActivityAfterTokenStep = true;
    }
  }

  if (!result) return null;
  result.maxTokens = inferModelContextLimit(result.model);
  result.compactionCount = countTranscriptCompactions(jsonlText);
  return result;
}

/**
 * Compute fill percentages, optional compaction tick position, and status level.
 */
export function measureContext(ctx, compactThresholdK = DEFAULT_COMPACT_K) {
  const currentTokens = Math.max(0, Number(ctx?.currentTokens) || 0);
  const maxTokens = Math.max(1, Number(ctx?.maxTokens) || inferModelContextLimit(ctx?.model));
  const rawCompactK = Number(compactThresholdK);
  const compactTokens =
    Number.isFinite(rawCompactK) && rawCompactK > 0 ? Math.round(rawCompactK * 1000) : 0;

  const usedPct = Math.min(100, Math.max(0, (currentTokens / maxTokens) * 100));
  const compactPct =
    compactTokens > 0 && compactTokens < maxTokens ? (compactTokens / maxTokens) * 100 : null;

  const ceiling = compactTokens > 0 ? Math.min(compactTokens, maxTokens) : maxTokens;
  const ratio = currentTokens / ceiling;
  const level = ratio >= 1 ? 'ahead' : ratio >= 0.8 ? 'close' : 'behind';

  return {
    model: ctx?.model ?? null,
    familyLabel: modelFamilyLabel(ctx?.model),
    currentTokens,
    maxTokens,
    compactTokens,
    targetTokens: ceiling,
    compactionCount: Math.max(0, Math.round(Number(ctx?.compactionCount) || 0)),
    usedPct,
    usedRounded: Math.round(usedPct),
    compactPct,
    compactRatioPct: compactTokens > 0 ? Math.round((currentTokens / compactTokens) * 100) : null,
    level,
    conversationId: ctx?.conversationId ?? null,
    justCompacted: Boolean(ctx?.justCompacted),
    compactInFlight: Boolean(ctx?.compactInFlight),
    isBusy: Boolean(ctx?.isBusy),
  };
}
