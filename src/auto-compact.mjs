import http from 'node:http';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { parseTranscriptContext } from './context-metrics.mjs';
import { DEFAULT_SETTINGS, normalizeSettings } from './quota.mjs';

const TAIL_BYTES = 512 * 1024;
const PENDING_TTL_MS = 60_000;
const STATE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PLUGIN_DIR_NAMES = ['limit-pace', 'antigravity-limit-pace'];

export function cleanEnvPath(val) {
  const str = String(val ?? '').trim();
  if (!str || str.startsWith('${')) return '';
  return str;
}

export function resolveInstalledPluginRoot(env = process.env) {
  const fromEnv = cleanEnvPath(env.PLUGIN_ROOT) || cleanEnvPath(env.AGY_PLUGIN_ROOT);
  if (fromEnv) return fromEnv;
  const geminiHome = cleanEnvPath(env.GEMINI_HOME);
  const pluginsBase = geminiHome
    ? join(geminiHome, 'config', 'plugins')
    : join(homedir(), '.gemini', 'config', 'plugins');
  for (const dirName of PLUGIN_DIR_NAMES) {
    const candidate = join(pluginsBase, dirName);
    if (existsSync(candidate)) return candidate;
  }
  return join(pluginsBase, 'limit-pace');
}

export function candidatePluginDataDirs(appDir, root = '') {
  const names = new Set(PLUGIN_DIR_NAMES);
  const rootBase = root ? basename(root) : '';
  if (rootBase) names.add(rootBase);
  return [...names].map((n) => join(appDir, 'plugin_data', n));
}

export function resolveAutoCompactStateDir({
  stateDir = '',
  pluginData = '',
  pluginRoot = '',
  appDataDir = '',
  env = process.env,
} = {}) {
  if (stateDir) return stateDir;
  const pd = cleanEnvPath(pluginData || env.PLUGIN_DATA);
  if (pd) return pd;
  const appDir = appDataDir || cleanEnvPath(env.ANTIGRAVITY_APP_DATA_DIR) || join(homedir(), '.gemini', 'antigravity');
  const root = pluginRoot || resolveInstalledPluginRoot(env);
  for (const dir of candidatePluginDataDirs(appDir, root)) {
    if (existsSync(dir)) return dir;
  }
  return join(root, '.runtime');
}

export function loadAutoCompactSettingsSync({
  stateDir = '',
  pluginData = '',
  pluginRoot = '',
  appDataDir = '',
  env = process.env,
} = {}) {
  const pd = cleanEnvPath(pluginData || env.PLUGIN_DATA);
  let candidates;
  if (pd) {
    candidates = [join(pd, 'settings.json')];
  } else if (stateDir) {
    candidates = [join(stateDir, 'settings.json')];
  } else {
    const appDir = appDataDir || cleanEnvPath(env.ANTIGRAVITY_APP_DATA_DIR) || join(homedir(), '.gemini', 'antigravity');
    const root = pluginRoot || resolveInstalledPluginRoot(env);
    candidates = [
      ...candidatePluginDataDirs(appDir, root).map((d) => join(d, 'settings.json')),
      join(root, '.runtime', 'settings.json'),
      ...PLUGIN_DIR_NAMES.map((n) => join(homedir(), '.gemini', 'config', 'plugins', n, '.runtime', 'settings.json')),
    ];
  }

  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue;
    try {
      const raw = JSON.parse(readFileSync(filePath, 'utf8'));
      return normalizeSettings(raw);
    } catch {
      // try next candidate
    }
  }
  return { ...DEFAULT_SETTINGS };
}

export function shouldEnqueueStopHook(hookInput, settings) {
  if (!hookInput || typeof hookInput !== 'object') return false;
  const isStop =
    hookInput.hookEventName === 'Stop' ||
    ('terminationReason' in hookInput && !hookInput.toolCall);
  if (!isStop) return false;
  const conversationId = String(hookInput.conversationId || '').trim();
  if (!conversationId) return false;
  if (hookInput.terminationReason !== 'NO_TOOL_CALL') return false;
  if (hookInput.fullyIdle === false) return false;
  if (!settings?.autoCompact) return false;
  if (!(Number(settings?.contextCompactK) > 0)) return false;
  return true;
}

