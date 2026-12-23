import http from 'node:http';
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BUILD_ROOT = dirname(__dirname);
const PLUGINS_BASE = join(homedir(), '.gemini', 'config', 'plugins');
const TARGET_DIR = existsSync(join(PLUGINS_BASE, 'limit-pace'))
  ? join(PLUGINS_BASE, 'limit-pace')
  : existsSync(join(PLUGINS_BASE, 'antigravity-limit-pace'))
    ? join(PLUGINS_BASE, 'antigravity-limit-pace')
    : join(PLUGINS_BASE, 'limit-pace');
const IS_IN_PLACE = resolve(BUILD_ROOT).toLowerCase() === resolve(TARGET_DIR).toLowerCase();

const address = process.env.ANTIGRAVITY_LS_ADDRESS || '';
const token = process.env.ANTIGRAVITY_CSRF_TOKEN || '';
const hasLiveLs = Boolean(address && token);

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

// 0. Ensure built artifacts exist before copying
const requiredArtifacts = [
  join(BUILD_ROOT, 'dist', 'server.mjs'),
  join(BUILD_ROOT, 'dist', 'app.html'),
  join(BUILD_ROOT, 'hooks', 'save-ls.mjs'),
  join(BUILD_ROOT, 'sidecars', 'ls_sync', 'main.mjs'),
];
const missingArtifacts = requiredArtifacts.filter((p) => !existsSync(p));
if (missingArtifacts.length > 0) {
  throw new Error(
    `Missing built artifact(s):\n${missingArtifacts.map((p) => `  - ${p}`).join('\n')}\nRun "npm ci && npm run build" first.`,
  );
}

// 1. Copy plugin files to ~/.gemini/config/plugins/<dir> (skipped when running directly inside TARGET_DIR)
await mkdir(join(TARGET_DIR, '.runtime'), { recursive: true });
if (!IS_IN_PLACE) {
  await mkdir(join(TARGET_DIR, 'dist'), { recursive: true });
  await mkdir(join(TARGET_DIR, 'hooks'), { recursive: true });
  await mkdir(join(TARGET_DIR, 'sidecars', 'ls_sync'), { recursive: true });
  await mkdir(join(TARGET_DIR, 'assets'), { recursive: true });

  for (const name of ['plugin.json', 'mcp_config.json', 'hooks.json', 'README.md', 'LICENSE']) {
    await cp(join(BUILD_ROOT, name), join(TARGET_DIR, name), { force: true });
  }
  await cp(join(BUILD_ROOT, 'hooks', 'save-ls.mjs'), join(TARGET_DIR, 'hooks', 'save-ls.mjs'), { force: true });
  await cp(join(BUILD_ROOT, 'sidecars', 'ls_sync', 'sidecar.json'), join(TARGET_DIR, 'sidecars', 'ls_sync', 'sidecar.json'), { force: true });
  await cp(join(BUILD_ROOT, 'sidecars', 'ls_sync', 'main.mjs'), join(TARGET_DIR, 'sidecars', 'ls_sync', 'main.mjs'), { force: true });
  await cp(join(BUILD_ROOT, 'assets', 'logo.svg'), join(TARGET_DIR, 'assets', 'logo.svg'), { force: true });
  await cp(join(BUILD_ROOT, 'dist', 'server.mjs'), join(TARGET_DIR, 'dist', 'server.mjs'), { force: true });
  await cp(join(BUILD_ROOT, 'dist', 'app.html'), join(TARGET_DIR, 'dist', 'app.html'), { force: true });
}

// Verify JSON manifests parse cleanly
JSON.parse(await readFile(join(TARGET_DIR, 'plugin.json'), 'utf8'));
JSON.parse(await readFile(join(TARGET_DIR, 'mcp_config.json'), 'utf8'));
JSON.parse(await readFile(join(TARGET_DIR, 'hooks.json'), 'utf8'));
JSON.parse(await readFile(join(TARGET_DIR, 'sidecars', 'ls_sync', 'sidecar.json'), 'utf8'));

if (!hasLiveLs) {
  console.log(`Installed Limit Pace plugin files to ${TARGET_DIR}`);
  console.log('Restart Antigravity (or refresh MCP servers) to activate the plugin.');
  process.exit(0);
}

// 2. Seed ls-conn.json so sidebar / side pane works immediately before next sidecar launch
const connTargets = [join(TARGET_DIR, '.runtime', 'ls-conn.json')];
const appDataDir =
  process.env.ANTIGRAVITY_APP_DATA_DIR || join(homedir(), '.gemini', 'antigravity');
for (const dataName of new Set(['limit-pace', basename(TARGET_DIR)])) {
  const appPluginData = join(appDataDir, 'plugin_data', dataName);
  if (existsSync(appPluginData)) {
    connTargets.push(join(appPluginData, 'ls-conn.json'));
  }
}

let prevConn = null;
for (const connFile of connTargets) {
  try {
    const parsed = JSON.parse(await readFile(connFile, 'utf8'));
    if (!prevConn || Number(parsed?.updatedAt || 0) >= Number(prevConn?.updatedAt || 0)) {
      prevConn = parsed;
    }
  } catch {
    // ignore missing file
  }
}
const seedConvId = process.env.ANTIGRAVITY_CONVERSATION_ID || prevConn?.conversationId || '';
const now = Date.now();
const seedPayload = JSON.stringify(
  {
    address,
    token,
    connUpdatedAt: now,
    ...(seedConvId ? { conversationId: seedConvId } : {}),
    ...(prevConn?.lastOpenConversationId
      ? {
          lastOpenConversationId: prevConn.lastOpenConversationId,
          lastOpenAt: prevConn.lastOpenAt || 0,
        }
      : {}),
    updatedAt: now,
  },
  null,
  2,
);

for (const connFile of connTargets) {
  const connTmp = `${connFile}.${process.pid}.${now}.tmp`;
  await writeFile(connTmp, seedPayload, 'utf8');
  await rename(connTmp, connFile);
}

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
let Client;
let StdioClientTransport;
try {
  ({ Client } = await import('@modelcontextprotocol/sdk/client/index.js'));
  ({ StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js'));
} catch {
  console.log(`Installed Limit Pace plugin files to ${TARGET_DIR} (skipped live smoke test: @modelcontextprotocol/sdk not installed).`);
  process.exit(0);
}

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
