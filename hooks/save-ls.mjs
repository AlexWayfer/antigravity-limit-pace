// src/save-ls.mjs
import { spawn } from "node:child_process";
import { mkdirSync as mkdirSync2, readFileSync as readFileSync2, renameSync as renameSync2, writeFileSync as writeFileSync2 } from "node:fs";
import { dirname as dirname2, join as join2 } from "node:path";
import { fileURLToPath } from "node:url";

// src/auto-compact.mjs
import http from "node:http";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

// src/context-metrics.mjs
function inferModelContextLimit(model) {
  const id = String(model ?? "").toLowerCase();
  if (/gemini|orchestrator/.test(id)) return 1e6;
  if (/claude/.test(id)) return 2e5;
  return 2e5;
}
function isCompactUserInput(content) {
  const raw = String(content ?? "");
  const openTag = "<USER_REQUEST>";
  const closeTag = "</USER_REQUEST>";
  const openIdx = raw.lastIndexOf(openTag);
  if (openIdx >= 0) {
    const rest = raw.slice(openIdx + openTag.length);
    const closeIdx = rest.indexOf(closeTag);
    const inner = (closeIdx >= 0 ? rest.slice(0, closeIdx) : rest).trim();
    return /^\/compact(?:\s|$)/i.test(inner);
  }
  return /^\/compact(?:\s|$)/i.test(raw.trim());
}
function isCompactionCheckpoint(entry) {
  if (!entry || entry.type !== "CHECKPOINT" || typeof entry.output_tokens !== "number") {
    return false;
  }
  const status = String(entry.status ?? "").toUpperCase();
  return status !== "FAILED" && status !== "CANCELLED" && status !== "CANCELED";
}
function countTranscriptCompactions(jsonlText) {
  if (typeof jsonlText !== "string" || !jsonlText.includes("CHECKPOINT")) return 0;
  const lines = jsonlText.split(/\r?\n/);
  let count = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.includes("CHECKPOINT")) continue;
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      if (isCompactionCheckpoint(JSON.parse(trimmed))) {
        count += 1;
      }
    } catch {
    }
  }
  return count;
}
function parseTranscriptContext(jsonlText) {
  if (typeof jsonlText !== "string" || !jsonlText) return null;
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
        stepIndex: typeof entry.step_index === "number" ? entry.step_index : null,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens,
        currentTokens: outputTokens,
        updatedAt: entry.created_at || null,
        justCompacted: !sawActivityAfterTokenStep,
        compactInFlight,
        hasPostTurnActivity: sawActivityAfterTokenStep
      };
      if (result.model) break;
      continue;
    }
    const hasTokens = typeof entry?.input_tokens === "number" || typeof entry?.cache_read_tokens === "number";
    if ((type === "PLANNER_RESPONSE" || hasTokens) && hasTokens) {
      const inputTokens = Math.max(0, Number(entry.input_tokens) || 0);
      const cacheReadTokens = Math.max(0, Number(entry.cache_read_tokens) || 0);
      const outputTokens = Math.max(0, Number(entry.output_tokens) || 0);
      result = {
        model: entry.model ? String(entry.model) : null,
        stepIndex: typeof entry.step_index === "number" ? entry.step_index : null,
        inputTokens,
        cacheReadTokens,
        outputTokens,
        currentTokens: inputTokens + cacheReadTokens + outputTokens,
        updatedAt: entry.created_at || null,
        justCompacted: false,
        compactInFlight,
        hasPostTurnActivity: sawActivityAfterTokenStep
      };
      break;
    }
    const status = String(entry?.status ?? "").toUpperCase();
    const isFailed = type === "ERROR_MESSAGE" || status === "FAILED" || status === "CANCELLED" || status === "CANCELED";
    if (type === "USER_INPUT") {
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
    } else if (type === "GENERIC") {
      sawActivityAfterTokenStep = true;
    }
  }
  if (!result) return null;
  result.maxTokens = inferModelContextLimit(result.model);
  result.compactionCount = countTranscriptCompactions(jsonlText);
  return result;
}

