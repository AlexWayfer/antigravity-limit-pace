import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(__dirname);
const REAL_FIXTURE = join(__dirname, 'fixtures', 'user-status.json');
const SUMMARY_FIXTURE = join(__dirname, 'fixtures', 'quota-summary.json');

async function createClientHarness({ hostCapabilities = { serverTools: {} }, toolHandler } = {}) {
  const mockExtAppsPlugin = {
    name: 'mock-ext-apps',
    setup(build) {
      build.onResolve({ filter: /^@modelcontextprotocol\/ext-apps$/ }, () => ({
        path: 'mock-ext-apps',
        namespace: 'mock',
      }));
      build.onLoad({ filter: /.*/, namespace: 'mock' }, () => ({
        contents: `
          export class App {
            constructor() {
              globalThis.__lastApp = this;
            }
            async connect() {}
            getHostCapabilities() { return globalThis.__hostCaps; }
            getHostContext() { return { theme: 'dark' }; }
            async callServerTool(req) { return globalThis.__callServerTool(req); }
          }
          export function applyDocumentTheme() {}
          export function applyHostFonts() {}
          export function applyHostStyleVariables() {}
        `,
        loader: 'js',
      }));
    },
  };

  const bundled = await esbuild.build({
    entryPoints: [join(ROOT, 'src', 'app-client.mjs')],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: ['es2022'],
    plugins: [mockExtAppsPlugin],
  });

  const slots = {
    'header-slot': { innerHTML: '', addEventListener() {} },
    'settings-slot': { innerHTML: '', addEventListener() {} },
    'metrics-slot': { innerHTML: '', addEventListener() {} },
  };
  const docListeners = new Map();
  const intervals = [];
  const calls = [];

  const context = vm.createContext({
    console,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    Promise,
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: (fn, ms) => {
      const item = { fn, ms, active: true };
      intervals.push(item);
      return item;
    },
    clearInterval: (item) => {
      if (item) item.active = false;
    },
    __hostCaps: hostCapabilities,
    __callServerTool: async (req) => {
      calls.push(req);
      return toolHandler ? await toolHandler(req) : { structuredContent: null };
    },
    document: {
      visibilityState: 'visible',
      getElementById: (id) => slots[id] || null,
      addEventListener: (type, fn) => {
        docListeners.set(type, fn);
      },
    },
  });

  vm.runInContext(bundled.outputFiles[0].text, context);
  // Flush app.connect().then(...) microtask
  await Promise.resolve();
  await Promise.resolve();

  return {
    app: context.__lastApp,
    slots,
    calls,
    intervals,
    async clickAction(action) {
      const onClick = docListeners.get('click');
      const html = slots['metrics-slot'].innerHTML + slots['header-slot'].innerHTML;
      const btnRe = new RegExp(`<button[^>]*data-action="${action}"[^>]*>`, 'i');
      const match = html.match(btnRe);
      assert.ok(match, `Expected button [data-action="${action}"] in rendered HTML`);
      const ariaDisabled = /aria-disabled="true"/i.test(match[0]) ? 'true' : 'false';
      onClick({
        preventDefault() {},
        target: {
          closest(sel) {
            if (sel === '[data-action]') {
              return {
                dataset: { action },
                getAttribute: (attr) => (attr === 'aria-disabled' ? ariaDisabled : null),
              };
            }
            return null;
          },
        },
      });
      await new Promise((r) => setImmediate(r));
    },
    async clickSeg(field, value) {
      const onClick = docListeners.get('click');
      onClick({
        preventDefault() {},
        target: {
          closest(sel) {
            if (sel === '[data-setting]') {
              return { dataset: { setting: field, value } };
            }
            return null;
          },
        },
      });
      await new Promise((r) => setImmediate(r));
    },
    async runWatchTick() {
      const watch = intervals.find((it) => it.active && it.ms === 2_500);
      if (watch) {
        await watch.fn();
      }
    },
  };
}

