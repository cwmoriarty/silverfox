/**
 * Silverfox Homepage Interactive Preview & Release Hydrator
 */

(function () {
  'use strict';

  const DEMOS = {
    ubol: {
      url: 'chromewebstore.google.com/detail/filter-rules-lite',
      name: 'Filter Rules Lite',
      ver: 'v2026.3.18',
      readiness: 'Firefox ready · 2 API shims',
      ms: '2.6 ms',
      diffs: [
        ['background.service_worker', 'background.scripts + SW shim'],
        ['dnr regexFilter (?i)', 'isUrlFilterCaseSensitive: false'],
        ['browser_specific_settings', 'gecko.id @silverfox.local']
      ],
      logs: [
        'Parsed CRX3 Central Directory via zero-copy FastZip (4.2 MB)',
        'Sanitized 3 DNR rulesets and lifted classic service worker',
        'Ready in 2.6 ms: filter-rules-lite-firefox.xpi (zero re-compression)'
      ]
    },
    liner: {
      url: 'chromewebstore.google.com/detail/side-panel-notes',
      name: 'Side Panel Notes',
      ver: 'v9.14.2',
      readiness: 'Firefox ready · 4 API shims',
      ms: '3.1 ms',
      diffs: [
        ['side_panel.default_path', 'sidebar_action.default_panel'],
        ['suggested_key: "Ctrl+I"', '{ default: "Ctrl+I" }'],
        ['permissions: ["offscreen"]', 'hidden iframe + clipboardWrite']
      ],
      logs: [
        'Indexed CRX3 payload and normalized case-sensitive paths',
        'Bridged chrome.sidePanel + chrome.offscreen to Firefox sidebar',
        'Ready in 3.1 ms: side-panel-notes-firefox.xpi (0 linter warnings)'
      ]
    },
    oauth: {
      url: 'microsoftedge.microsoft.com/addons/detail/oauth-web-clipper',
      name: 'OAuth Web Clipper',
      ver: 'v3.8.0',
      readiness: 'Edge store · 3 API shims',
      ms: '2.2 ms',
      diffs: [
        ['oauth2.client_id', 'identity.launchWebAuthFlow'],
        ['externally_connectable', 'MAIN + ISOLATED RPC relay'],
        ['optional: ["alarms"]', 'promoted to permissions']
      ],
      logs: [
        'Fetched CRX3 from edge.microsoft.com update endpoint',
        'Embedded OAuth2 credentials and paired web-app RPC relay',
        'Ready in 2.2 ms: oauth-web-clipper-firefox.xpi (zero-copy Blob)'
      ]
    }
  };

  let currentKey = 'ubol';
  let logTimers = [];

  function clearLogTimers() {
    for (const t of logTimers) clearTimeout(t);
    logTimers = [];
  }

  function renderDemo(key) {
    const item = DEMOS[key];
    if (!item) return;
    currentKey = key;
    clearLogTimers();

    const urlEl = document.getElementById('demo-url');
    const nameEl = document.getElementById('demo-name');
    const verEl = document.getElementById('demo-ver');
    const readyEl = document.getElementById('demo-readiness');
    const msEl = document.getElementById('demo-ms');
    const diffsEl = document.getElementById('demo-diffs');
    const logEl = document.getElementById('demo-log');
    const btn = document.getElementById('demo-convert-btn');

    if (urlEl) urlEl.textContent = item.url;
    if (nameEl) nameEl.textContent = item.name;
    if (verEl) verEl.textContent = item.ver;
    if (readyEl) readyEl.textContent = item.readiness;
    if (msEl) msEl.textContent = item.ms;
    if (btn) btn.textContent = 'Add to Firefox';

    if (diffsEl) {
      diffsEl.textContent = '';
      for (const [fromTxt, toTxt] of item.diffs) {
        const li = document.createElement('li');
        const cFrom = document.createElement('code');
        cFrom.className = 'diff-from';
        cFrom.textContent = fromTxt;

        const arrow = document.createElement('span');
        arrow.className = 'diff-arrow';
        arrow.setAttribute('aria-hidden', 'true');
        arrow.textContent = '→';

        const cTo = document.createElement('code');
        cTo.className = 'diff-to';
        cTo.textContent = toTxt;

        li.append(cFrom, arrow, cTo);
        diffsEl.appendChild(li);
      }
    }

    if (logEl) {
      logEl.textContent = '';
      const line = document.createElement('div');
      line.className = 'log-line';
      line.textContent = '[ready] Click "Add to Firefox" above to simulate live CRX3 translation';
      logEl.appendChild(line);
    }
  }

  function runDemoSimulation() {
    const item = DEMOS[currentKey];
    const logEl = document.getElementById('demo-log');
    const btn = document.getElementById('demo-convert-btn');
    if (!item || !logEl || !btn) return;

    clearLogTimers();
    logEl.textContent = '';
    btn.textContent = 'Translating...';

    item.logs.forEach((msg, idx) => {
      const timer = setTimeout(() => {
        const row = document.createElement('div');
        const isLast = idx === item.logs.length - 1;
        row.className = isLast ? 'log-line log-ok' : 'log-line';
        row.textContent = `[step ${idx + 1}/3] ${msg}`;
        logEl.appendChild(row);
        if (isLast) {
          btn.textContent = 'Converted (.xpi + JIT)';
        }
      }, idx * 240);
      logTimers.push(timer);
    });
  }

  // Bind sample tabs
  const tabs = document.querySelectorAll('.demo-tab');
  tabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      tabs.forEach((t) => t.setAttribute('aria-selected', String(t === tab)));
      renderDemo(tab.getAttribute('data-demo'));
    });
  });

  const convertBtn = document.getElementById('demo-convert-btn');
  if (convertBtn) {
    convertBtn.addEventListener('click', runDemoSimulation);
  }

  // Detect Firefox visitor for contextual install guidance
  const detectText = document.getElementById('browser-detect-text');
  const ffMatch = (navigator.userAgent || '').match(/Firefox\/(\d+)/i);
  if (detectText && ffMatch) {
    const major = parseInt(ffMatch[1], 10) || 0;
    if (major >= 142) {
      detectText.textContent = `Firefox ${major} detected · Ready to install`;
    } else if (major > 0) {
      detectText.textContent = `Firefox ${major} detected · Update to Firefox 142+ for MV3 support`;
    }
  }

  // Copy terminal command helper
  const copyBtn = document.getElementById('copy-clone-btn');
  const cloneCmd = document.getElementById('clone-cmd');
  if (copyBtn && cloneCmd) {
    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(cloneCmd.textContent.trim());
        copyBtn.textContent = 'Copied';
        setTimeout(() => { copyBtn.textContent = 'Copy'; }, 2000);
      } catch (_) {}
    });
  }

  // Hydrate latest GitHub release .xpi asset URL automatically when newer tags ship
  fetch('https://api.github.com/repos/cwmoriarty/silverfox/releases/latest', {
    headers: { Accept: 'application/vnd.github+json' }
  })
    .then((r) => (r.ok ? r.json() : null))
    .then((rel) => {
      if (!rel || !rel.tag_name) return;
      const xpiAsset = Array.isArray(rel.assets)
        ? rel.assets.find((a) => a && typeof a.browser_download_url === 'string' && a.name.endsWith('.xpi'))
        : null;
      const verTag = rel.tag_name.startsWith('v') ? rel.tag_name : `v${rel.tag_name}`;
      const navVer = document.getElementById('nav-version');
      if (navVer) navVer.textContent = verTag;

      if (xpiAsset) {
        for (const id of ['nav-download-btn', 'hero-download-btn', 'bottom-download-btn']) {
          const el = document.getElementById(id);
          if (el) el.href = xpiAsset.browser_download_url;
        }
        const heroLabel = document.getElementById('hero-download-label');
        if (heroLabel) heroLabel.textContent = `Download Silverfox ${verTag}`;
        const botBtn = document.getElementById('bottom-download-btn');
        if (botBtn) botBtn.textContent = `Download Silverfox ${verTag}`;
      }
    })
    .catch(() => {});
})();
