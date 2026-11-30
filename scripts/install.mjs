import http from 'node:http';
import { cp, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BUILD_ROOT = dirname(__dirname);
const TARGET_DIR = join(homedir(), '.gemini', 'config', 'plugins', 'limit-pace');

const address = process.env.ANTIGRAVITY_LS_ADDRESS;
const token = process.env.ANTIGRAVITY_CSRF_TOKEN;

if (!address || !token) {
  throw new Error('Missing ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN');
}

function lsrpc(method, payload = {}) {
  return new Promise((resolve, reject) => {
    const [host, portStr] = address.split(':');
    const body = JSON.stringify(payload);
    const req = http.request(
      {
        hostname: host,
        port: Number(portStr),
        path: `/exa.language_server_pb.LanguageServerService/${method}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-codeium-csrf-token': token,
          'Content-Length': Buffer.byteLength(body),
        },
        timeout: 8000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode < 200 || res.statusCode >= 300) {
            reject(new Error(`${method} HTTP ${res.statusCode}: ${text}`));
            return;
          }
          try {
            resolve(text ? JSON.parse(text) : {});
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error(`${method} timed out`)));
    req.end(body);
  });
}

// 1. Copy plugin files to ~/.gemini/config/plugins/limit-pace
await mkdir(join(TARGET_DIR, 'dist'), { recursive: true });
await mkdir(join(TARGET_DIR, 'hooks'), { recursive: true });
await mkdir(join(TARGET_DIR, 'assets'), { recursive: true });
await mkdir(join(TARGET_DIR, 'src'), { recursive: true });
await mkdir(join(TARGET_DIR, 'test'), { recursive: true });
await mkdir(join(TARGET_DIR, '.runtime'), { recursive: true });

for (const name of ['plugin.json', 'mcp_config.json', 'hooks.json', 'README.md']) {
  await cp(join(BUILD_ROOT, 'plugin', name), join(TARGET_DIR, name), { force: true });
}
await cp(join(BUILD_ROOT, 'plugin', 'hooks', 'save-ls.mjs'), join(TARGET_DIR, 'hooks', 'save-ls.mjs'), { force: true });
await cp(join(BUILD_ROOT, 'plugin', 'assets', 'logo.svg'), join(TARGET_DIR, 'assets', 'logo.svg'), { force: true });
await cp(join(BUILD_ROOT, 'dist', 'server.mjs'), join(TARGET_DIR, 'dist', 'server.mjs'), { force: true });
await cp(join(BUILD_ROOT, 'dist', 'app.html'), join(TARGET_DIR, 'dist', 'app.html'), { force: true });
await cp(join(BUILD_ROOT, 'src'), join(TARGET_DIR, 'src'), { recursive: true, force: true });
await cp(join(BUILD_ROOT, 'test', 'quota.test.mjs'), join(TARGET_DIR, 'test', 'quota.test.mjs'), { force: true });

// 2. Seed .runtime/ls-conn.json so sidebar / side pane works immediately before next SessionStart
const connFile = join(TARGET_DIR, '.runtime', 'ls-conn.json');
let prevConn = null;
try {
  prevConn = JSON.parse(await readFile(connFile, 'utf8'));
} catch {
  // ignore missing file
}
const seedConvId = process.env.ANTIGRAVITY_CONVERSATION_ID || prevConn?.conversationId || '';
const connTmp = join(TARGET_DIR, '.runtime', `ls-conn.${process.pid}.tmp`);
await writeFile(
  connTmp,
  JSON.stringify(
    {
      address,
      token,
      ...(seedConvId ? { conversationId: seedConvId } : {}),
      updatedAt: Date.now(),
    },
    null,
    2,
  ),
  'utf8',
);
await rename(connTmp, connFile);

// Verify JSON manifests parse cleanly
JSON.parse(await readFile(join(TARGET_DIR, 'plugin.json'), 'utf8'));
JSON.parse(await readFile(join(TARGET_DIR, 'mcp_config.json'), 'utf8'));
JSON.parse(await readFile(join(TARGET_DIR, 'hooks.json'), 'utf8'));

// 3. Verify plugin registration via GetAllPlugins and trigger RefreshMcpServers
const allPlugins = await lsrpc('GetAllPlugins', {});
const found = (allPlugins.plugins || []).find((p) => p.name === 'limit-pace');
console.log(
  'Plugin inventory entry:',
  found
    ? JSON.stringify({
        name: found.name,
        dir: (found.path || '').split(/[\\/]/).pop(),
        disabled: Boolean(found.disabled),
        hooks: Boolean(found.hooksJson),
        mcp: (found.mcpServers || []).map((m) => m.name),
      })
    : 'NOT_FOUND',
);

try {
  await lsrpc('RefreshMcpServers', { serverName: 'limit-pace_limit-pace' });
  console.log('RefreshMcpServers(limit-pace_limit-pace): OK');
} catch (err) {
  console.log('RefreshMcpServers(limit-pace_limit-pace) note:', err.message);
  try {
    await lsrpc('RefreshMcpServers', {});
    console.log('RefreshMcpServers({}): OK');
  } catch (err2) {
    console.log('RefreshMcpServers({}) note:', err2.message);
  }
}

// 4. End-to-end live verification against the real Language Server using the installed server.mjs
// Intentionally omit ANTIGRAVITY_LS_ADDRESS from env to verify .runtime/ls-conn.json fallback works on cold sidebar open too!
const cleanEnv = { ...process.env, PLUGIN_ROOT: TARGET_DIR };
delete cleanEnv.ANTIGRAVITY_LS_ADDRESS;
delete cleanEnv.ANTIGRAVITY_CSRF_TOKEN;

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [join(TARGET_DIR, 'dist', 'server.mjs')],
  env: cleanEnv,
});
const client = new Client({ name: 'verify-install', version: '1.0.0' });
try {
  await client.connect(transport);
  const res = await client.callTool({ name: 'open_limit_pace', arguments: {} });
  console.log('Live tool summary:\n' + (res.content?.[0]?.text || ''));
  console.log('Live structuredContent.ok:', res.structuredContent?.ok);
} finally {
  await client.close().catch(() => {});
}