// src/quota.mjs
var MINUTE = 60 * 1e3;
var HOUR = 60 * MINUTE;
var DAY = 24 * HOUR;
var FIVE_HOURS_MS = 5 * HOUR;
var SEVEN_DAYS_MS = 7 * DAY;
var VISIBILITIES = ["Always", "When close", "Never"];
var FIGURES_MODES = ["Used / pace", "Deviation", "Used + deviation", "Used only"];
var INDICATORS = ["Bar", "Ring", "Both", "None"];
var DEFAULT_SETTINGS = Object.freeze({
  gemini: "Always",
  claude: "Always",
  threshold: 0,
  figures: "Used / pace",
  indicator: "Bar",
  showForecast: true,
  showReset: true,
  showContext: true,
  contextCompactK: 150,
  autoCompact: true,
  showCompactionCount: true
});
function toChoice(value, allowed, fallback) {
  return typeof value === "string" && allowed.includes(value) ? value : fallback;
}
function toThreshold(value) {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : 0;
}
function toCompactK(value) {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? Math.min(1e3, Math.max(0, Math.round(n))) : DEFAULT_SETTINGS.contextCompactK;
}
function normalizeSettings(raw = {}) {
  const src = raw && typeof raw === "object" ? raw : {};
  return {
    gemini: toChoice(src.gemini, VISIBILITIES, DEFAULT_SETTINGS.gemini),
    claude: toChoice(src.claude, VISIBILITIES, DEFAULT_SETTINGS.claude),
    threshold: toThreshold(src.threshold ?? DEFAULT_SETTINGS.threshold),
    figures: toChoice(src.figures, FIGURES_MODES, DEFAULT_SETTINGS.figures),
    indicator: toChoice(src.indicator, INDICATORS, DEFAULT_SETTINGS.indicator),
    showForecast: typeof src.showForecast === "boolean" ? src.showForecast : DEFAULT_SETTINGS.showForecast,
    showReset: typeof src.showReset === "boolean" ? src.showReset : DEFAULT_SETTINGS.showReset,
    showContext: typeof src.showContext === "boolean" ? src.showContext : DEFAULT_SETTINGS.showContext,
    contextCompactK: toCompactK(src.contextCompactK ?? DEFAULT_SETTINGS.contextCompactK),
    autoCompact: typeof src.autoCompact === "boolean" ? src.autoCompact : DEFAULT_SETTINGS.autoCompact,
    showCompactionCount: typeof src.showCompactionCount === "boolean" ? src.showCompactionCount : DEFAULT_SETTINGS.showCompactionCount
  };
}

