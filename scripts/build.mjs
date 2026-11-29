import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(__dirname);
const DIST = join(ROOT, 'dist');

await mkdir(DIST, { recursive: true });

// 1. Bundle browser client into a single inline script for app.html
const clientResult = await esbuild.build({
  entryPoints: [join(ROOT, 'src', 'app-client.mjs')],
  bundle: true,
  write: false,
  format: 'iife',
  platform: 'browser',
  target: ['es2022'],
  minify: true,
});

const clientJs = clientResult.outputFiles[0].text;
const template = await readFile(join(ROOT, 'src', 'app-template.html'), 'utf8');
// Replace safely using a function so '$' sequences in minified code are not treated as replacement patterns!
const finalHtml = template.replace('/*__APP_BUNDLE__*/', () => clientJs);
await writeFile(join(DIST, 'app.html'), finalHtml, 'utf8');

// 2. Bundle MCP stdio server into a self-contained ESM file
await esbuild.build({
  entryPoints: [join(ROOT, 'src', 'server.mjs')],
  bundle: true,
  outfile: join(DIST, 'server.mjs'),
  format: 'esm',
  platform: 'node',
  target: ['node22'],
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
  },
});

console.log('Built dist/app.html and dist/server.mjs successfully.');
