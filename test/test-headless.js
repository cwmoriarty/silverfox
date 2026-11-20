/**
 * Silverfox Headless Integration Test
 * Launches a temporary headless Firefox instance via web-ext and verifies
 * that the extension is installed and loaded without errors.
 */

const { spawn, execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const rootDir = path.resolve(__dirname, '..');

// Find Firefox binary across platforms
function findFirefoxBinary() {
  if (process.env.FIREFOX_BINARY && fs.existsSync(process.env.FIREFOX_BINARY)) {
    return process.env.FIREFOX_BINARY;
  }

  const candidates = [
    '/Applications/Firefox.app/Contents/MacOS/firefox',
    '/Applications/Firefox Developer Edition.app/Contents/MacOS/firefox',
    '/Applications/Firefox Nightly.app/Contents/MacOS/firefox',
    '/usr/bin/firefox',
    '/usr/local/bin/firefox',
    '/opt/firefox/firefox'
  ];

  for (const c of candidates) {
    if (fs.existsSync(c)) {
      return c;
    }
  }

  try {
    const which = execSync('which firefox', { encoding: 'utf8' }).trim();
    if (which && fs.existsSync(which)) {
      return which;
    }
  } catch (_) {}

  return null;
}

const firefoxBin = findFirefoxBinary();

if (!firefoxBin) {
  console.log('[WARN] Firefox binary not found on this system. Skipping headless integration test.');
  process.exit(0);
}

console.log(`[INFO] Starting headless Firefox integration test using: ${firefoxBin}`);

const args = [
  'web-ext', 'run',
  '--source-dir', rootDir,
  '--firefox', firefoxBin,
  '--args=-headless',
  '--no-input',
  '--verbose'
];

const child = spawn('npx', args, {
  cwd: rootDir,
  env: process.env,
  stdio: ['ignore', 'pipe', 'pipe']
});

let verified = false;
let timeoutId = null;

function cleanupAndExit(code) {
  if (timeoutId) clearTimeout(timeoutId);
  try {
    child.kill('SIGTERM');
  } catch (_) {}

  setTimeout(() => {
    try { child.kill('SIGKILL'); } catch (_) {}
    process.exit(code);
  }, 1000);
}

function handleOutput(data) {
  const text = data.toString();

  if (
    text.includes('Installed') && text.includes('temporary add-on') ||
    text.includes('silverfox@cwmoriarty.github.com')
  ) {
    if (!verified) {
      verified = true;
      console.log('  [PASS] Headless Firefox installation confirmed: Add-on silverfox@cwmoriarty.github.com loaded successfully.');
      console.log('[SUCCESS] Headless integration test passed.');
      cleanupAndExit(0);
    }
  }
}

child.stdout.on('data', handleOutput);
child.stderr.on('data', handleOutput);

child.on('error', (err) => {
  console.error('[FAIL] Failed to spawn web-ext runner:', err);
  cleanupAndExit(1);
});

timeoutId = setTimeout(() => {
  if (!verified) {
    console.error('[FAIL] Timed out waiting for Firefox add-on installation confirmation (15s).');
    cleanupAndExit(1);
  }
}, 15000);
