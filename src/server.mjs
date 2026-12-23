import http from 'node:http';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  DEFAULT_SETTINGS,
  filterPools,
  formatFigures,
  measurePool,
  normalizeSettings,
  parseQuotaSummary,
  parseUserStatus,
} from './quota.mjs';
import { formatTokens, measureContext, readConversationContext } from './context.mjs';
import { cleanEnvPath, resolveAutoCompactStateDir } from './auto-compact.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = cleanEnvPath(process.env.PLUGIN_ROOT) || dirname(__dirname);
const DATA_DIR = resolveAutoCompactStateDir({
  pluginData: cleanEnvPath(process.env.PLUGIN_DATA),
  pluginRoot: PLUGIN_ROOT,
  env: process.env,
});
const RUNTIME_CONN_FILE = join(PLUGIN_ROOT, '.runtime', 'ls-conn.json');
const SETTINGS_FILE = join(DATA_DIR, 'settings.json');
const LAST_STATUS_FILE = join(DATA_DIR, 'last-status.json');
const AUTO_COMPACT_STATE_FILE = join(DATA_DIR, 'auto-compact-state.json');
const APP_HTML_FILE = join(__dirname, 'app.html');

const APP_URI = 'ui://limit-pace/app.html';
const APP_MIME = 'text/html;profile=mcp-app';
const FRESH_MS = 15_000;
const SYNTHETIC_COMPACT_WINDOW_MS = 4_000;

let cachedStatus = null;
let cachedAt = 0;
let inflightStatus = null;
let lastConsumedOpenAt = 0;
const consumedOpenIds = new Set();
const pluginCompactAtByConv = new Map();

async function writeAtomic(filePath, content) {
  await mkdir(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, content, 'utf8');
  await rename(tmp, filePath);
}

