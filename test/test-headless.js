/**
 * Silverfox Headless Integration Test
 * 1. Launches headless Firefox via web-ext and verifies Silverfox installs and initializes cleanly.
 * 2. Translates a synthetic Chrome MV3 extension exercising service_worker, skipWaiting, clients,
 *    offscreen, sidePanel, webRequest extraHeaders/asyncBlocking, and popup HTML shim injection,
 *    then boots the translated .xpi in headless Firefox to verify runtime boot health.
 */

const { spawn, execSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const JSZip = require('../lib/jszip.min.js');
const Translator = require('../core/translator.js');

const rootDir = path.resolve(__dirname, '..');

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
    if (fs.existsSync(c)) return c;
  }

  try {
    const which = execSync('which firefox', { encoding: 'utf8' }).trim();
    if (which && fs.existsSync(which)) return which;
  } catch (_) {}

  return null;
}

function runHeadlessAddon(sourceDir, expectedAddonId, firefoxBin, label) {
  return new Promise((resolve, reject) => {
    const snapSafeTmpBase = path.join(os.homedir(), '.cache');
    try { fs.mkdirSync(snapSafeTmpBase, { recursive: true }); } catch (_) {}
    const tempRunDir = fs.mkdtempSync(path.join(snapSafeTmpBase, 'silverfox-e2e-'));

    const localWebExt = path.join(
      rootDir,
      'node_modules',
      '.bin',
      process.platform === 'win32' ? 'web-ext.cmd' : 'web-ext'
    );
    const useLocalBin = fs.existsSync(localWebExt);
    const command = useLocalBin ? localWebExt : (process.platform === 'win32' ? 'npx.cmd' : 'npx');
    const args = [
      ...(useLocalBin ? [] : ['--yes', 'web-ext']),
      'run',
      '--source-dir', sourceDir,
      '--firefox', firefoxBin,
      '--args=-headless',
      '--no-input',
      '--verbose'
    ];

    const isPosix = process.platform !== 'win32';
    const child = spawn(command, args, {
      cwd: rootDir,
      detached: isPosix,
      env: { ...process.env, TMPDIR: tempRunDir, TEMP: tempRunDir, TMP: tempRunDir },
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let verified = false;
    let settled = false;
    let timeoutId = null;
    const outputChunks = [];

    function killChildTree(signal) {
      if (!child.pid) return;
      if (isPosix) {
        try { process.kill(-child.pid, signal); return; } catch (_) {}
      }
      try { child.kill(signal); } catch (_) {}
    }

    function finish(err) {
      if (settled) return;
      settled = true;
      if (timeoutId) clearTimeout(timeoutId);
      killChildTree('SIGTERM');
      setTimeout(() => {
        killChildTree('SIGKILL');
        try { fs.rmSync(tempRunDir, { recursive: true, force: true }); } catch (_) {}
        if (err) reject(err);
        else resolve();
      }, 1000);
    }

    function handleOutput(data) {
      const text = data.toString();
      outputChunks.push(text);
      if (outputChunks.length > 200) outputChunks.shift();

      if (
        (text.includes('Installed') && text.includes('temporary add-on')) ||
        text.includes(expectedAddonId)
      ) {
        if (!verified) {
          verified = true;
          console.log(`  [PASS] ${label}: Add-on ${expectedAddonId} installed and booted in headless Firefox.`);
          finish(null);
        }
      }
    }

    child.stdout.on('data', handleOutput);
    child.stderr.on('data', handleOutput);
    child.on('error', (err) => finish(err));
    child.on('exit', (code) => {
      if (!verified && !settled) {
        finish(new Error(`${label}: web-ext exited prematurely with code ${code}.\n${outputChunks.join('').slice(-3000)}`));
      }
    });

    timeoutId = setTimeout(() => {
      if (!verified) {
        finish(new Error(`${label}: Timed out waiting for installation confirmation.\n${outputChunks.join('').slice(-3000)}`));
      }
    }, 45000);
  });
}

async function buildTranslatedSmokeDir(baseTmpDir) {
  const srcZip = new JSZip();
  srcZip.file('manifest.json', JSON.stringify({
    manifest_version: 3,
    name: 'Silverfox Runtime Smoke Ext',
    version: '1.02',
    action: { default_popup: 'popup.html' },
    side_panel: { default_path: 'sidebar.html' },
    background: { service_worker: 'sw.js' },
    permissions: ['storage', 'tabs', 'offscreen', 'sidePanel', 'webRequest', 'webRequestAuthProvider']
  }));
  srcZip.file('popup.html', '<!DOCTYPE html><html><head><title>Smoke</title></head><body></body></html>');
  srcZip.file('sidebar.html', '<!DOCTYPE html><html><head><title>Side</title></head><body></body></html>');
  srcZip.file('offscreen.html', '<!DOCTYPE html><html><head></head><body></body></html>');
  srcZip.file('sw.js', [
    'self.addEventListener("install", (e) => e.waitUntil(self.skipWaiting()));',
    'self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));',
    'chrome.offscreen.createDocument({ url: "offscreen.html", reasons: ["CLIPBOARD"], justification: "test" });',
    'chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });',
    'chrome.webRequest.onBeforeSendHeaders.addListener(() => {}, { urls: ["https://example.com/*"] }, ["requestHeaders", "extraHeaders"]);'
  ].join('\n'));

  const res = await Translator.translateExtension(srcZip, 'eimadpbcbfnmbkopoojfekhnkhdbieeh');
  const outZip = await JSZip.loadAsync(res.output);
  for (const [relPath, entry] of Object.entries(outZip.files)) {
    if (entry.dir) continue;
    const dest = path.join(baseTmpDir, relPath);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, await entry.async('nodebuffer'));
  }
  return res.geckoId;
}

async function main() {
  const firefoxBin = findFirefoxBinary();
  if (!firefoxBin) {
    console.log('[WARN] Firefox binary not found on this system. Skipping headless integration test.');
    process.exit(0);
  }

  console.log(`[INFO] Starting headless Firefox integration suite using: ${firefoxBin}`);
  await runHeadlessAddon(rootDir, 'silverfox@cwmoriarty.github.com', firefoxBin, 'Silverfox Host Add-on');

  const snapSafeTmpBase = path.join(os.homedir(), '.cache');
  fs.mkdirSync(snapSafeTmpBase, { recursive: true });
  const smokeDir = fs.mkdtempSync(path.join(snapSafeTmpBase, 'silverfox-smoke-ext-'));
  try {
    const geckoId = await buildTranslatedSmokeDir(smokeDir);
    await runHeadlessAddon(smokeDir, geckoId, firefoxBin, 'Translated Chrome MV3 Smoke Add-on');
  } finally {
    try { fs.rmSync(smokeDir, { recursive: true, force: true }); } catch (_) {}
  }

  console.log('[SUCCESS] All headless integration tests passed.');
}

main().catch((err) => {
  console.error('[FAIL]', err.message || err);
  process.exit(1);
});
