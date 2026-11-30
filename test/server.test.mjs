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
    await cp(join(ROOT, 'plugin', 'hooks', 'save-ls.mjs'), join(tmpRoot, 'hooks', 'save-ls.mjs'));
    const hooksCfg = JSON.parse(await readFile(join(ROOT, 'plugin', 'hooks.json'), 'utf8'));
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
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-hydrogen-medium',
      input_tokens: 4000,
      cache_read_tokens: 40000,
      output_tokens: 500,
    }) + '\n',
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
    assert.equal(res.structuredContent?.context?.isBusy, false);
    assert.match(res.content?.[0]?.text || '', /Context \(Gemini\): 44\.5K \/ 1M/);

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

    const saved = await client.callTool({
      name: 'save_settings',
      arguments: { showContext: false, contextCompactK: 300 },
    });
    assert.equal(saved.structuredContent?.settings?.showContext, false);
    assert.equal(saved.structuredContent?.settings?.contextCompactK, 300);
  } finally {
    await client.close().catch(() => {});
    mockLs.close();
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});
