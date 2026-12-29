// Builds dist/clearstream-<version>.zip containing only shippable extension files.
// Usage: node scripts/package.mjs

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
const VERSION = manifest.version;
const STAGE = path.join(ROOT, 'tests', '.cache', 'package');
const STAGE_APP = path.join(STAGE, 'app');
const DIST = path.join(ROOT, 'dist');
const ZIP = path.join(DIST, `clearstream-${VERSION}.zip`);

const INCLUDE = [
  'manifest.json',
  'background.js',
  'offscreen.html',
  'offscreen.js',
  'audio-engine.js',
  'auto-tuner.js',
  'click-guard-worklet.js',
  'residual-gate-worklet.js',
  'de-esser-worklet.js',
  'auto-leveler-worklet.js',
  'settings.js',
  'popup.html',
  'popup.css',
  'popup.js',
  'README.md',
  'LICENSE',
  'docs',
  'icons',
  'vendor',
];

function copy(rel) {
  const src = path.join(ROOT, rel);
  const dest = path.join(STAGE_APP, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(src, dest, { recursive: true });
}

fs.rmSync(STAGE, { recursive: true, force: true });
fs.mkdirSync(STAGE_APP, { recursive: true });
fs.mkdirSync(DIST, { recursive: true });

for (const rel of INCLUDE) {
  if (!fs.existsSync(path.join(ROOT, rel))) throw new Error(`Missing file for package: ${rel}`);
  copy(rel);
}

// Refuse to ship unexpected dev artifacts from vendor/.
for (const banned of ['fastenhancer_t.wasm', '.DS_Store', 'Thumbs.db']) {
  for (const root of ['icons', 'vendor']) {
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.name === banned) fs.rmSync(full, { recursive: true, force: true });
        else if (entry.isDirectory()) walk(full);
      }
    };
    walk(path.join(STAGE_APP, root));
  }
}

// Compress-Archive is available on every Windows machine; Linux/macOS fall back to `zip`.
try {
  fs.rmSync(ZIP, { force: true });
  if (process.platform === 'win32') {
    execFileSync('powershell.exe', ['-NoProfile', '-Command',
      "$ProgressPreference = 'SilentlyContinue'; Compress-Archive -Path (Join-Path $env:CS_STAGE '*') -DestinationPath $env:CS_ZIP -Force"],
      { env: { ...process.env, CS_STAGE: STAGE_APP, CS_ZIP: ZIP }, stdio: 'pipe' });
  } else {
    execFileSync('zip', ['-qr', ZIP, '.'], { cwd: STAGE_APP, stdio: 'pipe' });
  }
} catch (err) {
  throw new Error(`Could not create ${ZIP}: ${err.message}`);
}

// Verify the archive opens and has the manifest at its root.
const verify = path.join(STAGE, 'verify');
fs.rmSync(verify, { recursive: true, force: true });
fs.mkdirSync(verify, { recursive: true });
if (process.platform === 'win32') {
  execFileSync('powershell.exe', ['-NoProfile', '-Command',
    "$ProgressPreference = 'SilentlyContinue'; Expand-Archive -Path $env:CS_ZIP -DestinationPath $env:CS_VERIFY -Force"],
    { env: { ...process.env, CS_ZIP: ZIP, CS_VERIFY: verify }, stdio: 'pipe' });
} else {
  execFileSync('unzip', ['-q', ZIP, '-d', verify], { stdio: 'pipe' });
}
if (!fs.existsSync(path.join(verify, 'manifest.json'))) throw new Error('Packaged zip is missing manifest.json at root');

const bytes = fs.readFileSync(ZIP);
const sha = crypto.createHash('sha256').update(bytes).digest('hex');
const count = (function walk(dir) {
  let n = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) n += e.isDirectory() ? walk(path.join(dir, e.name)) : 1;
  return n;
})(STAGE_APP);

console.log(`packaged ${count} files → ${path.relative(ROOT, ZIP)} (${(bytes.length / 1024).toFixed(0)} KB)`);
console.log(`sha256 ${sha}`);