async function loadSettings() {
  try {
    const raw = JSON.parse(await readFile(SETTINGS_FILE, 'utf8'));
    return normalizeSettings(raw);
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

async function saveSettings(patch) {
  const current = await loadSettings();
  const next = normalizeSettings({ ...current, ...(patch || {}) });
  await writeAtomic(SETTINGS_FILE, JSON.stringify(next, null, 2));
  return next;
}

async function candidateConnections() {
  const list = [];
  const seen = new Set();
  const pushUnique = (source, address, token) => {
    if (!address || !token) return;
    const sig = `${address}|${token}`;
    if (seen.has(sig)) return;
    seen.add(sig);
    list.push({ source, address, token });
  };
  pushUnique('env', process.env.ANTIGRAVITY_LS_ADDRESS, process.env.ANTIGRAVITY_CSRF_TOKEN);
  const fileEntries = [];
  for (const connPath of [RUNTIME_CONN_FILE, join(DATA_DIR, 'ls-conn.json')]) {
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
      // ignore invalid file
    }
  }
  fileEntries.sort((a, b) => b.rank - a.rank);
  for (const entry of fileEntries) {
    pushUnique('file', entry.address, entry.token);
  }
  return list;
}

async function readConnMetadata() {
  let best = null;
  let sawPendingOpensField = false;
  const openMap = new Map();
  for (const connPath of [RUNTIME_CONN_FILE, join(DATA_DIR, 'ls-conn.json')]) {
    if (!existsSync(connPath)) continue;
    try {
      const parsed = JSON.parse(await readFile(connPath, 'utf8'));
      if (!best || Number(parsed?.updatedAt || 0) >= Number(best?.updatedAt || 0)) {
        best = parsed;
      }
      if (Array.isArray(parsed?.pendingOpens)) {
        sawPendingOpensField = true;
        for (const item of parsed.pendingOpens) {
          if (item?.id && item?.conversationId && !openMap.has(String(item.id))) {
            openMap.set(String(item.id), {
              id: String(item.id),
              conversationId: String(item.conversationId),
              at: Number(item.at || 0),
            });
          }
        }
      }
    } catch {
      // ignore invalid file
    }
  }
  const pendingOpens = [...openMap.values()].sort((a, b) => a.at - b.at);
  return {
    conversationId: best?.conversationId ? String(best.conversationId) : '',
    lastOpenConversationId: best?.lastOpenConversationId ? String(best.lastOpenConversationId) : '',
    lastOpenAt: Number(best?.lastOpenAt || 0),
    pendingOpens,
    sawPendingOpensField,
  };
}

function extractMetaConversationId(extra) {
  const meta = extra?._meta;
  if (!meta || typeof meta !== 'object') return '';
  const direct =
    meta.conversationId ||
    meta.cascadeId ||
    meta['com.google.antigravity/conversation']?.conversationId ||
    meta['com.google.antigravity/context']?.conversationId ||
    '';
  return direct ? String(direct).trim() : '';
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
            resolve(JSON.parse(text));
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

function isConnRefused(err) {
  if (!err) return false;
  if (err.code === 'ECONNREFUSED' || err.name === 'AggregateError') return true;
  if (Array.isArray(err.errors) && err.errors.some((e) => e?.code === 'ECONNREFUSED')) return true;
  return /ECONNREFUSED/i.test(String(err.message || ''));
}

function formatLsError(err) {
  if (isConnRefused(err)) {
    return 'Server restarted · waiting for Limit Pace Sync sidecar…';
  }
  const msg = String(err?.message || '').trim();
  return msg || String(err?.name || err || 'Failed to reach Antigravity Language Server');
}

function normalizeFallbackPools(pools, now) {
  if (!Array.isArray(pools)) return [];
  return pools.map((p) => {
    if (p?.resetTime) {
      const rst = Date.parse(p.resetTime);
      if (Number.isFinite(rst) && rst <= now) {
        return { ...p, remainingFraction: 1, resetTime: null };
      }
    }
    return p;
  });
}

async function loadPersistedStatus(now) {
  try {
    const saved = JSON.parse(await readFile(LAST_STATUS_FILE, 'utf8'));
    if (!saved || !Array.isArray(saved.pools)) return null;
    const activePools = normalizeFallbackPools(saved.pools, now);
    if (activePools.length === 0) return null;
    return { plan: saved.plan ?? null, pools: activePools, fetchedAt: saved.fetchedAt || now };
  } catch {
    return null;
  }
}

async function fetchParsedStatus(force = false) {
  if (!force && cachedStatus && Date.now() - cachedAt < FRESH_MS) {
    return cachedStatus;
  }
  if (inflightStatus) return inflightStatus;

  inflightStatus = (async () => {
    const candidates = await candidateConnections();
    if (candidates.length === 0) {
      const noConn = new Error('Waiting for Limit Pace Sync sidecar to connect to local server.');
      noConn.waitingForSync = true;
      throw noConn;
    }
    let lastErr = null;
    for (const candidate of candidates) {
      try {
        const [summaryRes, statusRes] = await Promise.allSettled([
          postLs(candidate, 'RetrieveUserQuotaSummary', force ? { forceRefresh: true } : {}),
          postLs(candidate, 'GetUserStatus', {}),
        ]);

        if (summaryRes.status === 'rejected' && statusRes.status === 'rejected') {
          lastErr = summaryRes.reason || statusRes.reason;
          continue;
        }

        const summaryRaw = summaryRes.status === 'fulfilled' ? summaryRes.value : null;
        const statusRaw = statusRes.status === 'fulfilled' ? statusRes.value : null;
        const parsed = summaryRaw
          ? parseQuotaSummary(summaryRaw, statusRaw)
          : parseUserStatus(statusRaw);

        cachedStatus = parsed;
        cachedAt = Date.now();
        await writeAtomic(
          LAST_STATUS_FILE,
          JSON.stringify({ ...parsed, fetchedAt: cachedAt }),
        ).catch(() => {});
        return parsed;
      } catch (err) {
        lastErr = err;
      }
    }
    if (isConnRefused(lastErr)) {
      const staleErr = new Error(formatLsError(lastErr));
      staleErr.waitingForSync = true;
      throw staleErr;
    }
    throw new Error(formatLsError(lastErr));
  })().finally(() => {
    inflightStatus = null;
  });

  return inflightStatus;
}

function parseIsoMs(val) {
  if (!val) return 0;
  const ms = Date.parse(String(val));
  return Number.isFinite(ms) ? ms : 0;
}

async function readAutoCompactTriggeredMap() {
  if (!existsSync(AUTO_COMPACT_STATE_FILE)) return null;
  try {
    return JSON.parse(await readFile(AUTO_COMPACT_STATE_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function latestPluginCompactMs(conversationId, autoCompactState) {
  const memAt = Number(pluginCompactAtByConv.get(conversationId) || 0);
  const diskAt = Number(autoCompactState?.[conversationId]?.triggeredAt || 0);
  return Math.max(memAt, diskAt);
}

async function fetchLiveTrajectoryInfo(candidates, { pinnedId = '', fallbackId = '' } = {}) {
  const effectivePinned = pinnedId || process.env.ANTIGRAVITY_CONVERSATION_ID || '';
  const autoCompactState = effectivePinned ? null : await readAutoCompactTriggeredMap();
  for (const candidate of candidates) {
    try {
      const res = await postLs(candidate, 'GetAllCascadeTrajectories', {});
      const summaries = res?.trajectorySummaries;
      if (!summaries || typeof summaries !== 'object') return null;

      if (effectivePinned) {
        const entry = summaries[effectivePinned];
        const st = String(entry?.status ?? '');
        return {
          conversationId: effectivePinned,
          isBusy: Boolean(st && st !== 'CASCADE_RUN_STATUS_IDLE'),
          fromLive: Boolean(entry),
          pinned: true,
        };
      }

      let bestId = '';
      let bestScore = -1;
      for (const [id, item] of Object.entries(summaries)) {
        const rootId = item?.trajectoryMetadata?.rootConversationId;
        if (rootId && rootId !== id) continue;
        const viewMs = parseIsoMs(item?.annotations?.lastUserViewTime);
        const rawInputMs = parseIsoMs(item?.lastUserInputTime);
        const modMs = parseIsoMs(item?.lastModifiedTime);
        const compactAt = latestPluginCompactMs(id, autoCompactState);
        const isSyntheticCompact =
          compactAt > 0 &&
          rawInputMs > 0 &&
          Math.abs(rawInputMs - compactAt) <= SYNTHETIC_COMPACT_WINDOW_MS;
        const inputMs = isSyntheticCompact ? 0 : rawInputMs;
        const userMs = Math.max(viewMs, inputMs);
        const score = userMs > 0 ? userMs : isSyntheticCompact ? viewMs : modMs;
        if (score > bestScore) {
          bestScore = score;
          bestId = id;
        }
      }

      const activeId = bestId || fallbackId;
      if (!activeId) return null;
      const entry = summaries[activeId];
      const st = String(entry?.status ?? '');
      return {
        conversationId: activeId,
        isBusy: Boolean(st && st !== 'CASCADE_RUN_STATUS_IDLE'),
        fromLive: Boolean(entry),
        pinned: false,
      };
    } catch {
      // endpoint unsupported or connection failed — try next or fallback
    }
  }
  return null;
}

async function resolveTargetConversation(candidates, { explicitId = '', forOpenTool = false } = {}) {
  const connMeta = await readConnMetadata();
  let pinnedId = explicitId ? String(explicitId).trim() : '';

  if (!pinnedId && process.env.ANTIGRAVITY_CONVERSATION_ID) {
    pinnedId = process.env.ANTIGRAVITY_CONVERSATION_ID;
  }

  if (!pinnedId && forOpenTool) {
    const now = Date.now();
    const nextOpen = connMeta.pendingOpens.find(
      (item) =>
        item.conversationId &&
        item.at > 0 &&
        now - item.at < 15_000 &&
        !consumedOpenIds.has(item.id),
    );
    if (nextOpen) {
      pinnedId = nextOpen.conversationId;
      consumedOpenIds.add(nextOpen.id);
      lastConsumedOpenAt = Math.max(lastConsumedOpenAt, nextOpen.at);
      if (consumedOpenIds.size > 128) {
        const oldest = consumedOpenIds.values().next().value;
        consumedOpenIds.delete(oldest);
      }
    } else if (
      !connMeta.sawPendingOpensField &&
      connMeta.lastOpenConversationId &&
      connMeta.lastOpenAt > 0 &&
      connMeta.lastOpenAt !== lastConsumedOpenAt &&
      now - connMeta.lastOpenAt < 15_000
    ) {
      pinnedId = connMeta.lastOpenConversationId;
      lastConsumedOpenAt = connMeta.lastOpenAt;
    }
  }

  const fallbackId = pinnedId || connMeta.conversationId || '';
  const live =
    candidates.length > 0
      ? await fetchLiveTrajectoryInfo(candidates, { pinnedId, fallbackId })
      : null;
  const conversationId = pinnedId || live?.conversationId || fallbackId;
  const allowFallback = !pinnedId && !live?.fromLive;

  return {
    conversationId,
    pinnedId,
    isBusy: Boolean(live?.isBusy),
    allowFallback,
  };
}

async function readActiveContext(candidates, options = {}) {
  const resolved = await resolveTargetConversation(candidates, options);
  const ctx = await readConversationContext({
    conversationId: resolved.conversationId,
    allowFallback: resolved.allowFallback,
  }).catch(() => null);
  const ownerId = resolved.pinnedId || null;
  if (!ctx) {
    return { context: null, ownerConversationId: ownerId };
  }
  return {
    context: {
      ...ctx,
      isBusy: resolved.isBusy,
    },
    ownerConversationId: ownerId,
  };
}

async function triggerContextCompaction(explicitId = '') {
  const candidates = await candidateConnections();
  if (candidates.length === 0) {
    return { ok: false, error: 'Waiting for local server connection.' };
  }
  const resolved = await resolveTargetConversation(candidates, { explicitId, forOpenTool: false });
  const conversationId = resolved.conversationId;
  if (!conversationId) {
    return { ok: false, error: 'No active conversation found.' };
  }
  if (resolved.isBusy) {
    return { ok: false, error: 'Wait for the current turn to finish.' };
  }

  const ctx = await readConversationContext({
    conversationId,
    allowFallback: resolved.allowFallback,
  }).catch(() => null);
  const targetId = ctx?.conversationId || conversationId;
  if (!ctx || ctx.currentTokens <= 0) {
    return { ok: false, error: 'Nothing to compact yet.' };
  }
  if (ctx.compactInFlight) {
    return { ok: false, error: 'Compaction is already in progress.' };
  }
  if (ctx.justCompacted) {
    return { ok: false, error: 'Already compacted · send a message first.' };
  }

  let lastErr = null;
  for (const candidate of candidates) {
    try {
      let info = { name: 'compact' };
      try {
        const slashRes = await postLs(candidate, 'GetSlashCommands', { cascadeId: targetId });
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
          cascadeId: targetId,
          items: [{ item: { slashCommand: { info } } }],
        });
      } catch (sendErr) {
        if (Object.keys(info).length > 1) {
          await postLs(candidate, 'SendUserCascadeMessage', {
            cascadeId: targetId,
            items: [{ item: { slashCommand: { info: { name: 'compact' } } } }],
          });
        } else {
          throw sendErr;
        }
      }
      pluginCompactAtByConv.set(targetId, Date.now());
      return { ok: true, conversationId: targetId };
    } catch (err) {
      lastErr = err;
    }
  }
  return { ok: false, error: formatLsError(lastErr) };
}

async function buildSnapshot({
  force = false,
  overrideSettings = null,
  conversationId = '',
  forOpenTool = false,
} = {}) {
  const settings = overrideSettings ?? (await loadSettings());
  const now = Date.now();
  const candidates = await candidateConnections();
  const contextPromise = readActiveContext(candidates, {
    explicitId: conversationId,
    forOpenTool,
  }).catch(() => ({ context: null, ownerConversationId: conversationId || null }));

  try {
    const [status, ctxInfo] = await Promise.all([fetchParsedStatus(force), contextPromise]);
    const measured = status.pools.map((p) => measurePool(p, now, settings.threshold));
    return {
      ok: true,
      waitingForSync: false,
      plan: status.plan,
      pools: status.pools,
      measured,
      context: ctxInfo.context,
      ...(forOpenTool
        ? { ownerConversationId: ctxInfo.ownerConversationId }
        : conversationId && ctxInfo.ownerConversationId
          ? { ownerConversationId: ctxInfo.ownerConversationId }
          : {}),
      settings,
      generatedAt: cachedAt || now,
      error: null,
    };
  } catch (err) {
    const ctxInfo = await contextPromise;
    const fallback =
      cachedStatus && Array.isArray(cachedStatus.pools) && cachedStatus.pools.length > 0
        ? { plan: cachedStatus.plan, pools: normalizeFallbackPools(cachedStatus.pools, now), fetchedAt: cachedAt }
        : await loadPersistedStatus(now);
    const pools = fallback?.pools ?? [];
    return {
      ok: false,
      waitingForSync: Boolean(err?.waitingForSync),
      plan: fallback?.plan ?? cachedStatus?.plan ?? null,
      pools,
      measured: pools.map((p) => measurePool(p, now, settings.threshold)),
      context: ctxInfo.context,
      ...(forOpenTool
        ? { ownerConversationId: ctxInfo.ownerConversationId }
        : conversationId && ctxInfo.ownerConversationId
          ? { ownerConversationId: ctxInfo.ownerConversationId }
          : {}),
      settings,
      generatedAt: fallback?.fetchedAt || cachedAt || now,
      error: formatLsError(err),
    };
  }
}

function summaryText(snap) {
  if (!snap.ok && snap.measured.length === 0) {
    return `Limit Pace unavailable: ${snap.error}`;
  }
  const visible = filterPools(snap.measured, snap.settings);
  const lines = [];
  if (!snap.ok && snap.error) {
    lines.push(`Status: Offline (cached) — ${snap.error}`);
  }
  if (snap.plan) lines.push(`Plan: ${snap.plan}`);
  for (const m of visible) {
    const figs = formatFigures(m, snap.settings.figures);
    const fc = snap.settings.showForecast
      ? m.forecast
        ? ` · ${m.forecast.text}`
        : m.forecastPendingText
          ? ` · ${m.forecastPendingText}`
          : ''
      : '';
    const rst = snap.settings.showReset && m.resetText ? ` (${m.resetText})` : '';
    lines.push(`${m.label} (${m.windowKind}): ${figs}${fc}${rst}`);
  }
  if (visible.length === 0) {
    lines.push('All quota pools are currently behind an even pace.');
  }
  if (snap.settings.showContext && snap.context) {
    const cm = measureContext(snap.context, snap.settings.contextCompactK);
    const compactLabel = snap.settings.autoCompact ? 'auto-compact' : 'compact';
    const compactNote =
      cm.compactTokens > 0 ? ` · ${compactLabel} ~${formatTokens(cm.compactTokens)}` : '';
    const countNote =
      snap.settings.showCompactionCount && cm.compactionCount > 0
        ? ` · compacted ${cm.compactionCount} ${cm.compactionCount === 1 ? 'time' : 'times'}`
        : '';
    lines.push(
      `Context (${cm.familyLabel}): ${formatTokens(cm.currentTokens)} / ${formatTokens(cm.maxTokens)} (${cm.usedRounded}%)${compactNote}${countNote}`,
    );
  }
  return lines.join('\n');
}

function toToolResult(snap) {
  return {
    content: [{ type: 'text', text: summaryText(snap) }],
    structuredContent: snap,
  };
}

let lastHtml = '';
async function readAppHtml() {
  try {
    lastHtml = await readFile(APP_HTML_FILE, 'utf8');
  } catch {
    // keep cached html if transient error
  }
  return lastHtml;
}

const APP_VERSION = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.0.0-dev';
const server = new McpServer({
  name: 'limit-pace',
  version: APP_VERSION,
});

server.registerResource(
  'Limit Pace UI',
  APP_URI,
  {
    mimeType: APP_MIME,
    description: 'Interactive rate-limit pace and forecast widget for Antigravity.',
    _meta: {
      ui: { prefersBorder: false },
    },
  },
  async () => ({
    contents: [
      {
        uri: APP_URI,
        mimeType: APP_MIME,
        text: await readAppHtml(),
        _meta: {
          ui: { prefersBorder: false },
        },
      },
    ],
  }),
);

server.registerTool(
  'open_limit_pace',
  {
    title: 'Limit Pace',
    description:
      'Show Antigravity model quota usage against an even pace with burn-rate forecast. Opens in the side pane or sidebar.',
    inputSchema: {},
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
        visibility: ['model', 'app'],
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Limit Pace' },
          { type: 'global', title: 'Limit Pace' },
        ],
      },
    },
  },
  async (_args, extra) => {
    const metaConvId = extractMetaConversationId(extra);
    return toToolResult(
      await buildSnapshot({ force: false, conversationId: metaConvId, forOpenTool: true }),
    );
  },
);

server.registerTool(
  'refresh_limits',
  {
    title: 'Refresh Limit Pace',
    description: 'Fetch latest quota numbers and current settings.',
    inputSchema: {
      force: z.boolean().optional(),
      conversationId: z.string().optional(),
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  async ({ force, conversationId }, extra) => {
    const cid = conversationId || extractMetaConversationId(extra);
    return toToolResult(await buildSnapshot({ force: Boolean(force), conversationId: cid }));
  },
);

server.registerTool(
  'save_settings',
  {
    title: 'Save Limit Pace Settings',
    description: 'Persist widget display preferences.',
    inputSchema: {
      gemini: z.string().optional(),
      claude: z.string().optional(),
      threshold: z.number().optional(),
      figures: z.string().optional(),
      indicator: z.string().optional(),
      showForecast: z.boolean().optional(),
      showReset: z.boolean().optional(),
      showContext: z.boolean().optional(),
      contextCompactK: z.number().optional(),
      autoCompact: z.boolean().optional(),
      showCompactionCount: z.boolean().optional(),
      conversationId: z.string().optional(),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  async (patch, extra) => {
    const { conversationId, ...settingsPatch } = patch || {};
    const cid = conversationId || extractMetaConversationId(extra);
    const saved = await saveSettings(settingsPatch);
    return toToolResult(
      await buildSnapshot({ force: false, overrideSettings: saved, conversationId: cid }),
    );
  },
);

server.registerTool(
  'compact_context',
  {
    title: 'Compact Conversation Context',
    description: 'Trigger native /compact on the active Antigravity conversation.',
    inputSchema: {
      conversationId: z.string().optional(),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  async ({ conversationId }, extra) => {
    const cid = conversationId || extractMetaConversationId(extra);
    const compactResult = await triggerContextCompaction(cid);
    const targetId = compactResult.conversationId || cid;
    const snap = await buildSnapshot({ force: false, conversationId: targetId });
    if (compactResult.ok && snap.context) {
      snap.context = { ...snap.context, compactInFlight: true };
    }
    return toToolResult({ ...snap, compactResult });
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