test('app-client keeps ownerConversationId pinned on aux_pane even when hostCapabilities.message is absent', async () => {
  let latestSnap = {
    ok: true,
    plan: 'Google AI Ultra',
    pools: [],
    measured: [],
    ownerConversationId: 'conv-pane-a',
    context: {
      conversationId: 'conv-pane-a',
      model: 'gemini-4-carbon-medium',
      currentTokens: 328_000,
      maxTokens: 1_000_000,
      justCompacted: false,
      compactInFlight: false,
      isBusy: false,
    },
    settings: { showContext: true, contextCompactK: 200 },
    generatedAt: Date.now(),
  };

  const harness = await createClientHarness({
    hostCapabilities: { serverTools: {} }, // no `message` capability advertised on aux_pane
    toolHandler: async (req) => {
      if (req.name === 'compact_context') {
        return {
          structuredContent: {
            ...latestSnap,
            context: { ...latestSnap.context, compactInFlight: true },
            compactResult: { ok: true, conversationId: req.arguments?.conversationId || 'wrong' },
          },
        };
      }
      return { structuredContent: latestSnap };
    },
  });

  harness.app.ontoolresult({ structuredContent: latestSnap });

  // 1. Trigger refresh: must pass conversationId = 'conv-pane-a'
  await harness.clickAction('refresh');
  const refreshCall = harness.calls.find((c) => c.name === 'refresh_limits');
  assert.equal(refreshCall?.arguments?.conversationId, 'conv-pane-a');

  // 2. Save a setting: must pass conversationId = 'conv-pane-a'
  await harness.clickSeg('indicator', 'Ring');
  const saveCall = harness.calls.find((c) => c.name === 'save_settings');
  assert.equal(saveCall?.arguments?.conversationId, 'conv-pane-a');

  // 3. Even if unpinned server snapshot would have drifted to conv-pane-b, clicking compact stays on conv-pane-a
  await harness.clickAction('compact-context');
  const compactCall = harness.calls.find((c) => c.name === 'compact_context');
  assert.equal(compactCall?.arguments?.conversationId, 'conv-pane-a');
});

test('app-client scopes compact watch spinner strictly to the conversation being compacted on unpinned views', async () => {
  let currentContext = {
    conversationId: 'conv-a',
    model: 'gemini-4-carbon-medium',
    currentTokens: 328_000,
    maxTokens: 1_000_000,
    justCompacted: false,
    compactInFlight: false,
    isBusy: false,
  };

  const makeSnap = () => ({
    ok: true,
    plan: 'Google AI Ultra',
    pools: [],
    measured: [],
    context: currentContext,
    settings: { showContext: true, contextCompactK: 200 },
    generatedAt: Date.now(),
  });

  const harness = await createClientHarness({
    hostCapabilities: {},
    toolHandler: async (req) => {
      if (req.name === 'compact_context') {
        currentContext = { ...currentContext, compactInFlight: true };
        return {
          structuredContent: {
            ...makeSnap(),
            compactResult: { ok: true, conversationId: 'conv-a' },
          },
        };
      }
      return { structuredContent: makeSnap() };
    },
  });

  harness.app.ontoolresult({ structuredContent: makeSnap() });
  await harness.clickAction('compact-context');
  assert.match(harness.slots['metrics-slot'].innerHTML, /Compacting context/);

  // User switches unpinned view to conv-b (340K tokens, NOT compacting):
  // conv-b must NOT display conv-a's compacting spinner, and conv-b's lower tokens must not cancel conv-a's watch prematurely
  currentContext = {
    conversationId: 'conv-b',
    model: 'gemini-4-carbon-medium',
    currentTokens: 246_000,
    maxTokens: 1_000_000,
    justCompacted: false,
    compactInFlight: false,
    isBusy: false,
  };
  await harness.runWatchTick();
  assert.doesNotMatch(
    harness.slots['metrics-slot'].innerHTML,
    /Compacting context/,
    'Neighbor session conv-b must not show conv-a loading spinner',
  );

  // Switching back to conv-a while still within watch window keeps watching conv-a
  currentContext = {
    conversationId: 'conv-a',
    model: 'gemini-4-carbon-medium',
    currentTokens: 328_000,
    maxTokens: 1_000_000,
    justCompacted: false,
    compactInFlight: false,
    isBusy: false,
  };
  await harness.runWatchTick();
  assert.match(
    harness.slots['metrics-slot'].innerHTML,
    /Compacting context/,
    'Original session conv-a should still show spinner until its tokens drop or justCompacted=true',
  );
});

