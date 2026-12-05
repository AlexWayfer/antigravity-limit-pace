import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  drainAutoCompactQueue,
  enqueueAutoCompactSync,
  shouldEnqueueStopHook,
} from '../src/auto-compact.mjs';

test('shouldEnqueueStopHook gates strictly on clean idle Stop events and enabled settings', () => {
  const on = { autoCompact: true, contextCompactK: 150 };
  const off = { autoCompact: false, contextCompactK: 150 };
  const zero = { autoCompact: true, contextCompactK: 0 };

  assert.equal(
    shouldEnqueueStopHook(
      { hookEventName: 'Stop', conversationId: 'c1', terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
      on,
    ),
    true,
  );
  assert.equal(
    shouldEnqueueStopHook(
      { hookEventName: 'Stop', conversationId: 'c1', terminationReason: 'USER_CANCELED', fullyIdle: true },
      on,
    ),
    false,
  );
  assert.equal(
    shouldEnqueueStopHook(
      { hookEventName: 'Stop', conversationId: 'c1', terminationReason: 'ERROR', fullyIdle: true },
      on,
    ),
    false,
  );
  assert.equal(
    shouldEnqueueStopHook(
      { hookEventName: 'Stop', conversationId: 'c1', terminationReason: 'NO_TOOL_CALL', fullyIdle: false },
      on,
    ),
    false,
  );
  assert.equal(
    shouldEnqueueStopHook({ hookEventName: 'PreInvocation', conversationId: 'c1' }, on),
    false,
  );
  assert.equal(
    shouldEnqueueStopHook(
      { hookEventName: 'Stop', conversationId: 'c1', terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
      off,
    ),
    false,
  );
  assert.equal(
    shouldEnqueueStopHook(
      { hookEventName: 'Stop', conversationId: 'c1', terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
      zero,
    ),
    false,
  );
});

test('drainAutoCompactQueue skips below-threshold turns with zero LS HTTP requests, compacts once when IDLE >= threshold, and blocks subagents, user follow-ups, and duplicate races', async () => {
  const tmpRoot = await mkdtemp(join(tmpdir(), 'limit-pace-autocompact-'));
  const stateDir = join(tmpRoot, 'data');
  const brainDir = join(tmpRoot, 'brain');
  await mkdir(stateDir, { recursive: true });

  const writeTranscript = async (convId, lines) => {
    const dir = join(brainDir, convId, '.system_generated', 'logs');
    await mkdir(dir, { recursive: true });
    const filePath = join(dir, 'transcript.jsonl');
    await writeFile(filePath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
    return filePath;
  };

  let lsRequests = 0;
  const sentCompacts = [];
  let trajectories = {};

  const mockLs = http.createServer((req, res) => {
    lsRequests += 1;
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      if (req.method === 'POST' && req.headers['x-codeium-csrf-token'] === 'ac-csrf') {
        if (req.url === '/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ trajectorySummaries: trajectories }));
          return;
        }
        if (req.url === '/exa.language_server_pb.LanguageServerService/GetSlashCommands') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              commands: [{ info: { name: 'compact', type: 'SLASH_COMMAND_TYPE_SYSTEM' } }],
            }),
          );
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
  const baseOpts = {
    stateDir,
    brainDir,
    pluginRoot: tmpRoot,
    pluginData: stateDir,
    env: {
      ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`,
      ANTIGRAVITY_CSRF_TOKEN: 'ac-csrf',
    },
    initialDelayMs: 5,
    pollIntervalMs: 15,
    confirmIdleDelayMs: 15,
    maxWaitMs: 500,
  };

  try {
    // 1. Below threshold (120K < 150K default): zero HTTP requests to Language Server
    const tSmall = await writeTranscript('conv-small', [
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-carbon-medium',
        input_tokens: 10_000,
        cache_read_tokens: 109_000,
        output_tokens: 1_000,
      },
    ]);
    enqueueAutoCompactSync({ stateDir, conversationId: 'conv-small', transcriptPath: tSmall });
    const resSmall = await drainAutoCompactQueue(baseOpts);
    assert.equal(resSmall[0]?.triggered, false);
    assert.equal(resSmall[0]?.reason, 'below_threshold');
    assert.equal(lsRequests, 0, 'Should not hit Language Server when below threshold');

    // 2. Above threshold (155K >= 150K default): waits for RUNNING -> IDLE transition, then triggers /compact exactly once even under concurrent drain race
    const tOver = await writeTranscript('conv-over', [
      {
        step_index: 12,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-carbon-medium',
        created_at: '2026-12-05T08:30:00Z',
        input_tokens: 14_000,
        cache_read_tokens: 140_000,
        output_tokens: 1_000,
      },
    ]);
    trajectories = {
      'conv-over': { status: 'CASCADE_RUN_STATUS_RUNNING' },
    };
    setTimeout(() => {
      trajectories['conv-over'] = { status: 'CASCADE_RUN_STATUS_IDLE' };
    }, 35);

    enqueueAutoCompactSync({ stateDir, conversationId: 'conv-over', transcriptPath: tOver });
    const [raceA, raceB] = await Promise.all([
      drainAutoCompactQueue(baseOpts),
      drainAutoCompactQueue(baseOpts),
    ]);
    const triggeredCount = [...raceA, ...raceB].filter((r) => r.triggered).length;
    assert.equal(triggeredCount, 1, 'Concurrent workers must trigger /compact strictly once');
    assert.equal(sentCompacts.length, 1);
    assert.equal(sentCompacts[0].cascadeId, 'conv-over');
    assert.equal(sentCompacts[0].items?.[0]?.item?.slashCommand?.info?.name, 'compact');

    // Re-enqueuing the same step_index (e.g. if /compact failed before writing CHECKPOINT) must not loop
    enqueueAutoCompactSync({ stateDir, conversationId: 'conv-over', transcriptPath: tOver });
    const resDup = await drainAutoCompactQueue(baseOpts);
    assert.equal(resDup[0]?.triggered, false);
    assert.equal(sentCompacts.length, 1);

    // 3. Subagent / child trajectory (rootConversationId !== conversationId) is skipped
    const tChild = await writeTranscript('conv-subagent', [
      {
        step_index: 8,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-carbon-medium',
        input_tokens: 20_000,
        cache_read_tokens: 210_000,
        output_tokens: 1_000,
      },
    ]);
    trajectories['conv-subagent'] = {
      status: 'CASCADE_RUN_STATUS_IDLE',
      trajectoryMetadata: { rootConversationId: 'conv-parent' },
    };
    enqueueAutoCompactSync({ stateDir, conversationId: 'conv-subagent', transcriptPath: tChild });
    const resChild = await drainAutoCompactQueue(baseOpts);
    assert.equal(resChild[0]?.triggered, false);
    assert.equal(resChild[0]?.reason, 'child_conversation');
    assert.equal(sentCompacts.length, 1);

    // 4. User sends a new message right after turn end -> aborts compaction
    const tFollow = await writeTranscript('conv-followup', [
      {
        step_index: 9,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-carbon-medium',
        input_tokens: 20_000,
        cache_read_tokens: 200_000,
        output_tokens: 1_000,
      },
      {
        step_index: 10,
        type: 'USER_INPUT',
        content: '<USER_REQUEST>Actually one more thing</USER_REQUEST>',
      },
    ]);
    trajectories['conv-followup'] = { status: 'CASCADE_RUN_STATUS_IDLE' };
    enqueueAutoCompactSync({ stateDir, conversationId: 'conv-followup', transcriptPath: tFollow });
    const resFollow = await drainAutoCompactQueue(baseOpts);
    assert.equal(resFollow[0]?.triggered, false);
    assert.equal(sentCompacts.length, 1);
  } finally {
    mockLs.close();
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});