function readJsonSyncSafe(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonSyncAtomic(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}.tmp`;
  writeFileSync(tmp, JSON.stringify(data), 'utf8');
  renameSync(tmp, filePath);
}

export function enqueueAutoCompactSync({
  stateDir,
  conversationId,
  transcriptPath = '',
  now = Date.now(),
}) {
  const cid = String(conversationId || '').trim();
  if (!stateDir || !cid) return false;
  const pendingPath = join(stateDir, 'auto-compact-pending.json');
  const raw = readJsonSyncSafe(pendingPath);
  const next = {};
  if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) {
      if (v && typeof v === 'object' && now - Number(v.requestedAt || 0) <= PENDING_TTL_MS) {
        next[k] = v;
      }
    }
  }
  next[cid] = {
    conversationId: cid,
    transcriptPath: String(transcriptPath || ''),
    requestedAt: now,
  };
  writeJsonSyncAtomic(pendingPath, next);
  return true;
}

async function readTranscriptTailText(filePath) {
  const info = await stat(filePath);
  if (info.size <= TAIL_BYTES) {
    return readFile(filePath, 'utf8');
  }
  const fh = await open(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(TAIL_BYTES);
    const { bytesRead } = await fh.read(buf, 0, TAIL_BYTES, info.size - TAIL_BYTES);
    const chunk = buf.subarray(0, bytesRead).toString('utf8');
    const firstNewline = chunk.indexOf('\n');
    return firstNewline >= 0 ? chunk.slice(firstNewline + 1) : chunk;
  } finally {
    await fh.close();
  }
}

async function parseTranscriptFile(filePath) {
  try {
    let text = await readTranscriptTailText(filePath);
    let parsed = parseTranscriptContext(text);
    if (!parsed) {
      text = await readFile(filePath, 'utf8');
      parsed = parseTranscriptContext(text);
    }
    return parsed;
  } catch {
    return null;
  }
}

function postLs({ address, token }, method, payload = {}) {
  return new Promise((resolve, reject) => {
    const [rawHost, portStr] = String(address).split(':');
    const port = Number(portStr);
    if (!rawHost || !Number.isFinite(port)) {
      reject(new Error(`Invalid LS address: ${address}`));
      return;
    }
    const host = rawHost === 'localhost' ? '127.0.0.1' : rawHost;
    const body = JSON.stringify(payload);
    const req = http.request(
      {
        hostname: host,
        port,
        path: `/exa.language_server_pb.LanguageServerService/${method}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-codeium-csrf-token': token,
          'Content-Length': Buffer.byteLength(body),
        },
        timeout: 2500,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode < 200 || res.statusCode >= 300) {
            reject(new Error(`HTTP ${res.statusCode}`));
            return;
          }
          try {
            resolve(text ? JSON.parse(text) : {});
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('LS request timed out')));
    req.end(body);
  });
}

async function resolveLsCandidates({ stateDir, pluginRoot, pluginData, appDataDir, env = process.env }) {
  const list = [];
  const seen = new Set();
  const pushUnique = (address, token) => {
    if (!address || !token) return;
    const sig = `${address}|${token}`;
    if (seen.has(sig)) return;
    seen.add(sig);
    list.push({ address, token });
  };

  pushUnique(env.ANTIGRAVITY_LS_ADDRESS, env.ANTIGRAVITY_CSRF_TOKEN);

  const pd = cleanEnvPath(pluginData || env.PLUGIN_DATA);
  const appDir = appDataDir || cleanEnvPath(env.ANTIGRAVITY_APP_DATA_DIR) || join(homedir(), '.gemini', 'antigravity');
  const root = pluginRoot || resolveInstalledPluginRoot(env);

  const connPaths = new Set([
    join(stateDir, 'ls-conn.json'),
    join(root, '.runtime', 'ls-conn.json'),
    ...candidatePluginDataDirs(appDir, root).map((d) => join(d, 'ls-conn.json')),
  ]);
  if (pd) connPaths.add(join(pd, 'ls-conn.json'));

  const fileEntries = [];
  for (const connPath of connPaths) {
    if (!existsSync(connPath)) continue;
    try {
      const parsed = JSON.parse(await readFile(connPath, 'utf8'));
      if (parsed?.address && parsed?.token) {
        fileEntries.push({
          address: parsed.address,
          token: parsed.token,
          rank: Number(parsed.connUpdatedAt ?? parsed.updatedAt ?? 0),
        });
      }
    } catch {
      // ignore invalid conn file
    }
  }
  fileEntries.sort((a, b) => b.rank - a.rank);
  for (const entry of fileEntries) {
    pushUnique(entry.address, entry.token);
  }
  return list;
}

