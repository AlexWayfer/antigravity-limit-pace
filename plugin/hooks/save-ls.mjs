import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pluginRoot = process.env.PLUGIN_ROOT || dirname(__dirname);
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

function writeConnState(targetPath, { conversationId, isOpenCall }) {
  try {
    let prev = null;
    try {
      prev = JSON.parse(readFileSync(targetPath, 'utf8'));
    } catch {
      // file missing or unreadable
    }
    const nextAddress = address || prev?.address || '';
    const nextToken = token || prev?.token || '';
    if (!nextAddress || !nextToken) return;

    const nextConv = conversationId || prev?.conversationId || '';
    const unchanged =
      !isOpenCall &&
      prev?.address === nextAddress &&
      prev?.token === nextToken &&
      prev?.conversationId === nextConv;
    if (unchanged) return;

    const now = Date.now();
    const payload = {
      address: nextAddress,
      token: nextToken,
      ...(nextConv ? { conversationId: nextConv } : {}),
      ...(isOpenCall && conversationId
        ? { lastOpenConversationId: conversationId, lastOpenAt: now }
        : prev?.lastOpenConversationId
          ? { lastOpenConversationId: prev.lastOpenConversationId, lastOpenAt: prev.lastOpenAt || 0 }
          : {}),
      updatedAt: now,
    };

    mkdirSync(dirname(targetPath), { recursive: true });
    const tmp = `${targetPath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(payload), 'utf8');
    renameSync(tmp, targetPath);
  } catch {
    // non-fatal
  }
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

if ((address && token) || conversationId) {
  writeConnState(join(pluginRoot, '.runtime', 'ls-conn.json'), { conversationId, isOpenCall });
  if (process.env.PLUGIN_DATA) {
    writeConnState(join(process.env.PLUGIN_DATA, 'ls-conn.json'), { conversationId, isOpenCall });
  }
}

const out = isPreToolUse ? '{"decision":"allow"}\n' : '{}\n';
process.stdout.write(out, () => {
  process.exit(0);
});
