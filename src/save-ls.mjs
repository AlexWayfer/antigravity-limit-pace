import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  cleanEnvPath,
  drainAutoCompactQueue,
  enqueueAutoCompactSync,
  loadAutoCompactSettingsSync,
  resolveAutoCompactStateDir,
  shouldEnqueueStopHook,
} from './auto-compact.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const pluginRoot = cleanEnvPath(process.env.PLUGIN_ROOT) || dirname(__dirname);
const address = process.env.ANTIGRAVITY_LS_ADDRESS;
const token = process.env.ANTIGRAVITY_CSRF_TOKEN;

function readHookStdin(timeoutMs = 150) {
  if (process.stdin.isTTY) return Promise.resolve(null);
  return new Promise((resolve) => {
    const chunks = [];
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        process.stdin.pause();
        process.stdin.removeAllListeners();
      } catch {
        // ignore
      }
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        resolve(text ? JSON.parse(text) : null);
      } catch {
        resolve(null);
      }
    };
    const timer = setTimeout(finish, timeoutMs);
    process.stdin.on('data', (c) => chunks.push(c));
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
    process.stdin.resume();
  });
}

function readJsonSafe(targetPath) {
  try {
    return JSON.parse(readFileSync(targetPath, 'utf8'));
  } catch {
    return null;
  }
}

function syncHookState(targetPaths, { conversationId, isOpenCall }) {
  let bestConn = null;
  let bestMeta = null;

  for (const targetPath of targetPaths) {
    const parsed = readJsonSafe(targetPath);
    if (!parsed) continue;
    const connRank = Number(parsed.connUpdatedAt ?? parsed.updatedAt ?? 0);
    if (
      parsed.address &&
      parsed.token &&
      (!bestConn || connRank >= Number(bestConn.connUpdatedAt ?? bestConn.updatedAt ?? 0))
    ) {
      bestConn = parsed;
    }
    if (!bestMeta || Number(parsed.updatedAt || 0) >= Number(bestMeta.updatedAt || 0)) {
      bestMeta = parsed;
    }
  }

  const now = Date.now();
  const hasEnvConn = Boolean(address && token);
  const nextAddress = hasEnvConn ? address : bestConn?.address || '';
  const nextToken = hasEnvConn ? token : bestConn?.token || '';
  const nextConnUpdatedAt = hasEnvConn
    ? now
    : bestConn
      ? Number(bestConn.connUpdatedAt ?? bestConn.updatedAt ?? 0)
      : 0;

  const nextConv = conversationId || bestMeta?.conversationId || '';
  if (!nextAddress && !nextConv) return;

  const nextLastOpenConv =
    isOpenCall && conversationId ? conversationId : bestMeta?.lastOpenConversationId || '';
  const nextLastOpenAt =
    isOpenCall && conversationId ? now : Number(bestMeta?.lastOpenAt || 0);

  const OPEN_TTL_MS = 15_000;
  const openMap = new Map();
  for (const targetPath of targetPaths) {
    const parsed = readJsonSafe(targetPath);
    if (!Array.isArray(parsed?.pendingOpens)) continue;
    for (const item of parsed.pendingOpens) {
      if (
        item?.id &&
        item?.conversationId &&
        now - Number(item.at || 0) < OPEN_TTL_MS &&
        !openMap.has(String(item.id))
      ) {
        openMap.set(String(item.id), {
          id: String(item.id),
          conversationId: String(item.conversationId),
          at: Number(item.at),
        });
      }
    }
  }
  if (isOpenCall && conversationId) {
    const openId = `${now}-${process.pid}-${Math.random().toString(36).slice(2, 7)}`;
    openMap.set(openId, { id: openId, conversationId, at: now });
  }
  const pendingOpens = [...openMap.values()].sort((a, b) => a.at - b.at).slice(-16);

  for (const targetPath of targetPaths) {
    try {
      const prev = readJsonSafe(targetPath);
      const unchanged =
        !isOpenCall &&
        (prev?.address || '') === nextAddress &&
        (prev?.token || '') === nextToken &&
        (prev?.conversationId || '') === nextConv;
      if (unchanged) continue;

      const payload = {
        ...(nextAddress && nextToken
          ? { address: nextAddress, token: nextToken, connUpdatedAt: nextConnUpdatedAt }
          : {}),
        ...(nextConv ? { conversationId: nextConv } : {}),
        ...(nextLastOpenConv
          ? { lastOpenConversationId: nextLastOpenConv, lastOpenAt: nextLastOpenAt }
          : {}),
        ...(pendingOpens.length > 0 ? { pendingOpens } : {}),
        updatedAt: now,
      };

      mkdirSync(dirname(targetPath), { recursive: true });
      const tmp = `${targetPath}.${process.pid}.${now}.tmp`;
      writeFileSync(tmp, JSON.stringify(payload), 'utf8');
      renameSync(tmp, targetPath);
    } catch {
      // non-fatal
    }
  }
}

if (process.argv.includes('--auto-compact-worker')) {
  await drainAutoCompactQueue({
    pluginRoot,
    pluginData: cleanEnvPath(process.env.PLUGIN_DATA),
    env: process.env,
  }).catch(() => {});
  process.exit(0);
}

const hookInput = await readHookStdin();
const conversationId = String(
  hookInput?.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '',
).trim();
const rawToolName = String(
  hookInput?.toolCall?.name ||
    hookInput?.toolCall?.args?.ToolName ||
    hookInput?.toolName ||
    '',
).replace(/^"|"$/g, '');
const isOpenCall = /open_limit_pace$/i.test(rawToolName);
const isPreToolUse = Boolean(hookInput?.toolCall);
const isStop =
  !isPreToolUse &&
  Boolean(hookInput && (hookInput.hookEventName === 'Stop' || 'terminationReason' in hookInput));

const pluginData = cleanEnvPath(process.env.PLUGIN_DATA);
if ((address && token) || conversationId) {
  const targets = new Set([join(pluginRoot, '.runtime', 'ls-conn.json')]);
  if (pluginData) {
    targets.add(join(pluginData, 'ls-conn.json'));
  }
  syncHookState([...targets], { conversationId, isOpenCall });
}

if (isStop) {
  const settings = loadAutoCompactSettingsSync({
    pluginRoot,
    pluginData,
    env: process.env,
  });
  if (shouldEnqueueStopHook(hookInput, settings)) {
    const stateDir = resolveAutoCompactStateDir({
      pluginRoot,
      pluginData,
      env: process.env,
    });
    enqueueAutoCompactSync({
      stateDir,
      conversationId,
      transcriptPath: hookInput?.transcriptPath || '',
    });
    try {
      const child = spawn(process.execPath, [__filename, '--auto-compact-worker'], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: process.env,
      });
      child.unref();
    } catch {
      // ls_sync sidecar also drains auto-compact-pending.json
    }
  }
}

const out = isPreToolUse
  ? '{"decision":"allow"}\n'
  : isStop
    ? '{"decision":"stop"}\n'
    : '{}\n';
process.stdout.write(out, () => {
  process.exit(0);
});