// src/auto-compact.mjs
var TAIL_BYTES = 512 * 1024;
var PENDING_TTL_MS = 6e4;
var STATE_TTL_MS = 7 * 24 * 60 * 60 * 1e3;
var PLUGIN_DIR_NAMES = ["limit-pace", "antigravity-limit-pace"];
function cleanEnvPath(val) {
  const str = String(val ?? "").trim();
  if (!str || str.startsWith("${")) return "";
  return str;
}
function resolveInstalledPluginRoot(env = process.env) {
  const fromEnv = cleanEnvPath(env.PLUGIN_ROOT) || cleanEnvPath(env.AGY_PLUGIN_ROOT);
  if (fromEnv) return fromEnv;
  const geminiHome = cleanEnvPath(env.GEMINI_HOME);
  const pluginsBase = geminiHome ? join(geminiHome, "config", "plugins") : join(homedir(), ".gemini", "config", "plugins");
  for (const dirName of PLUGIN_DIR_NAMES) {
    const candidate = join(pluginsBase, dirName);
    if (existsSync(candidate)) return candidate;
  }
  return join(pluginsBase, "limit-pace");
}
function candidatePluginDataDirs(appDir, root = "") {
  const names = new Set(PLUGIN_DIR_NAMES);
  const rootBase = root ? basename(root) : "";
  if (rootBase) names.add(rootBase);
  return [...names].map((n) => join(appDir, "plugin_data", n));
}
function resolveAutoCompactStateDir({
  stateDir = "",
  pluginData: pluginData2 = "",
  pluginRoot: pluginRoot2 = "",
  appDataDir = "",
  env = process.env
} = {}) {
  if (stateDir) return stateDir;
  const pd = cleanEnvPath(pluginData2 || env.PLUGIN_DATA);
  if (pd) return pd;
  const appDir = appDataDir || cleanEnvPath(env.ANTIGRAVITY_APP_DATA_DIR) || join(homedir(), ".gemini", "antigravity");
  const root = pluginRoot2 || resolveInstalledPluginRoot(env);
  for (const dir of candidatePluginDataDirs(appDir, root)) {
    if (existsSync(dir)) return dir;
  }
  return join(root, ".runtime");
}
function loadAutoCompactSettingsSync({
  stateDir = "",
  pluginData: pluginData2 = "",
  pluginRoot: pluginRoot2 = "",
  appDataDir = "",
  env = process.env
} = {}) {
  const pd = cleanEnvPath(pluginData2 || env.PLUGIN_DATA);
  let candidates;
  if (pd) {
    candidates = [join(pd, "settings.json")];
  } else if (stateDir) {
    candidates = [join(stateDir, "settings.json")];
  } else {
    const appDir = appDataDir || cleanEnvPath(env.ANTIGRAVITY_APP_DATA_DIR) || join(homedir(), ".gemini", "antigravity");
    const root = pluginRoot2 || resolveInstalledPluginRoot(env);
    candidates = [
      ...candidatePluginDataDirs(appDir, root).map((d) => join(d, "settings.json")),
      join(root, ".runtime", "settings.json"),
      ...PLUGIN_DIR_NAMES.map((n) => join(homedir(), ".gemini", "config", "plugins", n, ".runtime", "settings.json"))
    ];
  }
  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue;
    try {
      const raw = JSON.parse(readFileSync(filePath, "utf8"));
      return normalizeSettings(raw);
    } catch {
    }
  }
  return { ...DEFAULT_SETTINGS };
}
function shouldEnqueueStopHook(hookInput2, settings) {
  if (!hookInput2 || typeof hookInput2 !== "object") return false;
  const isStop2 = hookInput2.hookEventName === "Stop" || "terminationReason" in hookInput2 && !hookInput2.toolCall;
  if (!isStop2) return false;
  const conversationId2 = String(hookInput2.conversationId || "").trim();
  if (!conversationId2) return false;
  if (hookInput2.terminationReason !== "NO_TOOL_CALL") return false;
  if (hookInput2.fullyIdle === false) return false;
  if (!settings?.autoCompact) return false;
  if (!(Number(settings?.contextCompactK) > 0)) return false;
  return true;
}
function readJsonSyncSafe(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}
function writeJsonSyncAtomic(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}.tmp`;
  writeFileSync(tmp, JSON.stringify(data), "utf8");
  renameSync(tmp, filePath);
}
function enqueueAutoCompactSync({
  stateDir,
  conversationId: conversationId2,
  transcriptPath = "",
  now = Date.now()
}) {
  const cid = String(conversationId2 || "").trim();
  if (!stateDir || !cid) return false;
  const pendingPath = join(stateDir, "auto-compact-pending.json");
  const raw = readJsonSyncSafe(pendingPath);
  const next = {};
  if (raw && typeof raw === "object") {
    for (const [k, v] of Object.entries(raw)) {
      if (v && typeof v === "object" && now - Number(v.requestedAt || 0) <= PENDING_TTL_MS) {
        next[k] = v;
      }
    }
  }
  next[cid] = {
    conversationId: cid,
    transcriptPath: String(transcriptPath || ""),
    requestedAt: now
  };
  writeJsonSyncAtomic(pendingPath, next);
  return true;
}
async function readTranscriptTailText(filePath) {
  const info = await stat(filePath);
  if (info.size <= TAIL_BYTES) {
    return readFile(filePath, "utf8");
  }
  const fh = await open(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(TAIL_BYTES);
    const { bytesRead } = await fh.read(buf, 0, TAIL_BYTES, info.size - TAIL_BYTES);
    const chunk = buf.subarray(0, bytesRead).toString("utf8");
    const firstNewline = chunk.indexOf("\n");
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
      text = await readFile(filePath, "utf8");
      parsed = parseTranscriptContext(text);
    }
    return parsed;
  } catch {
    return null;
  }
}
function postLs({ address: address2, token: token2 }, method, payload = {}) {
  return new Promise((resolve, reject) => {
    const [rawHost, portStr] = String(address2).split(":");
    const port = Number(portStr);
    if (!rawHost || !Number.isFinite(port)) {
      reject(new Error(`Invalid LS address: ${address2}`));
      return;
    }
    const host = rawHost === "localhost" ? "127.0.0.1" : rawHost;
    const body = JSON.stringify(payload);
    const req = http.request(
      {
        hostname: host,
        port,
        path: `/exa.language_server_pb.LanguageServerService/${method}`,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-codeium-csrf-token": token2,
          "Content-Length": Buffer.byteLength(body)
        },
        timeout: 2500
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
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
      }
    );
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("LS request timed out")));
    req.end(body);
  });
}
async function resolveLsCandidates({ stateDir, pluginRoot: pluginRoot2, pluginData: pluginData2, appDataDir, env = process.env }) {
  const list = [];
  const seen = /* @__PURE__ */ new Set();
  const pushUnique = (address2, token2) => {
    if (!address2 || !token2) return;
    const sig = `${address2}|${token2}`;
    if (seen.has(sig)) return;
    seen.add(sig);
    list.push({ address: address2, token: token2 });
  };
  pushUnique(env.ANTIGRAVITY_LS_ADDRESS, env.ANTIGRAVITY_CSRF_TOKEN);
  const pd = cleanEnvPath(pluginData2 || env.PLUGIN_DATA);
  const appDir = appDataDir || cleanEnvPath(env.ANTIGRAVITY_APP_DATA_DIR) || join(homedir(), ".gemini", "antigravity");
  const root = pluginRoot2 || resolveInstalledPluginRoot(env);
  const connPaths = /* @__PURE__ */ new Set([
    join(stateDir, "ls-conn.json"),
    join(root, ".runtime", "ls-conn.json"),
    ...candidatePluginDataDirs(appDir, root).map((d) => join(d, "ls-conn.json"))
  ]);
  if (pd) connPaths.add(join(pd, "ls-conn.json"));
  const fileEntries = [];
  for (const connPath of connPaths) {
    if (!existsSync(connPath)) continue;
    try {
      const parsed = JSON.parse(await readFile(connPath, "utf8"));
      if (parsed?.address && parsed?.token) {
        fileEntries.push({
          address: parsed.address,
          token: parsed.token,
          rank: Number(parsed.connUpdatedAt ?? parsed.updatedAt ?? 0)
        });
      }
    } catch {
    }
  }
  fileEntries.sort((a, b) => b.rank - a.rank);
  for (const entry of fileEntries) {
    pushUnique(entry.address, entry.token);
  }
  return list;
}
async function acquireLock(lockPath, staleMs = 15e3) {
  await mkdir(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    try {
      const fh = await open(lockPath, "wx");
      await fh.writeFile(String(process.pid), "utf8").catch(() => {
      });
      await fh.close().catch(() => {
      });
      return async () => {
        await unlink(lockPath).catch(() => {
        });
      };
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      try {
        const st = await stat(lockPath);
        if (Date.now() - st.mtimeMs > staleMs) {
          await unlink(lockPath).catch(() => {
          });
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
  await writeFile(tmp, JSON.stringify(data), "utf8");
  await rename(tmp, filePath);
}
async function removePendingEntry(stateDir, conversationId2) {
  const lockPath = join(stateDir, "auto-compact.lock");
  const pendingPath = join(stateDir, "auto-compact-pending.json");
  const release = await acquireLock(lockPath).catch(() => null);
  try {
    const raw = readJsonSyncSafe(pendingPath);
    if (!raw || typeof raw !== "object" || !(conversationId2 in raw)) return;
    delete raw[conversationId2];
    if (Object.keys(raw).length === 0) {
      try {
        unlinkSync(pendingPath);
      } catch {
      }
    } else {
      await writeJsonAtomicAsync(pendingPath, raw);
    }
  } finally {
    if (release) await release();
  }
}
function makeTurnKey(ctx) {
  return `${ctx.stepIndex ?? ""}|${ctx.updatedAt ?? ""}|${ctx.currentTokens}`;
}
function isAlreadyTriggered(prev, ctx) {
  if (!prev || typeof prev !== "object") return false;
  if (prev.lastTurnKey && prev.lastTurnKey === makeTurnKey(ctx)) return true;
  if (ctx.stepIndex !== null && typeof prev.lastStepIndex === "number" && ctx.stepIndex <= prev.lastStepIndex) {
    return true;
  }
  return false;
}
async function fetchConversationSummary(candidates, conversationId2) {
  for (const candidate of candidates) {
    try {
      const res = await postLs(candidate, "GetAllCascadeTrajectories", {});
      const summaries = res?.trajectorySummaries;
      if (!summaries || typeof summaries !== "object") continue;
      return { ok: true, candidate, summary: summaries[conversationId2] ?? null };
    } catch {
    }
  }
  return { ok: false, candidate: null, summary: null };
}
async function sendNativeCompact(candidates, conversationId2) {
  let lastErr = null;
  for (const candidate of candidates) {
    try {
      let info = { name: "compact" };
      try {
        const slashRes = await postLs(candidate, "GetSlashCommands", { cascadeId: conversationId2 });
        const found = Array.isArray(slashRes?.commands) ? slashRes.commands.find((c) => c?.info?.name === "compact") : null;
        if (found?.info && typeof found.info === "object") {
          info = found.info;
        }
      } catch {
      }
      try {
        await postLs(candidate, "SendUserCascadeMessage", {
          cascadeId: conversationId2,
          items: [{ item: { slashCommand: { info } } }]
        });
      } catch (sendErr) {
        if (Object.keys(info).length > 1) {
          await postLs(candidate, "SendUserCascadeMessage", {
            cascadeId: conversationId2,
            items: [{ item: { slashCommand: { info: { name: "compact" } } } }]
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
  return { ok: false, error: String(lastErr?.message || lastErr || "Compact RPC failed") };
}
async function drainAutoCompactQueue({
  stateDir: explicitStateDir = "",
  brainDir: explicitBrainDir = "",
  pluginRoot: pluginRoot2 = "",
  pluginData: pluginData2 = "",
  appDataDir = "",
  env = process.env,
  initialDelayMs = 250,
  pollIntervalMs = 250,
  confirmIdleDelayMs = 200,
  maxWaitMs = 8e3
} = {}) {
  const stateDir = resolveAutoCompactStateDir({
    stateDir: explicitStateDir,
    pluginData: pluginData2,
    pluginRoot: pluginRoot2,
    appDataDir,
    env
  });
  const pendingPath = join(stateDir, "auto-compact-pending.json");
  if (!existsSync(pendingPath)) return [];
  if (initialDelayMs > 0) {
    await new Promise((r) => setTimeout(r, initialDelayMs));
  }
  const pendingRaw = readJsonSyncSafe(pendingPath);
  if (!pendingRaw || typeof pendingRaw !== "object") return [];
  const entries = Object.values(pendingRaw).filter(
    (v) => v && typeof v === "object" && v.conversationId
  );
  if (entries.length === 0) {
    await unlink(pendingPath).catch(() => {
    });
    return [];
  }
  const settings = loadAutoCompactSettingsSync({
    stateDir,
    pluginData: pluginData2,
    pluginRoot: pluginRoot2,
    appDataDir,
    env
  });
  const brainDir = explicitBrainDir || cleanEnvPath(env.ANTIGRAVITY_BRAIN_DIR) || join(homedir(), ".gemini", "antigravity", "brain");
  const statePath = join(stateDir, "auto-compact-state.json");
  const lockPath = join(stateDir, "auto-compact.lock");
  const results = [];
  for (const item of entries) {
    const conversationId2 = String(item.conversationId).trim();
    if (!settings.autoCompact || !(settings.contextCompactK > 0)) {
      await removePendingEntry(stateDir, conversationId2);
      results.push({ conversationId: conversationId2, triggered: false, reason: "disabled" });
      continue;
    }
    const transcriptFile = item.transcriptPath && existsSync(item.transcriptPath) ? item.transcriptPath : join(brainDir, conversationId2, ".system_generated", "logs", "transcript.jsonl");
    const ctx = await parseTranscriptFile(transcriptFile);
    if (!ctx) {
      if (Date.now() - Number(item.requestedAt || 0) > 3e3) {
        await removePendingEntry(stateDir, conversationId2);
      }
      results.push({ conversationId: conversationId2, triggered: false, reason: "no_context" });
      continue;
    }
    const thresholdTokens = Math.round(settings.contextCompactK * 1e3);
    if (ctx.justCompacted) {
      await removePendingEntry(stateDir, conversationId2);
      results.push({ conversationId: conversationId2, triggered: false, reason: "just_compacted" });
      continue;
    }
    if (ctx.compactInFlight) {
      await removePendingEntry(stateDir, conversationId2);
      results.push({ conversationId: conversationId2, triggered: false, reason: "in_flight" });
      continue;
    }
    if (ctx.hasPostTurnActivity) {
      await removePendingEntry(stateDir, conversationId2);
      results.push({ conversationId: conversationId2, triggered: false, reason: "post_turn_activity" });
      continue;
    }
    if (ctx.currentTokens < thresholdTokens) {
      await removePendingEntry(stateDir, conversationId2);
      results.push({
        conversationId: conversationId2,
        triggered: false,
        reason: "below_threshold",
        tokens: ctx.currentTokens,
        thresholdTokens
      });
      continue;
    }
    const stateSnapshot = readJsonSyncSafe(statePath) || {};
    if (isAlreadyTriggered(stateSnapshot[conversationId2], ctx)) {
      await removePendingEntry(stateDir, conversationId2);
      results.push({ conversationId: conversationId2, triggered: false, reason: "already_triggered" });
      continue;
    }
    const candidates = await resolveLsCandidates({
      stateDir,
      pluginRoot: pluginRoot2,
      pluginData: pluginData2,
      appDataDir,
      env
    });
    if (candidates.length === 0) {
      results.push({ conversationId: conversationId2, triggered: false, reason: "no_ls_connection" });
      continue;
    }
    const waitDeadline = Date.now() + maxWaitMs;
    let abortedReason = "";
    let reachedIdle = false;
    while (Date.now() < waitDeadline) {
      const check = await fetchConversationSummary(candidates, conversationId2);
      if (!check.ok) {
        abortedReason = "ls_unreachable";
        break;
      }
      const sum = check.summary;
      const rootId = sum?.trajectoryMetadata?.rootConversationId;
      const parentId = sum?.trajectoryMetadata?.parentConversationId;
      if (rootId && rootId !== conversationId2 || parentId) {
        abortedReason = "child_conversation";
        break;
      }
      const st = String(sum?.status ?? "");
      if (!st || st === "CASCADE_RUN_STATUS_IDLE") {
        reachedIdle = true;
        break;
      }
      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }
    if (abortedReason) {
      await removePendingEntry(stateDir, conversationId2);
      results.push({ conversationId: conversationId2, triggered: false, reason: abortedReason });
      continue;
    }
    if (!reachedIdle) {
      await removePendingEntry(stateDir, conversationId2);
      results.push({ conversationId: conversationId2, triggered: false, reason: "still_busy" });
      continue;
    }
    if (confirmIdleDelayMs > 0) {
      await new Promise((r) => setTimeout(r, confirmIdleDelayMs));
    }
    const confirmLs = await fetchConversationSummary(candidates, conversationId2);
    const confirmSt = String(confirmLs.summary?.status ?? "");
    if (!confirmLs.ok || confirmSt && confirmSt !== "CASCADE_RUN_STATUS_IDLE") {
      await removePendingEntry(stateDir, conversationId2);
      results.push({ conversationId: conversationId2, triggered: false, reason: "resumed_before_compact" });
      continue;
    }
    const freshCtx = await parseTranscriptFile(transcriptFile);
    if (!freshCtx || freshCtx.justCompacted || freshCtx.compactInFlight || freshCtx.hasPostTurnActivity || freshCtx.currentTokens < thresholdTokens) {
      await removePendingEntry(stateDir, conversationId2);
      results.push({ conversationId: conversationId2, triggered: false, reason: "state_changed" });
      continue;
    }
    const release = await acquireLock(lockPath);
    if (!release) {
      results.push({ conversationId: conversationId2, triggered: false, reason: "lock_busy" });
      continue;
    }
    let claimed = false;
    try {
      const latestState = readJsonSyncSafe(statePath) || {};
      if (!isAlreadyTriggered(latestState[conversationId2], freshCtx)) {
        const now = Date.now();
        const pruned = {};
        for (const [k, v] of Object.entries(latestState)) {
          if (v && typeof v === "object" && now - Number(v.triggeredAt || 0) <= STATE_TTL_MS) {
            pruned[k] = v;
          }
        }
        pruned[conversationId2] = {
          lastTurnKey: makeTurnKey(freshCtx),
          lastStepIndex: freshCtx.stepIndex,
          lastTokens: freshCtx.currentTokens,
          triggeredAt: now
        };
        await writeJsonAtomicAsync(statePath, pruned);
        claimed = true;
      }
      const latestPending = readJsonSyncSafe(pendingPath);
      if (latestPending && typeof latestPending === "object" && conversationId2 in latestPending) {
        delete latestPending[conversationId2];
        if (Object.keys(latestPending).length === 0) {
          await unlink(pendingPath).catch(() => {
          });
        } else {
          await writeJsonAtomicAsync(pendingPath, latestPending);
        }
      }
    } finally {
      await release();
    }
    if (!claimed) {
      results.push({ conversationId: conversationId2, triggered: false, reason: "already_claimed" });
      continue;
    }
    const sent = await sendNativeCompact(candidates, conversationId2);
    results.push({
      conversationId: conversationId2,
      triggered: sent.ok,
      reason: sent.ok ? "compacted" : sent.error || "send_failed",
      tokens: freshCtx.currentTokens,
      thresholdTokens
    });
  }
  return results;
}

// src/save-ls.mjs
var __filename = fileURLToPath(import.meta.url);
var __dirname = dirname2(__filename);
var pluginRoot = cleanEnvPath(process.env.PLUGIN_ROOT) || dirname2(__dirname);
var address = process.env.ANTIGRAVITY_LS_ADDRESS;
var token = process.env.ANTIGRAVITY_CSRF_TOKEN;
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
      }
      try {
        const text = Buffer.concat(chunks).toString("utf8").trim();
        resolve(text ? JSON.parse(text) : null);
      } catch {
        resolve(null);
      }
    };
    const timer = setTimeout(finish, timeoutMs);
    process.stdin.on("data", (c) => chunks.push(c));
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
    process.stdin.resume();
  });
}
function readJsonSafe(targetPath) {
  try {
    return JSON.parse(readFileSync2(targetPath, "utf8"));
  } catch {
    return null;
  }
}
function syncHookState(targetPaths, { conversationId: conversationId2, isOpenCall: isOpenCall2 }) {
  let bestConn = null;
  let bestMeta = null;
  for (const targetPath of targetPaths) {
    const parsed = readJsonSafe(targetPath);
    if (!parsed) continue;
    const connRank = Number(parsed.connUpdatedAt ?? parsed.updatedAt ?? 0);
    if (parsed.address && parsed.token && (!bestConn || connRank >= Number(bestConn.connUpdatedAt ?? bestConn.updatedAt ?? 0))) {
      bestConn = parsed;
    }
    if (!bestMeta || Number(parsed.updatedAt || 0) >= Number(bestMeta.updatedAt || 0)) {
      bestMeta = parsed;
    }
  }
  const now = Date.now();
  const hasEnvConn = Boolean(address && token);
  const nextAddress = hasEnvConn ? address : bestConn?.address || "";
  const nextToken = hasEnvConn ? token : bestConn?.token || "";
  const nextConnUpdatedAt = hasEnvConn ? now : bestConn ? Number(bestConn.connUpdatedAt ?? bestConn.updatedAt ?? 0) : 0;
  const nextConv = conversationId2 || bestMeta?.conversationId || "";
  if (!nextAddress && !nextConv) return;
  const nextLastOpenConv = isOpenCall2 && conversationId2 ? conversationId2 : bestMeta?.lastOpenConversationId || "";
  const nextLastOpenAt = isOpenCall2 && conversationId2 ? now : Number(bestMeta?.lastOpenAt || 0);
  const OPEN_TTL_MS = 15e3;
  const openMap = /* @__PURE__ */ new Map();
  for (const targetPath of targetPaths) {
    const parsed = readJsonSafe(targetPath);
    if (!Array.isArray(parsed?.pendingOpens)) continue;
    for (const item of parsed.pendingOpens) {
      if (item?.id && item?.conversationId && now - Number(item.at || 0) < OPEN_TTL_MS && !openMap.has(String(item.id))) {
        openMap.set(String(item.id), {
          id: String(item.id),
          conversationId: String(item.conversationId),
          at: Number(item.at)
        });
      }
    }
  }
  if (isOpenCall2 && conversationId2) {
    const openId = `${now}-${process.pid}-${Math.random().toString(36).slice(2, 7)}`;
    openMap.set(openId, { id: openId, conversationId: conversationId2, at: now });
  }
  const pendingOpens = [...openMap.values()].sort((a, b) => a.at - b.at).slice(-16);
  for (const targetPath of targetPaths) {
    try {
      const prev = readJsonSafe(targetPath);
      const unchanged = !isOpenCall2 && (prev?.address || "") === nextAddress && (prev?.token || "") === nextToken && (prev?.conversationId || "") === nextConv;
      if (unchanged) continue;
      const payload = {
        ...nextAddress && nextToken ? { address: nextAddress, token: nextToken, connUpdatedAt: nextConnUpdatedAt } : {},
        ...nextConv ? { conversationId: nextConv } : {},
        ...nextLastOpenConv ? { lastOpenConversationId: nextLastOpenConv, lastOpenAt: nextLastOpenAt } : {},
        ...pendingOpens.length > 0 ? { pendingOpens } : {},
        updatedAt: now
      };
      mkdirSync2(dirname2(targetPath), { recursive: true });
      const tmp = `${targetPath}.${process.pid}.${now}.tmp`;
      writeFileSync2(tmp, JSON.stringify(payload), "utf8");
      renameSync2(tmp, targetPath);
    } catch {
    }
  }
}
if (process.argv.includes("--auto-compact-worker")) {
  await drainAutoCompactQueue({
    pluginRoot,
    pluginData: cleanEnvPath(process.env.PLUGIN_DATA),
    env: process.env
  }).catch(() => {
  });
  process.exit(0);
}
var hookInput = await readHookStdin();
var conversationId = String(
  hookInput?.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || ""
).trim();
var rawToolName = String(
  hookInput?.toolCall?.name || hookInput?.toolCall?.args?.ToolName || hookInput?.toolName || ""
).replace(/^"|"$/g, "");
var isOpenCall = /open_limit_pace$/i.test(rawToolName);
var isPreToolUse = Boolean(hookInput?.toolCall);
var isStop = !isPreToolUse && Boolean(hookInput && (hookInput.hookEventName === "Stop" || "terminationReason" in hookInput));
var pluginData = cleanEnvPath(process.env.PLUGIN_DATA);
if (address && token || conversationId) {
  const targets = /* @__PURE__ */ new Set([join2(pluginRoot, ".runtime", "ls-conn.json")]);
  if (pluginData) {
    targets.add(join2(pluginData, "ls-conn.json"));
  }
  syncHookState([...targets], { conversationId, isOpenCall });
}
if (isStop) {
  const settings = loadAutoCompactSettingsSync({
    pluginRoot,
    pluginData,
    env: process.env
  });
  if (shouldEnqueueStopHook(hookInput, settings)) {
    const stateDir = resolveAutoCompactStateDir({
      pluginRoot,
      pluginData,
      env: process.env
    });
    enqueueAutoCompactSync({
      stateDir,
      conversationId,
      transcriptPath: hookInput?.transcriptPath || ""
    });
    try {
      const child = spawn(process.execPath, [__filename, "--auto-compact-worker"], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env: process.env
      });
      child.unref();
    } catch {
    }
  }
}
var out = isPreToolUse ? '{"decision":"allow"}\n' : isStop ? '{"decision":"stop"}\n' : "{}\n";
process.stdout.write(out, () => {
  process.exit(0);
});
