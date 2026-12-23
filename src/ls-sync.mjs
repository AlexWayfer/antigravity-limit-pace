import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  candidatePluginDataDirs,
  cleanEnvPath,
  drainAutoCompactQueue,
  resolveAutoCompactStateDir,
} from './auto-compact.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pluginRoot = cleanEnvPath(process.env.PLUGIN_ROOT) || dirname(dirname(__dirname));
const address = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
const token = String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
const once = process.argv.includes('--once');

function resolveTargetPaths() {
  const paths = new Set([join(pluginRoot, '.runtime', 'ls-conn.json')]);
  const pd = cleanEnvPath(process.env.PLUGIN_DATA);
  if (pd) {
    paths.add(join(pd, 'ls-conn.json'));
  }
  const appDataDir =
    cleanEnvPath(process.env.ANTIGRAVITY_APP_DATA_DIR) || join(homedir(), '.gemini', 'antigravity');
  for (const dataDir of candidatePluginDataDirs(appDataDir, pluginRoot)) {
    if (existsSync(dataDir)) {
      paths.add(join(dataDir, 'ls-conn.json'));
    }
  }
  return [...paths];
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function syncConnFiles(bootConnUpdatedAt) {
  if (!address || !token) return false;
  const targets = resolveTargetPaths();
  let bestMeta = null;
  for (const p of targets) {
    const parsed = readJsonSafe(p);
    if (!parsed) continue;
    if (!bestMeta || Number(parsed.updatedAt || 0) >= Number(bestMeta.updatedAt || 0)) {
      bestMeta = parsed;
    }
  }

  const now = Date.now();
  let wrote = false;
  for (const targetPath of targets) {
    try {
      const prev = readJsonSafe(targetPath);
      const prevConnAt = Number(prev?.connUpdatedAt || 0);
      if (prevConnAt > bootConnUpdatedAt) {
        continue;
      }
      if (
        prev?.address === address &&
        prev?.token === token &&
        prevConnAt >= bootConnUpdatedAt
      ) {
        continue;
      }

      const convId = bestMeta?.conversationId || prev?.conversationId || '';
      const lastOpenConvId =
        bestMeta?.lastOpenConversationId || prev?.lastOpenConversationId || '';
      const lastOpenAt = Number(bestMeta?.lastOpenAt || prev?.lastOpenAt || 0);
      const rawOpens = Array.isArray(bestMeta?.pendingOpens)
        ? bestMeta.pendingOpens
        : Array.isArray(prev?.pendingOpens)
          ? prev.pendingOpens
          : [];
      const pendingOpens = rawOpens.filter(
        (item) => item?.id && item?.conversationId && now - Number(item.at || 0) < 15_000,
      );

      const payload = {
        address,
        token,
        connUpdatedAt: bootConnUpdatedAt,
        ...(convId ? { conversationId: convId } : {}),
        ...(lastOpenConvId
          ? { lastOpenConversationId: lastOpenConvId, lastOpenAt }
          : {}),
        ...(pendingOpens.length > 0 ? { pendingOpens } : {}),
        updatedAt: Math.max(now, Number(bestMeta?.updatedAt || 0)),
      };

      mkdirSync(dirname(targetPath), { recursive: true });
      const tmp = `${targetPath}.${process.pid}.${now}.tmp`;
      writeFileSync(tmp, JSON.stringify(payload), 'utf8');
      renameSync(tmp, targetPath);
      wrote = true;
    } catch {
      // non-fatal
    }
  }
  return wrote;
}

if (!address || !token) {
  console.error('[ls_sync] missing ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN');
  if (once) {
    process.exit(1);
  }
} else {
  const bootAt = Date.now();
  syncConnFiles(bootAt);
  console.log(`[ls_sync] synced Language Server connection (${address})`);
  if (once) {
    process.exit(0);
  }

  const stateDir = resolveAutoCompactStateDir({
    pluginRoot,
    pluginData: cleanEnvPath(process.env.PLUGIN_DATA),
    env: process.env,
  });
  const pendingPath = join(stateDir, 'auto-compact-pending.json');
  let draining = false;

  const syncTimer = setInterval(() => {
    syncConnFiles(bootAt);
  }, 30_000);

  const compactTimer = setInterval(() => {
    if (draining || !existsSync(pendingPath)) return;
    draining = true;
    drainAutoCompactQueue({
      stateDir,
      pluginRoot,
      pluginData: cleanEnvPath(process.env.PLUGIN_DATA),
      env: process.env,
      initialDelayMs: 50,
    })
      .catch(() => {})
      .finally(() => {
        draining = false;
      });
  }, 1_500);

  const shutdown = () => {
    clearInterval(syncTimer);
    clearInterval(compactTimer);
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
