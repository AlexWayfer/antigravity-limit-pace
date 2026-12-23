import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(__dirname);
const REAL_FIXTURE = join(__dirname, 'fixtures', 'user-status.json');
const SUMMARY_FIXTURE = join(__dirname, 'fixtures', 'quota-summary.json');

test('bundled MCP server serves UI resource, reads RetrieveUserQuotaSummary + GetUserStatus, and persists settings', async () => {
  const fixtureJson = await readFile(REAL_FIXTURE, 'utf8');
  const summaryJson = await readFile(SUMMARY_FIXTURE, 'utf8');
  const tmpData = await mkdtemp(join(tmpdir(), 'limit-pace-test-'));

  const mockLs = http.createServer((req, res) => {
    if (req.method === 'POST' && req.headers['x-codeium-csrf-token'] === 'test-csrf') {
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
    }
    res.writeHead(403);
    res.end('forbidden');
  });

  await new Promise((resolve) => mockLs.listen(0, '127.0.0.1', resolve));
  const { port } = mockLs.address();

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(ROOT, 'dist', 'server.mjs')],
    env: {
      ...process.env,
      ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`,
      ANTIGRAVITY_CSRF_TOKEN: 'test-csrf',
      PLUGIN_ROOT: ROOT,
      PLUGIN_DATA: tmpData,
    },
  });

  const client = new Client({ name: 'test-host', version: '1.0.0' });
  try {
    await client.connect(transport);

    // 1. Verify open_limit_pace tool metadata & entrypoints
    const { tools } = await client.listTools();
    const openTool = tools.find((t) => t.name === 'open_limit_pace');
    assert.ok(openTool, 'open_limit_pace tool registered');
    assert.equal(openTool._meta?.ui?.resourceUri, 'ui://limit-pace/app.html');
    assert.deepEqual(openTool._meta?.['com.google.antigravity/ui']?.entrypoints, [
      { type: 'aux_pane', title: 'Limit Pace' },
      { type: 'global', title: 'Limit Pace' },
    ]);

    // 2. Verify UI HTML resource
    const res = await client.readResource({ uri: 'ui://limit-pace/app.html' });
    assert.equal(res.contents[0]?.mimeType, 'text/html;profile=mcp-app');
    assert.ok(res.contents[0]?.text.includes('Limit Pace'), 'HTML contains widget markup');
    assert.ok(!res.contents[0]?.text.includes('/*__APP_BUNDLE__*/'), 'Bundle placeholder replaced');

    // 3. Verify empty-input launch ({}) returns parsed weekly + 5h pools
    const initial = await client.callTool({ name: 'open_limit_pace', arguments: {} });
    assert.equal(initial.structuredContent?.ok, true);
    assert.equal(initial.structuredContent?.plan, 'Google AI Ultra');
    assert.deepEqual(
      initial.structuredContent?.pools.map((p) => p.key),
      ['gemini-7d', 'gemini-5h', 'claude-7d', 'claude-5h'],
    );
    assert.equal(Math.round((1 - initial.structuredContent.pools[0].remainingFraction) * 100), 27);
    assert.equal(Math.round((1 - initial.structuredContent.pools[1].remainingFraction) * 100), 58);
    const initialText = initial.content?.[0]?.text || '';
    assert.match(initialText, /Gemini \(7d\):/);
    assert.match(initialText, /Gemini \(5h\):/);

    // 4. Verify save_settings persists to PLUGIN_DATA/settings.json
    const updated = await client.callTool({
      name: 'save_settings',
      arguments: {
        claude: 'When close',
        threshold: 5,
        figures: 'Deviation',
        indicator: 'Ring',
        showForecast: false,
      },
    });
    assert.equal(updated.structuredContent?.settings?.claude, 'When close');
    assert.equal(updated.structuredContent?.settings?.threshold, 5);
    assert.equal(updated.structuredContent?.settings?.figures, 'Deviation');
    assert.equal(updated.structuredContent?.settings?.indicator, 'Ring');
    assert.equal(updated.structuredContent?.settings?.showForecast, false);

    const onDisk = JSON.parse(await readFile(join(tmpData, 'settings.json'), 'utf8'));
    assert.equal(onDisk.figures, 'Deviation');
    assert.equal(onDisk.threshold, 5);
  } finally {
    await client.close().catch(() => {});
    mockLs.close();
    await rm(tmpData, { recursive: true, force: true }).catch(() => {});
  }
});

test('gracefully handles stale port after Language Server restart instead of raw AggregateError, then recovers when ls-conn.json updates', async () => {
  const fixtureJson = await readFile(REAL_FIXTURE, 'utf8');
  const tmpRoot = await mkdtemp(join(tmpdir(), 'limit-pace-restart-'));
  const tmpData = join(tmpRoot, 'data');

  // Allocate and immediately close a port so localhost:<deadPort> deterministically refuses connections
  const deadServer = http.createServer();
  await new Promise((resolve) => deadServer.listen(0, '127.0.0.1', resolve));
  const deadPort = deadServer.address().port;
  await new Promise((resolve) => deadServer.close(resolve));

  const { mkdir, writeFile } = await import('node:fs/promises');
  await mkdir(join(tmpRoot, '.runtime'), { recursive: true });
  await writeFile(
    join(tmpRoot, '.runtime', 'ls-conn.json'),
    JSON.stringify({ address: `localhost:${deadPort}`, token: 'old-csrf' }),
    'utf8',
  );

  const cleanEnv = { ...process.env, PLUGIN_ROOT: tmpRoot, PLUGIN_DATA: tmpData };
  delete cleanEnv.ANTIGRAVITY_LS_ADDRESS;
  delete cleanEnv.ANTIGRAVITY_CSRF_TOKEN;

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(ROOT, 'dist', 'server.mjs')],
    env: cleanEnv,
  });

  const client = new Client({ name: 'test-restart', version: '1.0.0' });
  let liveLs = null;
  try {
    await client.connect(transport);

    const broken = await client.callTool({ name: 'open_limit_pace', arguments: {} });
    assert.equal(broken.structuredContent?.ok, false);
    assert.ok(
      !String(broken.structuredContent?.error || '').includes('AggregateError'),
      `Expected friendly restart message instead of AggregateError, got: ${broken.structuredContent?.error}`,
    );
    assert.match(String(broken.structuredContent?.error || ''), /restart|message/i);

    // Now start a new Language Server and update ls-conn.json (simulating PreInvocation hook)
    liveLs = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(fixtureJson);
    });
    await new Promise((resolve) => liveLs.listen(0, '127.0.0.1', resolve));
    const livePort = liveLs.address().port;

    await writeFile(
      join(tmpRoot, '.runtime', 'ls-conn.json'),
      JSON.stringify({ address: `localhost:${livePort}`, token: 'new-csrf' }),
      'utf8',
    );

    const recovered = await client.callTool({ name: 'refresh_limits', arguments: { force: true } });
    assert.equal(recovered.structuredContent?.ok, true);
    assert.equal(recovered.structuredContent?.plan, 'Google AI Ultra');
    // Fallback to GetUserStatus when RetrieveUserQuotaSummary is not served (404)
    assert.deepEqual(
      recovered.structuredContent?.pools.map((p) => p.key),
      ['gemini', 'claude'],
    );
  } finally {
    await client.close().catch(() => {});
    liveLs?.close();
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test('offline fallback resets expired 5h pool to 0% instead of dropping it, and hook works from any cwd', async () => {
  const tmpRoot = await mkdtemp(join(tmpdir(), 'limit-pace-expired-'));
  const tmpData = join(tmpRoot, 'data');
  const otherCwd = await mkdtemp(join(tmpdir(), 'limit-pace-other-cwd-'));

  const deadServer = http.createServer();
  await new Promise((resolve) => deadServer.listen(0, '127.0.0.1', resolve));
  const deadPort = deadServer.address().port;
  await new Promise((resolve) => deadServer.close(resolve));

  const { mkdir, writeFile } = await import('node:fs/promises');
  await mkdir(join(tmpRoot, '.runtime'), { recursive: true });
  await mkdir(tmpData, { recursive: true });
  await writeFile(
    join(tmpRoot, '.runtime', 'ls-conn.json'),
    JSON.stringify({ address: `localhost:${deadPort}`, token: 'old-csrf' }),
    'utf8',
  );
  await writeFile(
    join(tmpData, 'last-status.json'),
    JSON.stringify({
      plan: 'Google AI Ultra',
      fetchedAt: Date.now() - 10 * 3600 * 1000,
      pools: [
        {
          key: 'gemini-7d',
          visibilityKey: 'gemini',
          label: 'Gemini',
          windowKind: '7d',
          remainingFraction: 0.71,
          resetTime: new Date(Date.now() + 5 * 24 * 3600 * 1000).toISOString(),
        },
        {
          key: 'gemini-5h',
          visibilityKey: 'gemini',
          label: 'Gemini',
          windowKind: '5h',
          remainingFraction: 0.4,
          resetTime: new Date(Date.now() - 3600 * 1000).toISOString(),
        },
      ],
    }),
    'utf8',
  );

  const cleanEnv = { ...process.env, PLUGIN_ROOT: tmpRoot, PLUGIN_DATA: tmpData };
  delete cleanEnv.ANTIGRAVITY_LS_ADDRESS;
  delete cleanEnv.ANTIGRAVITY_CSRF_TOKEN;

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(ROOT, 'dist', 'server.mjs')],
    env: cleanEnv,
  });

  const client = new Client({ name: 'test-expired-fallback', version: '1.0.0' });
  try {
    await client.connect(transport);

    const res = await client.callTool({ name: 'open_limit_pace', arguments: {} });
    assert.equal(res.structuredContent?.ok, false);
    const pools = res.structuredContent?.pools || [];
    assert.deepEqual(
      pools.map((p) => p.key),
      ['gemini-7d', 'gemini-5h'],
      'Expired 5h pool should be reset to 0% rather than dropped',
    );
    assert.equal(pools[1].remainingFraction, 1);
    assert.equal(pools[1].resetTime, null);

    // Verify hooks.json command resolves save-ls.mjs even when cwd is an unrelated directory
    const { cp } = await import('node:fs/promises');
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    await mkdir(join(tmpRoot, 'hooks'), { recursive: true });
    await cp(join(ROOT, 'hooks', 'save-ls.mjs'), join(tmpRoot, 'hooks', 'save-ls.mjs'));
    const hooksCfg = JSON.parse(await readFile(join(ROOT, 'hooks.json'), 'utf8'));
    const cmd = hooksCfg['limit-pace-ls'].SessionStart[0].command;
    const match = cmd.match(/^node\s+-e\s+"([\s\S]+)"$/);
    assert.ok(match, 'hooks.json command should use node -e "..."');
    const script = match[1].replace(/\\"/g, '"');

    await promisify(execFile)(process.execPath, ['-e', script], {
      cwd: otherCwd,
      env: {
        ...process.env,
        PLUGIN_ROOT: tmpRoot,
        PLUGIN_DATA: tmpData,
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:59999',
        ANTIGRAVITY_CSRF_TOKEN: 'fresh-token',
      },
    });

    const updatedConn = JSON.parse(await readFile(join(tmpRoot, '.runtime', 'ls-conn.json'), 'utf8'));
    assert.equal(updatedConn.address, '127.0.0.1:59999');
    assert.equal(updatedConn.token, 'fresh-token');
  } finally {
    await client.close().catch(() => {});
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    await rm(otherCwd, { recursive: true, force: true }).catch(() => {});
  }
});

test('includes active conversation context in snapshot and persists context settings', async () => {
  const { mkdir, writeFile } = await import('node:fs/promises');
  const fixtureJson = await readFile(REAL_FIXTURE, 'utf8');
  const summaryJson = await readFile(SUMMARY_FIXTURE, 'utf8');
  const tmpRoot = await mkdtemp(join(tmpdir(), 'limit-pace-ctx-'));
  const tmpData = join(tmpRoot, 'data');
  const tmpBrain = join(tmpRoot, 'brain');
  const convId = 'conv-ctx-1';

  await mkdir(join(tmpBrain, convId, '.system_generated', 'logs'), { recursive: true });
  await writeFile(
    join(tmpBrain, convId, '.system_generated', 'logs', 'transcript.jsonl'),
    [
      JSON.stringify({ type: 'CHECKPOINT', status: 'DONE', output_tokens: 8_200 }),
      JSON.stringify({ type: 'CHECKPOINT', status: 'DONE', output_tokens: 9_100 }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-hydrogen-medium',
        input_tokens: 4000,
        cache_read_tokens: 40000,
        output_tokens: 500,
      }),
    ].join('\n') + '\n',
    'utf8',
  );

  let cascadeStatus = 'CASCADE_RUN_STATUS_IDLE';
  const sentMessages = [];

  const mockLs = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      if (req.method === 'POST' && req.headers['x-codeium-csrf-token'] === 'test-csrf') {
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
          res.end(
            JSON.stringify({
              trajectorySummaries: {
                [convId]: { status: cascadeStatus, lastModifiedTime: '2026-11-30T08:00:00Z' },
              },
            }),
          );
          return;
        }
        if (req.url === '/exa.language_server_pb.LanguageServerService/GetSlashCommands') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              commands: [
                {
                  info: { name: 'compact', type: 'SLASH_COMMAND_TYPE_SYSTEM', icon: 'collapse_all' },
                },
              ],
            }),
          );
          return;
        }
        if (req.url === '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage') {
          sentMessages.push(JSON.parse(rawBody));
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

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(ROOT, 'dist', 'server.mjs')],
    env: {
      ...process.env,
      ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`,
      ANTIGRAVITY_CSRF_TOKEN: 'test-csrf',
      ANTIGRAVITY_BRAIN_DIR: tmpBrain,
      ANTIGRAVITY_CONVERSATION_ID: convId,
      PLUGIN_ROOT: ROOT,
      PLUGIN_DATA: tmpData,
    },
  });

  const client = new Client({ name: 'test-host-ctx', version: '1.0.0' });
  try {
    await client.connect(transport);
    const res = await client.callTool({ name: 'open_limit_pace', arguments: {} });
    assert.equal(res.structuredContent?.context?.currentTokens, 44500);
    assert.equal(res.structuredContent?.context?.maxTokens, 1_000_000);
    assert.equal(res.structuredContent?.context?.compactionCount, 2);
    assert.equal(res.structuredContent?.context?.isBusy, false);
    assert.match(res.content?.[0]?.text || '', /Context \(Gemini\): 44\.5K \/ 1M/);
    assert.match(res.content?.[0]?.text || '', /compacted 2 times/);

    // Busy turn blocks compact_context
    cascadeStatus = 'CASCADE_RUN_STATUS_RUNNING';
    const blockedBusy = await client.callTool({ name: 'compact_context', arguments: {} });
    assert.equal(blockedBusy.structuredContent?.compactResult?.ok, false);
    assert.match(blockedBusy.structuredContent?.compactResult?.error || '', /Wait for the current turn/);
    assert.equal(sentMessages.length, 0);

    // Idle turn dispatches native slashCommand compact via SendUserCascadeMessage
    cascadeStatus = 'CASCADE_RUN_STATUS_IDLE';
    const compacted = await client.callTool({ name: 'compact_context', arguments: {} });
    assert.equal(compacted.structuredContent?.compactResult?.ok, true);
    assert.equal(compacted.structuredContent?.context?.compactInFlight, true);
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0].cascadeId, convId);
    assert.deepEqual(sentMessages[0].items?.[0]?.item?.slashCommand?.info, {
      name: 'compact',
      type: 'SLASH_COMMAND_TYPE_SYSTEM',
      icon: 'collapse_all',
    });

    const hideCount = await client.callTool({
      name: 'save_settings',
      arguments: { showCompactionCount: false },
    });
    assert.equal(hideCount.structuredContent?.settings?.showCompactionCount, false);
    assert.doesNotMatch(hideCount.content?.[0]?.text || '', /compacted 2 times/);

    const saved = await client.callTool({
      name: 'save_settings',
      arguments: { showContext: false, contextCompactK: 300, autoCompact: false },
    });
    assert.equal(saved.structuredContent?.settings?.showContext, false);
    assert.equal(saved.structuredContent?.settings?.contextCompactK, 300);
    assert.equal(saved.structuredContent?.settings?.autoCompact, false);
    assert.equal(saved.structuredContent?.settings?.showCompactionCount, false);
  } finally {
    await client.close().catch(() => {});
    mockLs.close();
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test('isolates parallel chats via hook stdin + explicit conversationId, and uses max(lastUserViewTime, lastUserInputTime) when unpinned', async () => {
  const { cp, mkdir, writeFile } = await import('node:fs/promises');
  const { spawn } = await import('node:child_process');
  const fixtureJson = await readFile(REAL_FIXTURE, 'utf8');
  const summaryJson = await readFile(SUMMARY_FIXTURE, 'utf8');
  const tmpRoot = await mkdtemp(join(tmpdir(), 'limit-pace-parallel-'));
  const tmpData = join(tmpRoot, 'data');
  const tmpBrain = join(tmpRoot, 'brain');
  const convA = 'conv-parallel-a';
  const convB = 'conv-parallel-b';

  await mkdir(join(tmpBrain, convA, '.system_generated', 'logs'), { recursive: true });
  await mkdir(join(tmpBrain, convB, '.system_generated', 'logs'), { recursive: true });
  await mkdir(join(tmpRoot, 'hooks'), { recursive: true });
  await cp(join(ROOT, 'hooks', 'save-ls.mjs'), join(tmpRoot, 'hooks', 'save-ls.mjs'));

  // convA is an active 210K chat; convB was compacted to 3.8K
  await writeFile(
    join(tmpBrain, convA, '.system_generated', 'logs', 'transcript.jsonl'),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-carbon-medium',
      input_tokens: 10000,
      cache_read_tokens: 199000,
      output_tokens: 1000,
    }) + '\n',
    'utf8',
  );
  await writeFile(
    join(tmpBrain, convB, '.system_generated', 'logs', 'transcript.jsonl'),
    [
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-carbon-medium',
        input_tokens: 3000,
        cache_read_tokens: 440000,
        output_tokens: 1000,
      }),
      JSON.stringify({ type: 'CHECKPOINT', status: 'DONE', output_tokens: 3844 }),
    ].join('\n') + '\n',
    'utf8',
  );

  const sentCompacts = [];
  let trajectories = {
    [convA]: {
      status: 'CASCADE_RUN_STATUS_IDLE',
      annotations: { lastUserViewTime: '2026-11-30T06:10:00Z' },
      lastUserInputTime: '2026-11-30T06:18:00Z',
      lastModifiedTime: '2026-11-30T06:18:05Z',
    },
    [convB]: {
      status: 'CASCADE_RUN_STATUS_IDLE',
      annotations: { lastUserViewTime: '2026-11-30T06:15:00Z' },
      lastUserInputTime: '2026-11-30T06:12:00Z',
      lastModifiedTime: '2026-11-30T06:12:14Z',
    },
  };

  const mockLs = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      if (req.method === 'POST' && req.headers['x-codeium-csrf-token'] === 'test-csrf') {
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
          sentCompacts.push(JSON.parse(rawBody));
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

  // Simulate PreToolUse hook receiving conversationId + toolCall via stdin JSON
  const hookStdout = await new Promise((resolve, reject) => {
    const envCopy = { ...process.env };
    delete envCopy.ANTIGRAVITY_CONVERSATION_ID;
    const child = spawn(process.execPath, [join(tmpRoot, 'hooks', 'save-ls.mjs')], {
      env: {
        ...envCopy,
        PLUGIN_ROOT: tmpRoot,
        PLUGIN_DATA: tmpData,
        ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`,
        ANTIGRAVITY_CSRF_TOKEN: 'test-csrf',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (c) => {
      out += c.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(`hook exit ${code}`))));
    child.stdin.end(
      JSON.stringify({
        conversationId: convA,
        toolCall: {
          id: 'toolu_01',
          name: 'mcp_limit-pace_limit-pace_open_limit_pace',
          args: {},
        },
      }),
    );
  });
  assert.deepEqual(JSON.parse(hookStdout), { decision: 'allow' });

  const serverEnv = { ...process.env };
  delete serverEnv.ANTIGRAVITY_CONVERSATION_ID;

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(ROOT, 'dist', 'server.mjs')],
    env: {
      ...serverEnv,
      ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`,
      ANTIGRAVITY_CSRF_TOKEN: 'test-csrf',
      ANTIGRAVITY_BRAIN_DIR: tmpBrain,
      PLUGIN_ROOT: tmpRoot,
      PLUGIN_DATA: tmpData,
    },
  });

  const client = new Client({ name: 'test-parallel', version: '1.0.0' });
  try {
    await client.connect(transport);

    // 1. Even if user temporarily switches view to convB before open_limit_pace runs,
    // PreInvocation stdin recorded convA so open_limit_pace binds ownerConversationId = convA.
    trajectories[convB].annotations.lastUserViewTime = '2026-11-30T06:19:00Z';
    const opened = await client.callTool({ name: 'open_limit_pace', arguments: {} });
    assert.equal(opened.structuredContent?.ownerConversationId, convA);
    assert.equal(opened.structuredContent?.context?.conversationId, convA);
    assert.equal(opened.structuredContent?.context?.currentTokens, 210000);
    assert.equal(opened.structuredContent?.context?.justCompacted, false);

    // 2. Refreshing with pinned conversationId = convA stays on convA (210K), NOT convB (3.8K Compacted)
    const refreshedA = await client.callTool({
      name: 'refresh_limits',
      arguments: { force: false, conversationId: convA },
    });
    assert.equal(refreshedA.structuredContent?.context?.conversationId, convA);
    assert.equal(refreshedA.structuredContent?.context?.currentTokens, 210000);
    assert.equal(refreshedA.structuredContent?.context?.justCompacted, false);

    // 3. Compacting from convA's pane compacts convA, NOT convB
    const compactedA = await client.callTool({
      name: 'compact_context',
      arguments: { conversationId: convA },
    });
    assert.equal(compactedA.structuredContent?.compactResult?.ok, true);
    assert.equal(sentCompacts.length, 1);
    assert.equal(sentCompacts[0].cascadeId, convA);

    // 4. Unpinned global refresh uses max(lastUserViewTime, lastUserInputTime):
    // When convA gets a newer lastUserInputTime (user typed in convA without switching tabs), convA wins over convB's older view time.
    trajectories[convA].lastUserInputTime = '2026-11-30T06:20:00Z';
    const unpinned = await client.callTool({ name: 'refresh_limits', arguments: { force: false } });
    assert.equal(unpinned.structuredContent?.context?.conversationId, convA);
  } finally {
    await client.close().catch(() => {});
    mockLs.close();
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test('root agy plugin layout passes strict manifest invariants and resolves antigravity-limit-pace install dir', async () => {
  const { existsSync } = await import('node:fs');
  const { cp, mkdir } = await import('node:fs/promises');
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');

  assert.equal(existsSync(join(ROOT, 'plugin', 'plugin.json')), false, 'Legacy plugin/ subfolder must be removed');
  for (const rel of [
    'plugin.json',
    'mcp_config.json',
    'hooks.json',
    'assets/logo.svg',
    'dist/server.mjs',
    'dist/app.html',
    'hooks/save-ls.mjs',
    'sidecars/ls_sync/sidecar.json',
    'sidecars/ls_sync/main.mjs',
  ]) {
    assert.equal(existsSync(join(ROOT, rel)), true, `Expected ${rel} at repository root`);
  }

  const manifest = JSON.parse(await readFile(join(ROOT, 'plugin.json'), 'utf8'));
  assert.equal(manifest.name, 'limit-pace');
  assert.equal(manifest.logo, 'assets/logo.svg');
  assert.match(String(manifest.repository || ''), /github\.com\/AlexWayfer\/antigravity-limit-pace/);

  const mcpCfg = JSON.parse(await readFile(join(ROOT, 'mcp_config.json'), 'utf8'));
  assert.equal(mcpCfg.mcpServers?.['limit-pace']?.tools?.open_limit_pace?.eager, true);
  assert.equal(
    mcpCfg.mcpServers?.['limit-pace']?.env?.PLUGIN_ROOT,
    undefined,
    'mcp_config.json must not set ignored PLUGIN_ROOT env var under agy plugin validate --strict',
  );
  assert.equal(
    mcpCfg.mcpServers?.['limit-pace']?.env?.PLUGIN_DATA,
    undefined,
    'mcp_config.json must not set ignored PLUGIN_DATA env var under agy plugin validate --strict',
  );

  // Verify hooks.json also locates hooks/save-ls.mjs when cloned as antigravity-limit-pace without PLUGIN_ROOT
  const tmpGeminiHome = await mkdtemp(join(tmpdir(), 'limit-pace-ghome-'));
  const otherCwd = await mkdtemp(join(tmpdir(), 'limit-pace-ghome-cwd-'));
  const clonedDir = join(tmpGeminiHome, 'config', 'plugins', 'antigravity-limit-pace');
  try {
    await mkdir(join(clonedDir, 'hooks'), { recursive: true });
    await cp(join(ROOT, 'hooks', 'save-ls.mjs'), join(clonedDir, 'hooks', 'save-ls.mjs'));
    const hooksCfg = JSON.parse(await readFile(join(ROOT, 'hooks.json'), 'utf8'));
    const cmd = hooksCfg['limit-pace-ls'].SessionStart[0].command;
    const script = cmd.match(/^node\s+-e\s+"([\s\S]+)"$/)[1].replace(/\\"/g, '"');

    const cleanEnv = { ...process.env, GEMINI_HOME: tmpGeminiHome };
    delete cleanEnv.PLUGIN_ROOT;
    delete cleanEnv.AGY_PLUGIN_ROOT;
    delete cleanEnv.PLUGIN_DATA;

    await promisify(execFile)(process.execPath, ['-e', script], {
      cwd: otherCwd,
      env: {
        ...cleanEnv,
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:58888',
        ANTIGRAVITY_CSRF_TOKEN: 'repo-name-token',
      },
    });

    const synced = JSON.parse(await readFile(join(clonedDir, '.runtime', 'ls-conn.json'), 'utf8'));
    assert.equal(synced.address, '127.0.0.1:58888');
    assert.equal(synced.token, 'repo-name-token');
  } finally {
    await rm(tmpGeminiHome, { recursive: true, force: true }).catch(() => {});
    await rm(otherCwd, { recursive: true, force: true }).catch(() => {});
  }
});

test('ls_sync sidecar syncs live LS credentials on startup and hooks without LS env vars do not clobber them', async () => {
  const { cp, mkdir, writeFile } = await import('node:fs/promises');
  const { execFile, spawn } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const execFileAsync = promisify(execFile);

  const fixtureJson = await readFile(REAL_FIXTURE, 'utf8');
  const summaryJson = await readFile(SUMMARY_FIXTURE, 'utf8');
  const tmpRoot = await mkdtemp(join(tmpdir(), 'limit-pace-sidecar-'));
  const tmpAppData = join(tmpRoot, 'appdata');
  const tmpPluginRoot = join(tmpRoot, 'plugin');
  const tmpPluginData = join(tmpAppData, 'plugin_data', 'limit-pace');

  // 1. Validate sidecar.json manifest (headless, restart_policy: always)
  const sidecarJsonPath = join(ROOT, 'sidecars', 'ls_sync', 'sidecar.json');
  const sidecarMainPath = join(ROOT, 'sidecars', 'ls_sync', 'main.mjs');
  const sidecarCfg = JSON.parse(await readFile(sidecarJsonPath, 'utf8'));
  assert.equal(sidecarCfg.command, 'node');
  assert.deepEqual(sidecarCfg.args, ['main.mjs']);
  assert.equal(sidecarCfg.restart_policy, 'always');
  assert.equal(sidecarCfg.has_web_ui, false);

  // Prepare isolated installed plugin layout with stale port in BOTH .runtime and plugin_data
  const deadServer = http.createServer();
  await new Promise((resolve) => deadServer.listen(0, '127.0.0.1', resolve));
  const deadPort = deadServer.address().port;
  await new Promise((resolve) => deadServer.close(resolve));

  await mkdir(join(tmpPluginRoot, '.runtime'), { recursive: true });
  await mkdir(join(tmpPluginRoot, 'hooks'), { recursive: true });
  await mkdir(join(tmpPluginRoot, 'sidecars', 'ls_sync'), { recursive: true });
  await mkdir(tmpPluginData, { recursive: true });

  await cp(join(ROOT, 'hooks', 'save-ls.mjs'), join(tmpPluginRoot, 'hooks', 'save-ls.mjs'));
  await cp(sidecarJsonPath, join(tmpPluginRoot, 'sidecars', 'ls_sync', 'sidecar.json'));
  await cp(sidecarMainPath, join(tmpPluginRoot, 'sidecars', 'ls_sync', 'main.mjs'));

  const stalePayload = {
    address: `localhost:${deadPort}`,
    token: 'stale-csrf',
    connUpdatedAt: 1000,
    conversationId: 'conv-prev',
    lastOpenConversationId: 'conv-prev',
    lastOpenAt: 900,
    updatedAt: 1000,
  };
  await writeFile(join(tmpPluginRoot, '.runtime', 'ls-conn.json'), JSON.stringify(stalePayload), 'utf8');
  await writeFile(join(tmpPluginData, 'ls-conn.json'), JSON.stringify(stalePayload), 'utf8');
  await writeFile(
    join(tmpPluginData, 'last-status.json'),
    JSON.stringify({
      plan: 'Google AI Ultra',
      fetchedAt: Date.now() - 1800_000,
      pools: [
        {
          key: 'gemini-5h',
          visibilityKey: 'gemini',
          label: 'Gemini',
          windowKind: '5h',
          remainingFraction: 1,
          resetTime: new Date(Date.now() + 3600_000).toISOString(),
        },
      ],
    }),
    'utf8',
  );

  // Start new live Language Server (simulating Antigravity restart on a new port)
  const liveLs = http.createServer((req, res) => {
    if (req.method === 'POST' && req.headers['x-codeium-csrf-token'] === 'live-csrf') {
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
    }
    res.writeHead(403);
    res.end('forbidden');
  });
  await new Promise((resolve) => liveLs.listen(0, '127.0.0.1', resolve));
  const livePort = liveLs.address().port;

  const cleanBaseEnv = { ...process.env };
  delete cleanBaseEnv.ANTIGRAVITY_LS_ADDRESS;
  delete cleanBaseEnv.ANTIGRAVITY_CSRF_TOKEN;
  delete cleanBaseEnv.ANTIGRAVITY_CONVERSATION_ID;
  delete cleanBaseEnv.PLUGIN_ROOT;
  delete cleanBaseEnv.PLUGIN_DATA;

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(ROOT, 'dist', 'server.mjs')],
    env: {
      ...cleanBaseEnv,
      PLUGIN_ROOT: tmpPluginRoot,
      PLUGIN_DATA: tmpPluginData,
    },
  });
  const client = new Client({ name: 'test-sidecar-resync', version: '1.0.0' });

  try {
    await client.connect(transport);

    // 2. Before sidecar runs: offline error references Limit Pace Sync sidecar (not false "send any message in chat"),
    // and summaryText explicitly flags cached offline state instead of looking live.
    const beforeSync = await client.callTool({ name: 'open_limit_pace', arguments: {} });
    assert.equal(beforeSync.structuredContent?.ok, false);
    assert.match(String(beforeSync.structuredContent?.error || ''), /Limit Pace Sync/i);
    assert.ok(
      !/send any message in chat/i.test(String(beforeSync.structuredContent?.error || '')),
      `Should not claim chat messages resync LS: ${beforeSync.structuredContent?.error}`,
    );
    assert.match(String(beforeSync.content?.[0]?.text || ''), /Offline/i);

    // 3. Simulate Antigravity launching ls_sync sidecar with live ANTIGRAVITY_LS_ADDRESS + ANTIGRAVITY_CSRF_TOKEN
    await execFileAsync(process.execPath, ['main.mjs', '--once'], {
      cwd: join(tmpPluginRoot, 'sidecars', 'ls_sync'),
      env: {
        ...cleanBaseEnv,
        ANTIGRAVITY_APP_DATA_DIR: tmpAppData,
        ANTIGRAVITY_LS_ADDRESS: `localhost:${livePort}`,
        ANTIGRAVITY_CSRF_TOKEN: 'live-csrf',
      },
    });

    const syncedConn = JSON.parse(await readFile(join(tmpPluginRoot, '.runtime', 'ls-conn.json'), 'utf8'));
    assert.equal(syncedConn.address, `localhost:${livePort}`);
    assert.equal(syncedConn.token, 'live-csrf');
    assert.equal(syncedConn.conversationId, 'conv-prev');

    // 4. Simulate real Antigravity hook run (NO ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN in env!)
    // Even if plugin_data had a stale file before, hook must NOT resurrect deadPort ahead of livePort.
    await writeFile(
      join(tmpPluginData, 'ls-conn.json'),
      JSON.stringify({ ...stalePayload, updatedAt: Date.now() - 500 }),
      'utf8',
    );

    await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [join(tmpPluginRoot, 'hooks', 'save-ls.mjs')], {
        env: {
          ...cleanBaseEnv,
          PLUGIN_ROOT: tmpPluginRoot,
          PLUGIN_DATA: tmpPluginData,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      child.on('error', reject);
      child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`hook exit ${code}`))));
      child.stdin.end(
        JSON.stringify({
          conversationId: 'conv-new',
          toolCall: {
            id: 'toolu_02',
            name: 'mcp_limit-pace_limit-pace_open_limit_pace',
            args: {},
          },
        }),
      );
    });

    const dataConnAfterHook = JSON.parse(await readFile(join(tmpPluginData, 'ls-conn.json'), 'utf8'));
    assert.equal(dataConnAfterHook.address, `localhost:${livePort}`);
    assert.equal(dataConnAfterHook.token, 'live-csrf');
    assert.equal(dataConnAfterHook.conversationId, 'conv-new');
    assert.equal(dataConnAfterHook.lastOpenConversationId, 'conv-new');

    // 5. Refresh immediately connects to live LS without needing any chat-supplied credentials
    const afterSync = await client.callTool({ name: 'refresh_limits', arguments: { force: true } });
    assert.equal(afterSync.structuredContent?.ok, true);
    assert.equal(afterSync.structuredContent?.plan, 'Google AI Ultra');
    assert.ok(!/Offline/i.test(String(afterSync.content?.[0]?.text || '')));
  } finally {
    await client.close().catch(() => {});
    liveLs.close();
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test('Stop hook in hooks.json returns decision:stop and auto-compacts idle conversation above configured threshold', async () => {
  const { mkdir, writeFile } = await import('node:fs/promises');
  const { spawn } = await import('node:child_process');
  const tmpRoot = await mkdtemp(join(tmpdir(), 'limit-pace-stophook-'));
  const tmpData = join(tmpRoot, 'data');
  const tmpBrain = join(tmpRoot, 'brain');
  const convId = 'conv-auto-stop';

  await mkdir(tmpData, { recursive: true });
  await mkdir(join(tmpBrain, convId, '.system_generated', 'logs'), { recursive: true });

  const transcriptPath = join(tmpBrain, convId, '.system_generated', 'logs', 'transcript.jsonl');
  await writeFile(
    transcriptPath,
    JSON.stringify({
      step_index: 7,
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-carbon-medium',
      created_at: '2026-12-05T09:00:00Z',
      input_tokens: 12_000,
      cache_read_tokens: 195_000,
      output_tokens: 800,
    }) + '\n',
    'utf8',
  );

  // Configure custom 180K threshold with autoCompact: true
  await writeFile(
    join(tmpData, 'settings.json'),
    JSON.stringify({ contextCompactK: 180, autoCompact: true }),
    'utf8',
  );

  let status = 'CASCADE_RUN_STATUS_RUNNING';
  const sentCompacts = [];
  const mockLs = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      if (req.method === 'POST' && req.headers['x-codeium-csrf-token'] === 'stop-csrf') {
        if (req.url === '/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ trajectorySummaries: { [convId]: { status } } }));
          return;
        }
        if (req.url === '/exa.language_server_pb.LanguageServerService/GetSlashCommands') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ commands: [{ info: { name: 'compact' } }] }));
          return;
        }
        if (req.url === '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage') {
          sentCompacts.push(JSON.parse(rawBody));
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

  try {
    const hooksCfg = JSON.parse(await readFile(join(ROOT, 'hooks.json'), 'utf8'));
    assert.ok(Array.isArray(hooksCfg['limit-pace-ls']?.Stop), 'hooks.json must register Stop hook');

    const runStopHook = () =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [join(ROOT, 'hooks', 'save-ls.mjs')], {
          env: {
            ...process.env,
            PLUGIN_ROOT: ROOT,
            PLUGIN_DATA: tmpData,
            ANTIGRAVITY_BRAIN_DIR: tmpBrain,
            ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`,
            ANTIGRAVITY_CSRF_TOKEN: 'stop-csrf',
          },
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        let out = '';
        child.stdout.on('data', (c) => {
          out += c.toString('utf8');
        });
        child.on('error', reject);
        child.on('close', (code) =>
          code === 0 ? resolve(out.trim()) : reject(new Error(`Stop hook exited with ${code}`)),
        );
        child.stdin.end(
          JSON.stringify({
            hookEventName: 'Stop',
            conversationId: convId,
            transcriptPath,
            terminationReason: 'NO_TOOL_CALL',
            fullyIdle: true,
          }),
        );
      });

    const hookOut = await runStopHook();
    assert.deepEqual(JSON.parse(hookOut), { decision: 'stop' });

    // Transition mock cascade to IDLE right after Stop hook returns
    status = 'CASCADE_RUN_STATUS_IDLE';

    const deadline = Date.now() + 4_000;
    while (sentCompacts.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.equal(sentCompacts.length, 1, 'Detached Stop worker should send /compact once cascade becomes IDLE');
    assert.equal(sentCompacts[0].cascadeId, convId);
  } finally {
    mockLs.close();
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});
