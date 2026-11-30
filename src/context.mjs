import { open, readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseTranscriptContext } from './context-metrics.mjs';

export * from './context-metrics.mjs';

const TAIL_BYTES = 512 * 1024;

async function readTranscriptTail(filePath) {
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

async function findNewestTranscript(brainDir) {
  let entries;
  try {
    entries = await readdir(brainDir, { withFileTypes: true });
  } catch {
    return null;
  }
  let best = null;
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const candidate = join(brainDir, ent.name, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      const st = await stat(candidate);
      if (!best || st.mtimeMs > best.mtimeMs) {
        best = { conversationId: ent.name, filePath: candidate, mtimeMs: st.mtimeMs };
      }
    } catch {
      // no transcript in this folder
    }
  }
  return best;
}

/**
 * Read the active conversation's latest context token usage from Antigravity's transcript.jsonl.
 */
export async function readConversationContext({
  brainDir = process.env.ANTIGRAVITY_BRAIN_DIR || join(homedir(), '.gemini', 'antigravity', 'brain'),
  conversationId = '',
  allowFallback = true,
} = {}) {
  let targetId = conversationId ? String(conversationId).trim() : '';
  let filePath = targetId
    ? join(brainDir, targetId, '.system_generated', 'logs', 'transcript.jsonl')
    : '';

  if (filePath) {
    try {
      await stat(filePath);
    } catch {
      if (!allowFallback) return null;
      filePath = '';
      targetId = '';
    }
  }

  if (!filePath) {
    if (!allowFallback) return null;
    const newest = await findNewestTranscript(brainDir);
    if (!newest) return null;
    targetId = newest.conversationId;
    filePath = newest.filePath;
  }

  try {
    let text = await readTranscriptTail(filePath);
    let parsed = parseTranscriptContext(text);
    if (!parsed) {
      text = await readFile(filePath, 'utf8');
      parsed = parseTranscriptContext(text);
    }
    if (!parsed) return null;
    return { ...parsed, conversationId: targetId };
  } catch {
    return null;
  }
}