async function acquireLock(lockPath, staleMs = 15_000) {
  await mkdir(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + 2_500;
  while (Date.now() < deadline) {
    try {
      const fh = await open(lockPath, 'wx');
      await fh.writeFile(String(process.pid), 'utf8').catch(() => {});
      await fh.close().catch(() => {});
      return async () => {
        await unlink(lockPath).catch(() => {});
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const st = await stat(lockPath);
        if (Date.now() - st.mtimeMs > staleMs) {
          await unlink(lockPath).catch(() => {});
          continue;
        }
      } catch {
        continue;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  return null;
}

async function writeJsonAtomicAsync(filePath, data) {
  await mkdir(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}.tmp`;
  await writeFile(tmp, JSON.stringify(data), 'utf8');
  await rename(tmp, filePath);
}

async function removePendingEntry(stateDir, conversationId) {
  const lockPath = join(stateDir, 'auto-compact.lock');
  const pendingPath = join(stateDir, 'auto-compact-pending.json');
  const release = await acquireLock(lockPath).catch(() => null);
  try {
    const raw = readJsonSyncSafe(pendingPath);
    if (!raw || typeof raw !== 'object' || !(conversationId in raw)) return;
    delete raw[conversationId];
    if (Object.keys(raw).length === 0) {
      try {
        unlinkSync(pendingPath);
      } catch {
        // already removed
      }
    } else {
      await writeJsonAtomicAsync(pendingPath, raw);
    }
  } finally {
    if (release) await release();
  }
}

function makeTurnKey(ctx) {
  return `${ctx.stepIndex ?? ''}|${ctx.updatedAt ?? ''}|${ctx.currentTokens}`;
}

function isAlreadyTriggered(prev, ctx) {
  if (!prev || typeof prev !== 'object') return false;
  if (prev.lastTurnKey && prev.lastTurnKey === makeTurnKey(ctx)) return true;
  if (
    ctx.stepIndex !== null &&
    typeof prev.lastStepIndex === 'number' &&
    ctx.stepIndex <= prev.lastStepIndex
  ) {
    return true;
  }
  return false;
}

async function fetchConversationSummary(candidates, conversationId) {
  for (const candidate of candidates) {
    try {
      const res = await postLs(candidate, 'GetAllCascadeTrajectories', {});
      const summaries = res?.trajectorySummaries;
      if (!summaries || typeof summaries !== 'object') continue;
      return { ok: true, candidate, summary: summaries[conversationId] ?? null };
    } catch {
      // try next candidate
    }
  }
  return { ok: false, candidate: null, summary: null };
}

async function sendNativeCompact(candidates, conversationId) {
  let lastErr = null;
  for (const candidate of candidates) {
    try {
      let info = { name: 'compact' };
      try {
        const slashRes = await postLs(candidate, 'GetSlashCommands', { cascadeId: conversationId });
        const found = Array.isArray(slashRes?.commands)
          ? slashRes.commands.find((c) => c?.info?.name === 'compact')
          : null;
        if (found?.info && typeof found.info === 'object') {
          info = found.info;
        }
      } catch {
        // fallback to minimal info
      }

      try {
        await postLs(candidate, 'SendUserCascadeMessage', {
          cascadeId: conversationId,
          items: [{ item: { slashCommand: { info } } }],
        });
      } catch (sendErr) {
        if (Object.keys(info).length > 1) {
          await postLs(candidate, 'SendUserCascadeMessage', {
            cascadeId: conversationId,
            items: [{ item: { slashCommand: { info: { name: 'compact' } } } }],
          });
        } else {
          throw sendErr;
        }
      }
      return { ok: true };
    } catch (err) {
      lastErr = err;
    }
  }
  return { ok: false, error: String(lastErr?.message || lastErr || 'Compact RPC failed') };
}

export async function drainAutoCompactQueue({
  stateDir: explicitStateDir = '',
  brainDir: explicitBrainDir = '',
  pluginRoot = '',
  pluginData = '',
  appDataDir = '',
  env = process.env,
  initialDelayMs = 250,
  pollIntervalMs = 250,
  confirmIdleDelayMs = 200,
  maxWaitMs = 8_000,
} = {}) {
  const stateDir = resolveAutoCompactStateDir({
    stateDir: explicitStateDir,
    pluginData,
    pluginRoot,
    appDataDir,
    env,
  });
  const pendingPath = join(stateDir, 'auto-compact-pending.json');
  if (!existsSync(pendingPath)) return [];

  if (initialDelayMs > 0) {
    await new Promise((r) => setTimeout(r, initialDelayMs));
  }

  const pendingRaw = readJsonSyncSafe(pendingPath);
  if (!pendingRaw || typeof pendingRaw !== 'object') return [];
  const entries = Object.values(pendingRaw).filter(
    (v) => v && typeof v === 'object' && v.conversationId,
  );
  if (entries.length === 0) {
    await unlink(pendingPath).catch(() => {});
    return [];
  }

  const settings = loadAutoCompactSettingsSync({
    stateDir,
    pluginData,
    pluginRoot,
    appDataDir,
    env,
  });
  const brainDir =
    explicitBrainDir ||
    cleanEnvPath(env.ANTIGRAVITY_BRAIN_DIR) ||
    join(homedir(), '.gemini', 'antigravity', 'brain');
  const statePath = join(stateDir, 'auto-compact-state.json');
  const lockPath = join(stateDir, 'auto-compact.lock');
  const results = [];

  for (const item of entries) {
    const conversationId = String(item.conversationId).trim();
    if (!settings.autoCompact || !(settings.contextCompactK > 0)) {
      await removePendingEntry(stateDir, conversationId);
      results.push({ conversationId, triggered: false, reason: 'disabled' });
      continue;
    }

    const transcriptFile =
      item.transcriptPath && existsSync(item.transcriptPath)
        ? item.transcriptPath
        : join(brainDir, conversationId, '.system_generated', 'logs', 'transcript.jsonl');

    const ctx = await parseTranscriptFile(transcriptFile);
    if (!ctx) {
      if (Date.now() - Number(item.requestedAt || 0) > 3_000) {
        await removePendingEntry(stateDir, conversationId);
      }
      results.push({ conversationId, triggered: false, reason: 'no_context' });
      continue;
    }

    const thresholdTokens = Math.round(settings.contextCompactK * 1000);
    if (ctx.justCompacted) {
      await removePendingEntry(stateDir, conversationId);
      results.push({ conversationId, triggered: false, reason: 'just_compacted' });
      continue;
    }
    if (ctx.compactInFlight) {
      await removePendingEntry(stateDir, conversationId);
      results.push({ conversationId, triggered: false, reason: 'in_flight' });
      continue;
    }
    if (ctx.hasPostTurnActivity) {
      await removePendingEntry(stateDir, conversationId);
      results.push({ conversationId, triggered: false, reason: 'post_turn_activity' });
      continue;
    }
    if (ctx.currentTokens < thresholdTokens) {
      await removePendingEntry(stateDir, conversationId);
      results.push({
        conversationId,
        triggered: false,
        reason: 'below_threshold',
        tokens: ctx.currentTokens,
        thresholdTokens,
      });
      continue;
    }

    const stateSnapshot = readJsonSyncSafe(statePath) || {};
    if (isAlreadyTriggered(stateSnapshot[conversationId], ctx)) {
      await removePendingEntry(stateDir, conversationId);
      results.push({ conversationId, triggered: false, reason: 'already_triggered' });
      continue;
    }

    const candidates = await resolveLsCandidates({
      stateDir,
      pluginRoot,
      pluginData,
      appDataDir,
      env,
    });
    if (candidates.length === 0) {
      results.push({ conversationId, triggered: false, reason: 'no_ls_connection' });
      continue;
    }

    // Poll until conversation transitions from RUNNING -> IDLE after Stop hook exits
    const waitDeadline = Date.now() + maxWaitMs;
    let abortedReason = '';
    let reachedIdle = false;

    while (Date.now() < waitDeadline) {
      const check = await fetchConversationSummary(candidates, conversationId);
      if (!check.ok) {
        abortedReason = 'ls_unreachable';
        break;
      }
      const sum = check.summary;
      const rootId = sum?.trajectoryMetadata?.rootConversationId;
      const parentId = sum?.trajectoryMetadata?.parentConversationId;
      if ((rootId && rootId !== conversationId) || parentId) {
        abortedReason = 'child_conversation';
        break;
      }
      const st = String(sum?.status ?? '');
      if (!st || st === 'CASCADE_RUN_STATUS_IDLE') {
        reachedIdle = true;
        break;
      }
      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }

    if (abortedReason) {
      await removePendingEntry(stateDir, conversationId);
      results.push({ conversationId, triggered: false, reason: abortedReason });
      continue;
    }
    if (!reachedIdle) {
      await removePendingEntry(stateDir, conversationId);
      results.push({ conversationId, triggered: false, reason: 'still_busy' });
      continue;
    }

    if (confirmIdleDelayMs > 0) {
      await new Promise((r) => setTimeout(r, confirmIdleDelayMs));
    }

    // Confirm still IDLE and no new user message arrived in the meantime
    const confirmLs = await fetchConversationSummary(candidates, conversationId);
    const confirmSt = String(confirmLs.summary?.status ?? '');
    if (!confirmLs.ok || (confirmSt && confirmSt !== 'CASCADE_RUN_STATUS_IDLE')) {
      await removePendingEntry(stateDir, conversationId);
      results.push({ conversationId, triggered: false, reason: 'resumed_before_compact' });
      continue;
    }

    const freshCtx = await parseTranscriptFile(transcriptFile);
    if (
      !freshCtx ||
      freshCtx.justCompacted ||
      freshCtx.compactInFlight ||
      freshCtx.hasPostTurnActivity ||
      freshCtx.currentTokens < thresholdTokens
    ) {
      await removePendingEntry(stateDir, conversationId);
      results.push({ conversationId, triggered: false, reason: 'state_changed' });
      continue;
    }

    // Claim under atomic file lock so concurrent hook worker + ls_sync never double-send /compact
    const release = await acquireLock(lockPath);
    if (!release) {
      results.push({ conversationId, triggered: false, reason: 'lock_busy' });
      continue;
    }

    let claimed = false;
    try {
      const latestState = readJsonSyncSafe(statePath) || {};
      if (!isAlreadyTriggered(latestState[conversationId], freshCtx)) {
        const now = Date.now();
        const pruned = {};
        for (const [k, v] of Object.entries(latestState)) {
          if (v && typeof v === 'object' && now - Number(v.triggeredAt || 0) <= STATE_TTL_MS) {
            pruned[k] = v;
          }
        }
        pruned[conversationId] = {
          lastTurnKey: makeTurnKey(freshCtx),
          lastStepIndex: freshCtx.stepIndex,
          lastTokens: freshCtx.currentTokens,
          triggeredAt: now,
        };
        await writeJsonAtomicAsync(statePath, pruned);
        claimed = true;
      }

      const latestPending = readJsonSyncSafe(pendingPath);
      if (latestPending && typeof latestPending === 'object' && conversationId in latestPending) {
        delete latestPending[conversationId];
        if (Object.keys(latestPending).length === 0) {
          await unlink(pendingPath).catch(() => {});
        } else {
          await writeJsonAtomicAsync(pendingPath, latestPending);
        }
      }
    } finally {
      await release();
    }

    if (!claimed) {
      results.push({ conversationId, triggered: false, reason: 'already_claimed' });
      continue;
    }

    const sent = await sendNativeCompact(candidates, conversationId);
    results.push({
      conversationId,
      triggered: sent.ok,
      reason: sent.ok ? 'compacted' : sent.error || 'send_failed',
      tokens: freshCtx.currentTokens,
      thresholdTokens,
    });
  }

  return results;
}
