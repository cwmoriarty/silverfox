/**
 * Live Headless Firefox Runtime Harness (Marionette v3)
 *
 * Boots isolated headless Firefox worker instances and exercises converted .xpi packages
 * inside real Gecko WebExtensions runtime:
 *   1. AddonManager.installTemporaryAddon() installation & activation
 *   2. WebExtensionPolicy background page / MV3 worker boot & error capture
 *   3. Popup / sidebar / options / newtab HTML rendering & DOM element inspection
 *   4. Content script injection & execution against a live HTTP test page
 */

'use strict';

const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { execSync, spawn } = require('child_process');

function findFirefoxBinary(explicitPath = null) {
  if (explicitPath && fs.existsSync(explicitPath)) return explicitPath;
  if (process.env.FIREFOX_BINARY && fs.existsSync(process.env.FIREFOX_BINARY)) {
    return process.env.FIREFOX_BINARY;
  }

  const staticCandidates = [
    '/Applications/Firefox.app/Contents/MacOS/firefox',
    '/Applications/Firefox Developer Edition.app/Contents/MacOS/firefox',
    '/Applications/Firefox Nightly.app/Contents/MacOS/firefox',
    '/usr/bin/firefox',
    '/usr/local/bin/firefox',
    '/opt/firefox/firefox'
  ];
  for (const c of staticCandidates) {
    if (fs.existsSync(c)) return c;
  }

  // Search ~/.cache/puppeteer if installed via @puppeteer/browsers
  const puppeteerCache = path.join(os.homedir(), '.cache', 'puppeteer', 'firefox');
  const walkForFirefox = (dir) => {
    if (!fs.existsSync(dir)) return null;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name.endsWith('.app')) {
          const macBin = path.join(full, 'Contents', 'MacOS', 'firefox');
          if (fs.existsSync(macBin)) return macBin;
        }
        const sub = walkForFirefox(full);
        if (sub) return sub;
      } else if (ent.name === 'firefox' && (fs.statSync(full).mode & 0o111)) {
        return full;
      }
    }
    return null;
  };
  const cached = walkForFirefox(puppeteerCache);
  if (cached) return cached;

  try {
    const which = execSync('which firefox', { encoding: 'utf8' }).trim();
    if (which && fs.existsSync(which)) return which;
  } catch (_) {}

  return null;
}

class MarionetteClient {
  constructor(port) {
    this.port = port;
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.nextId = 1;
    this.pending = new Map();
    this.handshakeDone = false;
    this.onHandshake = null;
  }

