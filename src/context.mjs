import { open, readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { countTranscriptCompactions, parseTranscriptContext } from './context-metrics.mjs';

export * from './context-metrics.mjs';

const TAIL_BYTES = 512 * 1024;
const CHUNK_BYTES = 256 * 1024;
const PREFIX_BYTES = 128;
const MAX_CACHE_ENTRIES = 64;
const CHECKPOINT_NEEDLE = Buffer.from('CHECKPOINT');

const compactionCache = new Map();

function setCompactionCache(filePath, entry) {
  if (compactionCache.has(filePath)) {
    compactionCache.delete(filePath);
  } else if (compactionCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = compactionCache.keys().next().value;
    compactionCache.delete(oldest);
  }
  compactionCache.set(filePath, entry);
}

function cacheFullBufferCount(filePath, buf, totalCount) {
  const prefix = buf.subarray(0, Math.min(PREFIX_BYTES, buf.length)).toString('latin1');
  const lastNl = buf.lastIndexOf(0x0a);
  if (lastNl >= 0) {
    const confirmedCount =
      lastNl + 1 === buf.length
        ? totalCount
        : countTranscriptCompactions(buf.subarray(0, lastNl + 1).toString('utf8'));
    setCompactionCache(filePath, {
      offset: lastNl + 1,
      count: confirmedCount,
      prefix,
    });
  }
}

async function readTranscriptAndCount(filePath) {
  const info = await stat(filePath);
  if (info.size <= TAIL_BYTES) {
    const buf = await readFile(filePath);
    const parsed = parseTranscriptContext(buf.toString('utf8'));
    if (!parsed) return null;
    cacheFullBufferCount(filePath, buf, parsed.compactionCount);
    return parsed;
  }

  const fh = await open(filePath, 'r');
  try {
    const tailBuf = Buffer.allocUnsafe(TAIL_BYTES);
    const { bytesRead: tailRead } = await fh.read(tailBuf, 0, TAIL_BYTES, info.size - TAIL_BYTES);
    const tailChunk = tailBuf.subarray(0, tailRead).toString('utf8');
    const firstNewline = tailChunk.indexOf('\n');
    const tailText = firstNewline >= 0 ? tailChunk.slice(firstNewline + 1) : tailChunk;
    let parsed = parseTranscriptContext(tailText);

    if (!parsed) {
      const fullBuf = await readFile(filePath);
      parsed = parseTranscriptContext(fullBuf.toString('utf8'));
      if (!parsed) return null;
      cacheFullBufferCount(filePath, fullBuf, parsed.compactionCount);
      return parsed;
    }

    const prefixLen = Math.min(PREFIX_BYTES, info.size);
    const prefixBuf = Buffer.allocUnsafe(prefixLen);
    const { bytesRead: prefixRead } = await fh.read(prefixBuf, 0, prefixLen, 0);
    const prefix = prefixBuf.subarray(0, prefixRead).toString('latin1');

    const cached = compactionCache.get(filePath);
    let pos = 0;
    let confirmedOffset = 0;
    let confirmedCount = 0;
    if (cached && info.size >= cached.offset && cached.prefix === prefix) {
      pos = cached.offset;
      confirmedOffset = cached.offset;
      confirmedCount = cached.count;
    }

    let carry = Buffer.alloc(0);
    if (pos < info.size) {
      const readBuf = Buffer.allocUnsafe(CHUNK_BYTES);
      while (pos < info.size) {
        const toRead = Math.min(CHUNK_BYTES, info.size - pos);
        const { bytesRead } = await fh.read(readBuf, 0, toRead, pos);
        if (bytesRead <= 0) break;
        pos += bytesRead;
        const slice = readBuf.subarray(0, bytesRead);
        const merged = carry.length > 0 ? Buffer.concat([carry, slice]) : slice;
        const lastNl = merged.lastIndexOf(0x0a);
        if (lastNl === -1) {
          carry = Buffer.from(merged);
        } else {
          const complete = merged.subarray(0, lastNl + 1);
          if (complete.includes(CHECKPOINT_NEEDLE)) {
            confirmedCount += countTranscriptCompactions(complete.toString('utf8'));
          }
          confirmedOffset += complete.length;
          carry = Buffer.from(merged.subarray(lastNl + 1));
        }
      }
    }

    const trailingCount =
      carry.length > 0 && carry.includes(CHECKPOINT_NEEDLE)
        ? countTranscriptCompactions(carry.toString('utf8'))
        : 0;

    setCompactionCache(filePath, {
      offset: confirmedOffset,
      count: confirmedCount,
      prefix,
    });

    parsed.compactionCount = confirmedCount + trailingCount;
    return parsed;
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
    const parsed = await readTranscriptAndCount(filePath);
    if (!parsed) return null;
    return { ...parsed, conversationId: targetId };
  } catch {
    return null;
  }
}
