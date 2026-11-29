import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pluginRoot = process.env.PLUGIN_ROOT || dirname(__dirname);
const address = process.env.ANTIGRAVITY_LS_ADDRESS;
const token = process.env.ANTIGRAVITY_CSRF_TOKEN;

function writeConnIfChanged(targetPath) {
  try {
    try {
      const prev = JSON.parse(readFileSync(targetPath, 'utf8'));
      if (prev?.address === address && prev?.token === token) return;
    } catch {
      // file missing or unreadable — proceed to write
    }
    mkdirSync(dirname(targetPath), { recursive: true });
    const tmp = `${targetPath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ address, token, updatedAt: Date.now() }), 'utf8');
    renameSync(tmp, targetPath);
  } catch {
    // non-fatal
  }
}

if (address && token) {
  writeConnIfChanged(join(pluginRoot, '.runtime', 'ls-conn.json'));
  if (process.env.PLUGIN_DATA) {
    writeConnIfChanged(join(process.env.PLUGIN_DATA, 'ls-conn.json'));
  }
}

process.stdout.write('{}\n');