  connect(timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const overallTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.close();
        reject(new Error(`Marionette handshake timeout (${this.port})`));
      }, timeoutMs);

      const finishOk = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(overallTimer);
        resolve(val);
      };
      const finishErr = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(overallTimer);
        reject(err);
      };

      const deadline = Date.now() + timeoutMs;
      const attempt = () => {
        if (settled) return;
        const sock = net.createConnection({ host: '127.0.0.1', port: this.port });
        let connected = false;

        sock.on('connect', () => {
          connected = true;
          this.socket = sock;
          this.onHandshake = finishOk;
        });

        sock.on('data', (chunk) => this._onData(chunk));

        sock.on('error', (err) => {
          if (!connected) {
            sock.destroy();
            if (!settled && Date.now() < deadline) {
              setTimeout(attempt, 200);
            } else {
              finishErr(new Error(`Marionette connect timeout (${this.port}): ${err.message}`));
            }
          } else {
            for (const { reject: rej, timer } of this.pending.values()) {
              clearTimeout(timer);
              rej(err);
            }
            this.pending.clear();
          }
        });

        sock.on('close', () => {
          if (connected && !this.handshakeDone && !settled) {
            sock.destroy();
            if (Date.now() < deadline) {
              setTimeout(attempt, 200);
            } else {
              finishErr(new Error(`Marionette closed before handshake (${this.port})`));
            }
            return;
          }
          for (const { reject: rej, timer } of this.pending.values()) {
            clearTimeout(timer);
            rej(new Error('Marionette socket closed'));
          }
          this.pending.clear();
        });
      };
      attempt();
    });
  }

  _onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (true) {
      const colonIdx = this.buffer.indexOf(0x3A);
      if (colonIdx === -1) return;
      const byteLen = parseInt(this.buffer.slice(0, colonIdx).toString('ascii'), 10);
      if (Number.isNaN(byteLen)) {
        this.buffer = Buffer.alloc(0);
        return;
      }
      const frameEnd = colonIdx + 1 + byteLen;
      if (this.buffer.length < frameEnd) return;

      const jsonStr = this.buffer.slice(colonIdx + 1, frameEnd).toString('utf8');
      this.buffer = this.buffer.slice(frameEnd);

      let msg;
      try {
        msg = JSON.parse(jsonStr);
      } catch (_) {
        continue;
      }

      if (!this.handshakeDone && msg && msg.applicationType === 'gecko') {
        this.handshakeDone = true;
        if (this.onHandshake) {
          const fn = this.onHandshake;
          this.onHandshake = null;
          fn(msg);
        }
        continue;
      }

      if (Array.isArray(msg) && msg[0] === 1) {
        const [, id, err, result] = msg;
        const entry = this.pending.get(id);
        if (entry) {
          this.pending.delete(id);
          clearTimeout(entry.timer);
          if (err) {
            entry.reject(new Error(`${err.error || 'MarionetteError'}: ${err.message || JSON.stringify(err)}`));
          } else {
            entry.resolve(result);
          }
        }
      }
    }
  }

  send(command, params = {}, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      if (!this.socket || this.socket.destroyed) {
        return reject(new Error('Marionette socket disconnected'));
      }
      const id = this.nextId++;
      const payload = JSON.stringify([0, id, command, params]);
      const byteLen = Buffer.byteLength(payload, 'utf8');
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Marionette timeout on ${command}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.write(`${byteLen}:${payload}`);
    });
  }

  close() {
    try {
      if (this.socket) this.socket.destroy();
    } catch (_) {}
  }
}

function allocateFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

class FirefoxRuntimeWorker {
  constructor(firefoxBin, port, testPageUrl) {
    this.firefoxBin = firefoxBin;
    this.port = port;
    this.testPageUrl = testPageUrl;
    this.profileDir = null;
    this.proc = null;
    this.client = null;
    this.firefoxVersion = null;
    this.runsSinceRestart = 0;
  }

  async start() {
    await this.stop();
    this.port = await allocateFreePort();
    const snapSafeBase = path.join(os.homedir(), '.cache');
    try { fs.mkdirSync(snapSafeBase, { recursive: true }); } catch (_) {}
    this.profileDir = fs.mkdtempSync(path.join(snapSafeBase, `sf-rubric-fx-${this.port}-`));

    const userPrefs = [
      `user_pref("marionette.port", ${this.port});`,
      `user_pref("marionette.defaultPrefs.port", ${this.port});`,
      'user_pref("xpinstall.signatures.required", false);',
      'user_pref("extensions.experiments.enabled", true);',
      'user_pref("extensions.autoDisableScopes", 0);',
      'user_pref("browser.shell.checkDefaultBrowser", false);',
      'user_pref("browser.startup.homepage", "about:blank");',
      'user_pref("browser.startup.page", 0);',
      'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
      'user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);',
      'user_pref("browser.tabs.warnOnClose", false);',
      'user_pref("dom.disable_open_during_load", false);',
      'user_pref("extensions.getAddons.cache.enabled", false);',
      'user_pref("network.http.connection-timeout", 2);',
      'user_pref("network.proxy.type", 1);',
      'user_pref("network.proxy.http", "127.0.0.1");',
      'user_pref("network.proxy.http_port", 1);',
      'user_pref("network.proxy.ssl", "127.0.0.1");',
      'user_pref("network.proxy.ssl_port", 1);',
      'user_pref("network.proxy.no_proxies_on", "localhost, 127.0.0.1");'
    ].join('\n');
    fs.writeFileSync(path.join(this.profileDir, 'user.js'), userPrefs);

    const isPosix = process.platform !== 'win32';
    const initialUrl = (this.testPageUrl && /^https?:\/\/127\.0\.0\.1\b/.test(this.testPageUrl))
      ? this.testPageUrl
      : 'about:blank';
    this.proc = spawn(this.firefoxBin, [
      '-headless',
      '-marionette',
      '-no-remote',
      '-profile',
      this.profileDir,
      initialUrl
    ], {
      detached: isPosix,
      env: {
        ...process.env,
        MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1'
      },
      stdio: ['ignore', 'ignore', 'ignore']
    });

    this.client = new MarionetteClient(this.port);
    await this.client.connect(15000);
    const session = await this.client.send('WebDriver:NewSession', { capabilities: {} });
    this.firefoxVersion = session?.capabilities?.browserVersion || session?.value?.capabilities?.browserVersion || 'unknown';
    await this.client.send('WebDriver:SetTimeouts', { script: 12000, pageLoad: 6000 });
    this.runsSinceRestart = 0;
  }

