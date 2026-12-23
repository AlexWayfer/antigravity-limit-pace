import { spawnSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(__dirname);
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;

function fail(message) {
  console.error(`Error: ${message}`);
  process.exit(1);
}

function run(cmd, args, { capture = false, allowFail = false } = {}) {
  const res = spawnSync(cmd, args, {
    cwd: ROOT,
    encoding: 'utf8',
    shell: process.platform === 'win32' && cmd === 'npm',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  });
  if (res.status !== 0 && !allowFail) {
    if (capture && res.stderr) console.error(res.stderr.trim());
    fail(`Command failed: ${cmd} ${args.join(' ')}`);
  }
  return res;
}

function resolveVersion(current, input) {
  const match = SEMVER_RE.exec(current);
  if (!match) fail(`Current version in plugin.json is not valid semver: ${current}`);
  const [, major, minor, patch] = match.map(Number);

  if (input === 'major') return `${major + 1}.0.0`;
  if (input === 'minor') return `${major}.${minor + 1}.0`;
  if (input === 'patch') return `${major}.${minor}.${patch + 1}`;

  const cleaned = input.replace(/^v/, '');
  if (!SEMVER_RE.test(cleaned)) {
    fail(`Invalid version "${input}". Expected X.Y.Z, patch, minor, or major.`);
  }
  return cleaned;
}

async function updateJsonVersion(relPath, nextVersion, updater) {
  const fullPath = join(ROOT, relPath);
  const raw = await readFile(fullPath, 'utf8');
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const data = JSON.parse(raw);
  updater(data, nextVersion);
  const formatted = JSON.stringify(data, null, 2).replace(/\n/g, eol) + eol;
  await writeFile(fullPath, formatted, 'utf8');
}

const rawArgs = process.argv.slice(2);
const shouldPush = rawArgs.includes('--push');
const versionArg = rawArgs.find((a) => !a.startsWith('--'));

if (!versionArg) {
  console.log('Usage: node scripts/release.mjs <X.Y.Z|patch|minor|major> [--push]');
  process.exit(1);
}

const status = run('git', ['status', '--porcelain'], { capture: true }).stdout.trim();
if (status) {
  fail(`Working tree is not clean. Commit or stash changes first:\n${status}`);
}

const pluginJson = JSON.parse(await readFile(join(ROOT, 'plugin.json'), 'utf8'));
const nextVersion = resolveVersion(pluginJson.version, versionArg);
const tagName = `v${nextVersion}`;

if (nextVersion === pluginJson.version) {
  fail(`Version is already ${nextVersion}`);
}

const existingTag = run('git', ['rev-parse', '-q', '--verify', `refs/tags/${tagName}`], {
  capture: true,
  allowFail: true,
});
if (existingTag.status === 0) {
  fail(`Tag ${tagName} already exists`);
}

console.log(`Releasing ${pluginJson.version} -> ${nextVersion} (${tagName})...`);

await updateJsonVersion('plugin.json', nextVersion, (d, v) => {
  d.version = v;
});
await updateJsonVersion('package.json', nextVersion, (d, v) => {
  d.version = v;
});
await updateJsonVersion('package-lock.json', nextVersion, (d, v) => {
  d.version = v;
  if (d.packages && d.packages['']) {
    d.packages[''].version = v;
  }
});

run('npm', ['run', 'build']);
run('npm', ['test']);

run('git', ['add', 'plugin.json', 'package.json', 'package-lock.json']);
run('git', ['add', '-u', '--', 'dist', 'hooks', 'sidecars']);
run('git', ['commit', '-m', `chore: release ${tagName}`]);
run('git', ['tag', '-a', tagName, '-m', tagName]);

if (shouldPush) {
  run('git', ['push', 'origin', 'HEAD', tagName]);
}

console.log(`\nRelease ${tagName} created locally${shouldPush ? ' and pushed' : ''}.`);
if (!shouldPush) {
  console.log(`Push:    git push origin HEAD ${tagName}`);
}
console.log(`Publish: gh release create ${tagName} --title "${tagName}" --generate-notes`);
