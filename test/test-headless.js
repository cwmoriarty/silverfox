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
const JitHost = require('../core/jit-host.js');
const { FirefoxRuntimeWorker, startLocalContentServer } = require('./rubric/firefox-runtime-harness.js');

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

async function verifyLiveJitVirtualHost(firefoxBin) {
  // Package Silverfox itself into a temporary .xpi and exercise jit/jit-runner.html + postMessage storage RPC in real Firefox
  const hostZip = new JSZip();
  const includePaths = [
    'manifest.json',
    'background.js',
    'content.js',
    'content.css',
    'lib/jszip.min.js',
    'core/fast-zip.js',
    'core/silverfox-shim.js',
    'core/crx-parser.js',
    'core/extension-recipes.js',
    'core/compatibility-engine.js',
    'core/translator.js',
    'core/jit-host.js',
    'popup/popup.html',
    'popup/popup.css',
    'popup/popup.js',
    'loader/loader.html',
    'loader/loader.css',
    'loader/loader.js',
    'jit/jit-runner.html',
    'jit/jit-runner.css',
    'jit/jit-runner.js',
    'jit/jit-frame.html',
    'jit/jit-frame.js',
    'icons/icon-16.png',
    'icons/icon-32.png',
    'icons/icon-48.png',
    'icons/icon-64.png',
    'icons/icon-128.png'
  ];
  for (const rel of includePaths) {
    hostZip.file(rel, fs.readFileSync(path.join(rootDir, rel)));
  }

  const snapSafeTmpBase = path.join(os.homedir(), '.cache');
  fs.mkdirSync(snapSafeTmpBase, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(snapSafeTmpBase, 'silverfox-jit-e2e-'));
  const hostXpiPath = path.join(tmpDir, 'silverfox-host.xpi');
  fs.writeFileSync(hostXpiPath, await hostZip.generateAsync({ type: 'nodebuffer' }));

  // Build a synthetic Chrome MV3 virtual bundle exercising UI rendering + live content script + storage RPC
  const virtId = 'eimadpbcbfnmbkopoojfekhnkhdbieeh';
  const virtSrc = new JSZip();
  virtSrc.file('manifest.json', JSON.stringify({
    manifest_version: 3,
    name: '__MSG_title__',
    default_locale: 'en',
    version: '1.5.0',
    action: { default_popup: 'popup.html' },
    content_scripts: [
      {
        matches: ['<all_urls>'],
        run_at: 'document_end',
        css: ['inject.css'],
        js: ['content.js']
      }
    ]
  }));
  virtSrc.file('_locales/en/messages.json', JSON.stringify({
    title: { message: 'JIT Live Test' },
    hello: { message: 'Hello JIT' }
  }));
  virtSrc.file('popup.html', '<!DOCTYPE html><html><head><link rel="stylesheet" href="popup.css"></head><body><div id="jit-out">__MSG_hello__</div></body></html>');
  virtSrc.file('popup.css', '#jit-out { font-weight: 700; }');
  virtSrc.file('inject.css', 'body { border-top: 4px solid rgb(45, 106, 79); }');
  virtSrc.file('content.js', [
    '(async () => {',
    '  await chrome.storage.local.set({ roundtrip: "ok-from-userscript" });',
    '  const got = await chrome.storage.local.get("roundtrip");',
    '  document.documentElement.setAttribute("data-sf-jit-live", chrome.i18n.getMessage("hello") + ":" + got.roundtrip);',
    '})();'
  ].join('\n'));
  const virtTrans = await Translator.translateExtension(virtSrc, virtId);
  const virtBundle = await JitHost.extractVirtualBundle(
    await JSZip.loadAsync(virtTrans.output),
    virtTrans.translatedManifest,
    virtId,
    { name: virtTrans.name }
  );

  const srv = await startLocalContentServer();
  const worker = new FirefoxRuntimeWorker(firefoxBin, 0, srv.url);
  try {
    await worker.start();
    await worker.client.send('Marionette:SetContext', { value: 'chrome' });

    await worker.client.send('WebDriver:ExecuteAsyncScript', {
      script: `
        const [xpiPath, done] = arguments;
        (async () => {
          const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
          const { ExtensionPermissions } = ChromeUtils.importESModule("resource://gre/modules/ExtensionPermissions.sys.mjs");
          const { FileUtils } = ChromeUtils.importESModule("resource://gre/modules/FileUtils.sys.mjs");
          const sleep = (ms) => new Promise(r => setTimeout(r, ms));
          await ExtensionPermissions.add("silverfox@cwmoriarty.github.com", {
            permissions: ["userScripts"],
            origins: ["<all_urls>"]
          });
          const addon = await AddonManager.installTemporaryAddon(new FileUtils.File(xpiPath));
          const policy = WebExtensionPolicy.getByID(addon.id);
          if (policy && policy.readyPromise) await policy.readyPromise;
          const uuid = policy.mozExtensionHostname;
          const win = Services.wm.getMostRecentWindow("navigator:browser");
          const tab = win.gBrowser.addTrustedTab("moz-extension://" + uuid + "/jit/jit-runner.html");
          win.gBrowser.selectedTab = tab;
          await sleep(400);
          done({ addonId: addon.id, uuid });
        })();
      `,
      args: [hostXpiPath]
    }, 15000);

    const handlesRaw = await worker.client.send('WebDriver:GetWindowHandles', {});
    const handles = Array.isArray(handlesRaw) ? handlesRaw : handlesRaw.value;
    const baseHandle = handles[0];
    const jitHandle = handles[handles.length - 1];
    await worker.client.send('WebDriver:SwitchToWindow', { handle: jitHandle, name: jitHandle, focus: true });
    await worker.client.send('Marionette:SetContext', { value: 'content' });

    const syncResult = await worker.client.send('WebDriver:ExecuteAsyncScript', {
      script: `
        const [bundle, virtId, done] = arguments;
        browser.storage.local.set({ jitVirtualExtensions: { [virtId]: bundle } })
          .then(() => browser.runtime.sendMessage({ action: "syncJitScripts" }))
          .then((syncRes) => {
            location.href = browser.runtime.getURL("jit/jit-runner.html?id=" + virtId);
            done(syncRes);
          });
      `,
      args: [virtBundle, virtId]
    }, 10000);

    // 1. Verify sandboxed CSP-clean JIT surface viewer mounted localized popup DOM with opaque origin isolation
    let mountCheck = { text: '', opaque: false };
    for (let i = 0; i < 15; i++) {
      await new Promise(r => setTimeout(r, 150));
      const checkRaw = await worker.client.send('WebDriver:ExecuteScript', {
        script: `
          const frame = document.getElementById("jit-sandbox");
          let doc = null;
          try { doc = frame && frame.contentDocument; } catch (_) { doc = null; }
          return {
            text: (frame && frame.dataset && frame.dataset.sfJitMountedText) || "",
            opaque: doc === null
          };
        `,
        args: []
      });
      mountCheck = (checkRaw && checkRaw.value !== undefined) ? checkRaw.value : checkRaw;
      if (mountCheck && mountCheck.text === 'Hello JIT' && mountCheck.opaque) break;
    }
    if (!mountCheck || mountCheck.text !== 'Hello JIT' || !mountCheck.opaque) {
      throw new Error(`JIT Virtual Host sandbox verification failed: ${JSON.stringify(mountCheck)}`);
    }

    // 2. Verify live virtual content script + onUserScriptMessage storage RPC + CSS injection on HTTP test page!
    await worker.client.send('WebDriver:SwitchToWindow', { handle: baseHandle, name: baseHandle, focus: true });
    await worker.client.send('Marionette:SetContext', { value: 'content' });
    await worker.client.send('WebDriver:Navigate', { url: srv.url });

    let liveAttr = '';
    for (let i = 0; i < 15; i++) {
      await new Promise(r => setTimeout(r, 150));
      const attrRaw = await worker.client.send('WebDriver:ExecuteScript', {
        script: 'return document.documentElement.getAttribute("data-sf-jit-live") || "";',
        args: []
      });
      liveAttr = (attrRaw && attrRaw.value !== undefined) ? attrRaw.value : attrRaw;
      if (liveAttr === 'Hello JIT:ok-from-userscript') break;
    }
    if (liveAttr !== 'Hello JIT:ok-from-userscript') {
      throw new Error(`JIT Virtual Host userScript + storage RPC failed on live HTTP page, got: "${liveAttr}", syncResult=${JSON.stringify(syncResult)}`);
    }

    console.log('  [PASS] Silverfox JIT Virtual Host: CSP-clean UI viewer, userScripts JS, CSS injection, & storage RPC verified in headless Firefox.');
  } finally {
    await worker.stop();
    srv.server.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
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

  await verifyLiveJitVirtualHost(firefoxBin);

  console.log('[SUCCESS] All headless integration tests passed.');
}

main().catch((err) => {
  console.error('[FAIL]', err.message || err);
  process.exit(1);
});