  async stop() {
    if (this.client) {
      this.client.close();
      this.client = null;
    }
    if (this.proc) {
      const pid = this.proc.pid;
      if (pid && process.platform !== 'win32') {
        try { process.kill(-pid, 'SIGKILL'); } catch (_) {}
      }
      try { this.proc.kill('SIGKILL'); } catch (_) {}
      this.proc = null;
      await new Promise(r => setTimeout(r, 100));
    }
    if (this.profileDir) {
      try { fs.rmSync(this.profileDir, { recursive: true, force: true }); } catch (_) {}
      this.profileDir = null;
    }
  }

  async testXpi(xpiPath, uiCandidateRelPath, hasBroadContentScript, fallbackUiRelPath = null) {
    // Periodically recycle Firefox every 40 extensions to keep memory flat across 1,000 runs
    if (!this.client || !this.proc || this.proc.exitCode !== null || this.runsSinceRestart >= 40) {
      await this.start();
    }
    this.runsSinceRestart++;

    let baseHandle = null;
    try {
      const hRaw = await this.client.send('WebDriver:GetWindowHandles', {});
      const handles = Array.isArray(hRaw) ? hRaw : (hRaw?.value || []);
      if (handles.length > 0) {
        baseHandle = handles[0];
        await this.client.send('WebDriver:SwitchToWindow', { handle: baseHandle, name: baseHandle, focus: true });
      }
    } catch (_) {}

    await this.client.send('Marionette:SetContext', { value: 'chrome' });

    const phaseAScript = `
      const [xpiPath, uiRelPath, done] = arguments;
      (async () => {
        const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
        const { FileUtils } = ChromeUtils.importESModule("resource://gre/modules/FileUtils.sys.mjs");
        const sleep = (ms) => new Promise(r => setTimeout(r, ms));
        const win = Services.wm.getMostRecentWindow("navigator:browser");
        const gBrowser = win && win.gBrowser;
        const baseTab = gBrowser ? gBrowser.tabs[0] : null;
        if (gBrowser && baseTab) gBrowser.selectedTab = baseTab;

        Services.console.reset();

        let addon = null;
        try {
          addon = await AddonManager.installTemporaryAddon(new FileUtils.File(xpiPath));
        } catch (installErr) {
          return done({
            installed: false,
            installError: String(installErr && installErr.message || installErr)
          });
        }

        const addonId = addon.id;
        let uuid = null;
        let bgReady = false;
        let bgReadyError = null;
        try {
          const policy = WebExtensionPolicy.getByID(addonId);
          if (policy) {
            if (policy.readyPromise) await policy.readyPromise;
            uuid = policy.mozExtensionHostname;
            bgReady = true;
          }
        } catch (e) {
          bgReadyError = String(e && e.message || e);
        }

        // Allow background scripts / MV3 event page & onInstalled handlers to execute
        await sleep(260);

        let onboardingTabsOpened = 0;
        if (gBrowser) {
          for (const t of [...gBrowser.tabs]) {
            if (t !== baseTab) {
              onboardingTabsOpened++;
              try { gBrowser.removeTab(t); } catch (_) {}
            }
          }
          if (baseTab) gBrowser.selectedTab = baseTab;
        }

        const collectExtErrors = () => {
          const msgs = Services.console.getMessageArray() || [];
          const out = [];
          for (const m of msgs) {
            try {
              const qi = m.QueryInterface(Ci.nsIScriptError);
              if ((qi.flags & Ci.nsIScriptError.errorFlag) === 0) continue;
              const src = String(qi.sourceName || "");
              const msgTxt = String(qi.errorMessage || m.message || "");
              const matchesUuid = uuid && (src.includes(uuid) || msgTxt.includes(uuid));
              const matchesId = src.includes(addonId) || msgTxt.includes(addonId);
              if (!matchesUuid && !matchesId) continue;
              if (/NetworkError|Failed to fetch|Load failed|NS_ERROR_|XMLHttpRequest|WebSocket|net::ERR|Connection refused|proxy/i.test(msgTxt)) continue;
              out.push({
                message: msgTxt.slice(0, 220),
                source: uuid ? src.replace("moz-extension://" + uuid + "/", "") : src,
                line: qi.lineNumber || 0
              });
            } catch (_) {}
          }
          return out;
        };

        const bgErrors = collectExtErrors();
        Services.console.reset();

        let uiUrl = null;
        let uiSelfClosed = false;
        if (uuid && uiRelPath && gBrowser) {
          uiUrl = "moz-extension://" + uuid + "/" + uiRelPath.replace(/^\\/+/, "");
          // Keep baseTab (HTTP test page) active while popup initializes so tabs.query({active:true}) sees a web page
          const uiTab = gBrowser.addTrustedTab(uiUrl);
          for (let i = 0; i < 16; i++) {
            await sleep(50);
            if (!uiTab.parentNode || uiTab.closing) break;
            try {
              if (!uiTab.linkedBrowser.webProgress.isLoadingDocument) break;
            } catch (_) {}
          }
          await sleep(250);
          uiSelfClosed = !uiTab.parentNode || Boolean(uiTab.closing);
          if (!uiSelfClosed) {
            gBrowser.selectedTab = uiTab;
            await sleep(80);
            uiSelfClosed = !uiTab.parentNode || Boolean(uiTab.closing);
          }
        }

        return done({
          installed: true,
          addonId,
          isActive: Boolean(addon.isActive),
          uuid,
          bgReady,
          bgReadyError,
          onboardingTabsOpened,
          bgErrors,
          uiUrl,
          uiSelfClosed
        });
      })().catch(err => done({ installed: false, installError: "HARNESS_ERR: " + String(err && err.message || err) }));
    `;

    const rawA = await this.client.send('WebDriver:ExecuteAsyncScript', {
      script: phaseAScript,
      args: [xpiPath, uiCandidateRelPath || null]
    }, 15000);
    const phaseA = rawA?.value !== undefined ? rawA.value : rawA;

    if (!phaseA || !phaseA.installed) {
      return {
        installed: false,
        installError: phaseA?.installError || 'Unknown installation failure'
      };
    }

    const inspectOpenUiTab = async () => {
      const handlesRaw = await this.client.send('WebDriver:GetWindowHandles', {});
      const handles = Array.isArray(handlesRaw) ? handlesRaw : (handlesRaw?.value || []);
      const targetHandle = (baseHandle ? handles.find(h => h !== baseHandle) : null) || handles[handles.length - 1];
      if (!targetHandle || (baseHandle && targetHandle === baseHandle && handles.length === 1)) {
        return { selfClosed: true, inspection: null };
      }
      try {
        await this.client.send('WebDriver:SwitchToWindow', { handle: targetHandle, name: targetHandle, focus: true });
        await this.client.send('Marionette:SetContext', { value: 'content' });
        let lastDom = null;
        for (let attempt = 0; attempt < 4; attempt++) {
          const domRaw = await this.client.send('WebDriver:ExecuteScript', {
            script: `
              const body = document.body;
              const elemCount = body ? body.querySelectorAll('*').length : 0;
              const textLen = body ? (body.innerText || '').trim().length : 0;
              const interactiveCount = body
                ? body.querySelectorAll('button, input, a, select, textarea, canvas, svg, iframe, [role="button"]').length
                : 0;
              let shadowNodes = 0;
              if (body) {
                for (const el of body.querySelectorAll('*')) {
                  if (el.shadowRoot) shadowNodes += el.shadowRoot.querySelectorAll('*').length;
                }
              }
              return {
                href: String(location.href || ''),
                readyState: document.readyState,
                title: document.title || '',
                elemCount: elemCount + shadowNodes,
                interactiveCount,
                textLen,
                shimLoaded: Boolean(window.chrome && window.chrome.offscreen && window.chrome.sidePanel)
              };
            `,
            args: []
          }, 5000);
          lastDom = domRaw?.value !== undefined ? domRaw.value : domRaw;
          if (lastDom && (lastDom.elemCount > 0 || lastDom.textLen > 0 || lastDom.interactiveCount > 0)) {
            break;
          }
          await new Promise(r => setTimeout(r, 220));
        }
        return { selfClosed: false, inspection: lastDom };
      } catch (uiErr) {
        if (/unloaded|no such window|browsing context has been discarded/i.test(uiErr.message || '')) {
          return { selfClosed: true, inspection: null };
        }
        return { selfClosed: false, inspection: { inspectError: uiErr.message } };
      }
    };

    let uiSelfClosed = Boolean(phaseA.uiSelfClosed);
    let uiInspection = null;
    if (phaseA.uiUrl && !uiSelfClosed) {
      const resB = await inspectOpenUiTab();
      uiSelfClosed = resB.selfClosed;
      uiInspection = resB.inspection;
    }

    // If primary popup was a headless dispatcher (0 elements) and extension also declares options/sidebar UI, test that surface
    if (
      fallbackUiRelPath &&
      fallbackUiRelPath !== uiCandidateRelPath &&
      phaseA.uuid &&
      (uiSelfClosed || (uiInspection && !uiInspection.inspectError && uiInspection.elemCount === 0 && uiInspection.textLen === 0))
    ) {
      try {
        if (baseHandle) {
          await this.client.send('WebDriver:SwitchToWindow', { handle: baseHandle, name: baseHandle, focus: true });
        }
        await this.client.send('Marionette:SetContext', { value: 'chrome' });
        await this.client.send('WebDriver:ExecuteAsyncScript', {
          script: `
            const [uuid, fbPath, done] = arguments;
            (async () => {
              const sleep = (ms) => new Promise(r => setTimeout(r, ms));
              const win = Services.wm.getMostRecentWindow("navigator:browser");
              const gBrowser = win && win.gBrowser;
              const baseTab = gBrowser.tabs[0];
              for (const t of [...gBrowser.tabs]) {
                if (t !== baseTab) try { gBrowser.removeTab(t); } catch (_) {}
              }
              gBrowser.selectedTab = baseTab;
              const fbTab = gBrowser.addTrustedTab("moz-extension://" + uuid + "/" + fbPath.replace(/^\\/+/, ""));
              for (let i = 0; i < 16; i++) {
                await sleep(50);
                if (!fbTab.parentNode || fbTab.closing) break;
                try { if (!fbTab.linkedBrowser.webProgress.isLoadingDocument) break; } catch (_) {}
              }
              await sleep(250);
              if (fbTab.parentNode && !fbTab.closing) {
                gBrowser.selectedTab = fbTab;
                await sleep(80);
              }
              done(true);
            })();
          `,
          args: [phaseA.uuid, fallbackUiRelPath]
        }, 8000);
        const fbRes = await inspectOpenUiTab();
        if (fbRes.inspection && (fbRes.inspection.elemCount > 0 || fbRes.inspection.textLen > 0)) {
          uiInspection = fbRes.inspection;
          uiSelfClosed = false;
        }
      } catch (_) {}
    }

    // Always restore Marionette browsing context to baseHandle BEFORE phaseC so unloaded UI tabs never throw
    try {
      const hRaw = await this.client.send('WebDriver:GetWindowHandles', {});
      const handles = Array.isArray(hRaw) ? hRaw : (hRaw?.value || []);
      const safeHandle = (baseHandle && handles.includes(baseHandle)) ? baseHandle : handles[0];
      if (safeHandle) {
        await this.client.send('WebDriver:SwitchToWindow', { handle: safeHandle, name: safeHandle, focus: true });
      }
    } catch (_) {}

    await this.client.send('Marionette:SetContext', { value: 'chrome' });
    const phaseCScript = `
      const [addonId, uuid, testPageUrl, runContentTest, done] = arguments;
      (async () => {
        const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
        const sleep = (ms) => new Promise(r => setTimeout(r, ms));
        const win = Services.wm.getMostRecentWindow("navigator:browser");
        const gBrowser = win && win.gBrowser;

        const collectExtErrors = () => {
          const msgs = Services.console.getMessageArray() || [];
          const out = [];
          for (const m of msgs) {
            try {
              const qi = m.QueryInterface(Ci.nsIScriptError);
              if ((qi.flags & Ci.nsIScriptError.errorFlag) === 0) continue;
              const src = String(qi.sourceName || "");
              const msgTxt = String(qi.errorMessage || m.message || "");
              if (!(uuid && (src.includes(uuid) || msgTxt.includes(uuid))) && !src.includes(addonId)) continue;
              if (/NetworkError|Failed to fetch|Load failed|NS_ERROR_|XMLHttpRequest|WebSocket|net::ERR|Connection refused|proxy/i.test(msgTxt)) continue;
              out.push({
                message: msgTxt.slice(0, 220),
                source: uuid ? src.replace("moz-extension://" + uuid + "/", "") : src,
                line: qi.lineNumber || 0
              });
            } catch (_) {}
          }
          return out;
        };

        const uiErrors = collectExtErrors();
        Services.console.reset();

        let csErrors = [];
        if (runContentTest && gBrowser && testPageUrl) {
          const csTab = gBrowser.addTrustedTab(testPageUrl);
          gBrowser.selectedTab = csTab;
          for (let i = 0; i < 6; i++) {
            await sleep(40);
            try {
              if (!csTab.linkedBrowser.webProgress.isLoadingDocument) break;
            } catch (_) {}
          }
          await sleep(120);
          csErrors = collectExtErrors();
        }

        if (gBrowser && gBrowser.tabs.length > 1) {
          const keep = gBrowser.tabs[0];
          gBrowser.selectedTab = keep;
          for (const t of [...gBrowser.tabs]) {
            if (t !== keep) {
              try { gBrowser.removeTab(t); } catch (_) {}
            }
          }
        }

        try {
          const addon = await AddonManager.getAddonByID(addonId);
          if (addon) await addon.uninstall();
        } catch (_) {}

        Services.console.reset();
        return done({ uiErrors, csErrors });
      })().catch(err => done({ uiErrors: [], csErrors: [], cleanupErr: String(err) }));
    `;

    const rawC = await this.client.send('WebDriver:ExecuteAsyncScript', {
      script: phaseCScript,
      args: [phaseA.addonId, phaseA.uuid, this.testPageUrl, Boolean(hasBroadContentScript)]
    }, 15000);
    const phaseC = rawC?.value !== undefined ? rawC.value : rawC;

    // Switch Marionette window target back to base tab handle
    try {
      const handlesRaw = await this.client.send('WebDriver:GetWindowHandles', {});
      const handles = Array.isArray(handlesRaw) ? handlesRaw : (handlesRaw?.value || []);
      if (handles.length > 0) {
        await this.client.send('WebDriver:SwitchToWindow', { handle: handles[0], name: handles[0], focus: true });
      }
    } catch (_) {}

    return {
      ...phaseA,
      uiSelfClosed,
      uiInspection,
      uiErrors: phaseC?.uiErrors || [],
      csErrors: phaseC?.csErrors || []
    };
  }
}

function startLocalContentServer() {
  return new Promise((resolve) => {
    const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>Silverfox Rubric Test Page</title></head>
<body>
  <main>
    <h1>Sample Article Heading</h1>
    <p>Sample English paragraph for translation, writing, highlighting, and reader extensions.</p>
    <form action="#login">
      <label for="u">Email</label><input id="u" type="email" name="email" value="user@example.com">
      <label for="p">Password</label><input id="p" type="password" name="password" value="correct-horse-battery">
      <button type="submit">Sign in</button>
    </form>
    <a href="http://127.0.0.1/product">Sample Product $24.99</a>
  </main>
</body>
</html>`;
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        url: `http://127.0.0.1:${server.address().port}/test-page`
      });
    });
  });
}

module.exports = {
  findFirefoxBinary,
  MarionetteClient,
  FirefoxRuntimeWorker,
  startLocalContentServer
};