test('server leaves entrypoint open_limit_pace unpinned, queues parallel PreToolUse opens FIFO, and ignores plugin /compact timestamp spike on unpinned refresh', async () => {
  const fixtureJson = await readFile(REAL_FIXTURE, 'utf8');
  const summaryJson = await readFile(SUMMARY_FIXTURE, 'utf8');
  const tmpRoot = await mkdtemp(join(tmpdir(), 'limit-pace-binding-'));
  const tmpData = join(tmpRoot, 'data');
  const tmpBrain = join(tmpRoot, 'brain');
  const convA = 'conv-session-a';
  const convB = 'conv-session-b';

  await mkdir(join(tmpBrain, convA, '.system_generated', 'logs'), { recursive: true });
  await mkdir(join(tmpBrain, convB, '.system_generated', 'logs'), { recursive: true });
  await mkdir(tmpData, { recursive: true });

  const writeTranscript = async (cid, lines) => {
    await writeFile(
      join(tmpBrain, cid, '.system_generated', 'logs', 'transcript.jsonl'),
      lines.map((l) => JSON.stringify(l)).join('\n') + '\n',
      'utf8',
    );
  };

  await writeTranscript(convA, [
    {
      step_index: 10,
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-carbon-medium',
      input_tokens: 8_000,
      cache_read_tokens: 319_000,
      output_tokens: 1_000,
    },
  ]);
  await writeTranscript(convB, [
    {
      step_index: 5,
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-carbon-medium',
      input_tokens: 6_000,
      cache_read_tokens: 239_000,
      output_tokens: 1_000,
    },
  ]);

  let trajectories = {
    [convA]: {
      status: 'CASCADE_RUN_STATUS_IDLE',
      annotations: { lastUserViewTime: '2026-12-05T08:36:05Z' },
      lastUserInputTime: '2026-12-05T08:11:22Z',
      lastModifiedTime: '2026-12-05T08:36:03Z',
    },
    [convB]: {
      status: 'CASCADE_RUN_STATUS_IDLE',
      annotations: { lastUserViewTime: '2026-12-05T08:36:30Z' },
      lastUserInputTime: '2026-12-05T08:11:35Z',
      lastModifiedTime: '2026-12-05T08:30:28Z',
    },
  };

  const mockLs = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      if (req.method === 'POST' && req.headers['x-codeium-csrf-token'] === 'bind-csrf') {
        if (req.url === '/exa.language_server_pb.LanguageServerService/GetUserStatus') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(fixtureJson);
          return;
        }
        if (req.url === '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(summaryJson);
          return;
        }
        if (req.url === '/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ trajectorySummaries: trajectories }));
          return;
        }
        if (req.url === '/exa.language_server_pb.LanguageServerService/GetSlashCommands') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ commands: [{ info: { name: 'compact' } }] }));
          return;
        }
        if (req.url === '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage') {
          const body = JSON.parse(rawBody);
          // Simulate Language Server bumping lastUserInputTime when SendUserCascadeMessage('/compact') arrives!
          if (trajectories[body.cascadeId]) {
            trajectories[body.cascadeId].lastUserInputTime = new Date().toISOString();
            trajectories[body.cascadeId].lastModifiedTime = new Date().toISOString();
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{}');
          return;
        }
      }
      res.writeHead(403);
      res.end('forbidden');
    });
  });

  await new Promise((resolve) => mockLs.listen(0, '127.0.0.1', resolve));
  const { port } = mockLs.address();

  const runPreToolOpenHook = (cid) =>
    new Promise((resolve, reject) => {
      const envCopy = { ...process.env };
      delete envCopy.ANTIGRAVITY_CONVERSATION_ID;
      const child = spawn(process.execPath, [join(ROOT, 'plugin', 'hooks', 'save-ls.mjs')], {
        env: {
          ...envCopy,
          PLUGIN_ROOT: tmpRoot,
          PLUGIN_DATA: tmpData,
          ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`,
          ANTIGRAVITY_CSRF_TOKEN: 'bind-csrf',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      child.on('error', reject);
      child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`hook exit ${code}`))));
      child.stdin.end(
        JSON.stringify({
          conversationId: cid,
          toolCall: { id: `call-${cid}`, name: 'mcp_limit-pace_limit-pace_open_limit_pace', args: {} },
        }),
      );
    });

  const serverEnv = { ...process.env };
  delete serverEnv.ANTIGRAVITY_CONVERSATION_ID;

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(ROOT, 'src', 'server.mjs')],
    env: {
      ...serverEnv,
      ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`,
      ANTIGRAVITY_CSRF_TOKEN: 'bind-csrf',
      ANTIGRAVITY_BRAIN_DIR: tmpBrain,
      PLUGIN_ROOT: tmpRoot,
      PLUGIN_DATA: tmpData,
    },
  });

  const client = new Client({ name: 'test-binding', version: '1.0.0' });
  try {
    await client.connect(transport);

    // 1. Entrypoint launch (no PreToolUse hook) must NOT stamp ownerConversationId
    const unpinnedOpen = await client.callTool({ name: 'open_limit_pace', arguments: {} });
    assert.equal(
      unpinnedOpen.structuredContent?.ownerConversationId ?? null,
      null,
      'Entrypoint open_limit_pace without PreToolUse must not lock ownerConversationId to heuristic fallback',
    );
    assert.equal(unpinnedOpen.structuredContent?.context?.conversationId, convB);

    // 2. Two parallel sessions fire PreToolUse before open_limit_pace executes -> FIFO binding
    await runPreToolOpenHook(convA);
    await runPreToolOpenHook(convB);

    const open1 = await client.callTool({ name: 'open_limit_pace', arguments: {} });
    const open2 = await client.callTool({ name: 'open_limit_pace', arguments: {} });
    assert.equal(open1.structuredContent?.ownerConversationId, convA);
    assert.equal(open2.structuredContent?.ownerConversationId, convB);

    // 3. Compacting convA bumps convA.lastUserInputTime via SendUserCascadeMessage,
    //    while user is viewing convB: unpinned refresh must NOT hijack onto convA's spinner/compacted state!
    const compactRes = await client.callTool({
      name: 'compact_context',
      arguments: { conversationId: convA },
    });
    assert.equal(compactRes.structuredContent?.compactResult?.ok, true);

    await writeTranscript(convA, [
      {
        step_index: 10,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-carbon-medium',
        input_tokens: 8_000,
        cache_read_tokens: 319_000,
        output_tokens: 1_000,
      },
      {
        step_index: 11,
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>',
      },
    ]);

    const unpinnedAfterCompact = await client.callTool({
      name: 'refresh_limits',
      arguments: { force: false },
    });
    assert.equal(
      unpinnedAfterCompact.structuredContent?.context?.conversationId,
      convB,
      'Unpinned view on convB must not switch to convA because of plugin-sent /compact lastUserInputTime',
    );
    assert.equal(unpinnedAfterCompact.structuredContent?.context?.compactInFlight, false);
  } finally {
    await client.close().catch(() => {});
    mockLs.close();
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test('app-client renders Context window pill, actual/threshold figures without percent, and configurable compaction count', async () => {
  let latestSnap = {
    ok: true,
    plan: 'Google AI Ultra',
    pools: [],
    measured: [],
    context: {
      conversationId: 'conv-ui-1',
      model: 'gemini-4-carbon-medium',
      currentTokens: 63_900,
      maxTokens: 1_000_000,
      compactionCount: 0,
      justCompacted: false,
      compactInFlight: false,
      isBusy: false,
    },
    settings: {
      showContext: true,
      contextCompactK: 180,
      autoCompact: true,
      showCompactionCount: true,
    },
    generatedAt: Date.now(),
  };

  const harness = await createClientHarness({
    hostCapabilities: { serverTools: {} },
    toolHandler: async (req) => {
      if (req.name === 'save_settings') {
        const { conversationId: _cid, ...patch } = req.arguments || {};
        latestSnap = {
          ...latestSnap,
          settings: { ...latestSnap.settings, ...patch },
          generatedAt: Date.now(),
        };
      }
      return { structuredContent: latestSnap };
    },
  });

  // 1. Fresh session (compactionCount = 0): header pill shows Gemini · 1M, left shows 63.9K / 180K without %, right is empty
  harness.app.ontoolresult({ structuredContent: latestSnap });
  let html = harness.slots['metrics-slot'].innerHTML;
  assert.match(html, /Gemini · 1M/);
  assert.match(html, />63\.9K<\/span><span class="sub"> \/ 180K<\/span>/);
  assert.doesNotMatch(html, /of compact/);
  assert.doesNotMatch(html, /Compacted/);

  // 2. 1 compaction -> "Compacted 1 time"
  latestSnap = {
    ...latestSnap,
    context: { ...latestSnap.context, compactionCount: 1 },
    generatedAt: Date.now() + 10,
  };
  harness.app.ontoolresult({ structuredContent: latestSnap });
  html = harness.slots['metrics-slot'].innerHTML;
  assert.match(html, /Compacted 1 time\b/);

  // 3. 2 compactions -> "Compacted 2 times"
  latestSnap = {
    ...latestSnap,
    context: { ...latestSnap.context, compactionCount: 2 },
    generatedAt: Date.now() + 20,
  };
  harness.app.ontoolresult({ structuredContent: latestSnap });
  html = harness.slots['metrics-slot'].innerHTML;
  assert.match(html, /Compacted 2 times\b/);

  // 4. Toggle showCompactionCount off via Settings UI -> persists setting and hides count
  await harness.clickAction('toggle-settings');
  assert.match(harness.slots['settings-slot'].innerHTML, /Compaction count/);
  await harness.clickSeg('showCompactionCount', 'off');
  const saveCall = harness.calls.find((c) => c.name === 'save_settings');
  assert.equal(saveCall?.arguments?.showCompactionCount, false);
  html = harness.slots['metrics-slot'].innerHTML;
  assert.doesNotMatch(html, /Compacted 2 times/);

  // 5. Even with showCompactionCount off, transient justCompacted still displays "Compacted" without count
  latestSnap = {
    ...latestSnap,
    context: { ...latestSnap.context, justCompacted: true, compactionCount: 2 },
    generatedAt: Date.now() + 30,
  };
  harness.app.ontoolresult({ structuredContent: latestSnap });
  html = harness.slots['metrics-slot'].innerHTML;
  assert.match(html, />Compacted<\/span>/);
  assert.doesNotMatch(html, /2 times/);

  // 6. When contextCompactK = 0, bottom-left falls back to maxTokens (63.9K / 1M)
  latestSnap = {
    ...latestSnap,
    context: { ...latestSnap.context, justCompacted: false, compactionCount: 0 },
    settings: { ...latestSnap.settings, contextCompactK: 0, showCompactionCount: true },
    generatedAt: Date.now() + 40,
  };
  harness.app.ontoolresult({ structuredContent: latestSnap });
  html = harness.slots['metrics-slot'].innerHTML;
  assert.match(html, />63\.9K<\/span><span class="sub"> \/ 1M<\/span>/);
});
