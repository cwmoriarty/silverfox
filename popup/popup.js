/**
 * Silverfox Popup Controller
 */

document.addEventListener('DOMContentLoaded', () => {
  const manualForm = document.getElementById('manual-convert-form');
  const inputUrl = document.getElementById('input-url');
  const btnManualConvert = document.getElementById('btn-manual-convert');
  const btnManualJit = document.getElementById('btn-manual-jit');
  const manualStatus = document.getElementById('manual-status');
  const historyContainer = document.getElementById('history-container');
  const jitSection = document.getElementById('jit-section');
  const jitContainer = document.getElementById('jit-container');
  const chkDirectInstall = document.getElementById('chk-direct-install');
  const btnUpdateAll = document.getElementById('btn-update-all');
  const btnConnectNative = document.getElementById('btn-connect-native');
  const nativeHostStatus = document.getElementById('native-host-status');

  function showStatus(msg, type) {
    manualStatus.textContent = msg;
    manualStatus.className = `status-msg status-${type}`;
    manualStatus.style.display = 'block';
  }

  // Quick navigation shortcuts
  document.getElementById('btn-open-debugging').onclick = () => {
    browser.tabs.create({ url: browser.runtime.getURL('loader/loader.html') });
  };
  const btnCopyLoaderUrl = document.getElementById('btn-copy-loader-url');
  if (btnCopyLoaderUrl) {
    btnCopyLoaderUrl.onclick = async () => {
      try {
        await navigator.clipboard.writeText('about:debugging#/runtime/this-firefox');
        const span = btnCopyLoaderUrl.querySelector('span');
        if (span) {
          const oldText = span.textContent;
          span.textContent = 'Copied';
          setTimeout(() => { span.textContent = oldText; }, 2000);
        }
      } catch (_) {}
    };
  }

  // Permanent profile install toggle and copy
  const btnTogglePermanent = document.getElementById('btn-toggle-permanent');
  const permanentGuide = document.getElementById('permanent-guide');
  const btnCopyCmd = document.getElementById('btn-copy-cmd');
  const installCmd = document.getElementById('install-cmd');

  if (btnTogglePermanent && permanentGuide) {
    btnTogglePermanent.onclick = () => {
      const isHidden = permanentGuide.style.display === 'none';
      permanentGuide.style.display = isHidden ? 'block' : 'none';
      btnTogglePermanent.textContent = isHidden ? 'Hide guide' : 'View guide';
    };
  }

  if (btnCopyCmd && installCmd) {
    btnCopyCmd.onclick = async () => {
      try {
        await navigator.clipboard.writeText(installCmd.textContent.trim());
        btnCopyCmd.textContent = 'Copied';
        setTimeout(() => { btnCopyCmd.textContent = 'Copy'; }, 2000);
      } catch (_) {}
    };
  }

  async function refreshNativeStatus() {
    if (!btnConnectNative || !nativeHostStatus) return;
    try {
      const [probe, prefs] = await Promise.all([
        browser.runtime.sendMessage({ action: 'probeNativeInstaller' }),
        browser.storage.local.get(['nativeAutoInstall'])
      ]);
      if (probe && probe.available) {
        const active = Boolean(prefs && prefs.nativeAutoInstall);
        btnConnectNative.textContent = active ? 'Disable auto-install' : 'Enable auto-install';
        nativeHostStatus.textContent = active ? 'Connected' : 'Host ready';
      } else {
        btnConnectNative.textContent = 'Connect native installer';
        nativeHostStatus.textContent = '';
      }
    } catch (_) {}
  }

  if (btnConnectNative) {
    btnConnectNative.onclick = async () => {
      try {
        if (browser.permissions && browser.permissions.request) {
          await browser.permissions.request({ permissions: ['nativeMessaging'] });
        }
        const probe = await browser.runtime.sendMessage({ action: 'probeNativeInstaller' });
        if (probe && probe.available) {
          const cur = await browser.storage.local.get(['nativeAutoInstall']);
          const next = !cur.nativeAutoInstall;
          await browser.storage.local.set({ nativeAutoInstall: next });
          showStatus(next ? 'One-click profile installer enabled' : 'One-click profile installer paused', 'success');
        } else {
          showStatus('Run ./scripts/install-native-host.sh in terminal first', 'error');
        }
        await refreshNativeStatus();
      } catch (e) {
        showStatus(`Native host error: ${e.message}`, 'error');
      }
    };
    refreshNativeStatus();
  }

  if (chkDirectInstall && typeof browser !== 'undefined' && browser.storage && browser.storage.local) {
    browser.storage.local.get(['directInstallMode']).then((res) => {
      chkDirectInstall.checked = Boolean(res && res.directInstallMode);
    }).catch(() => {});
    chkDirectInstall.addEventListener('change', () => {
      browser.storage.local.set({ directInstallMode: chkDirectInstall.checked }).catch(() => {});
    });
  }

  // Check for updates
  const btnCheckUpdates = document.getElementById('btn-check-updates');
  if (btnCheckUpdates) {
    btnCheckUpdates.onclick = async () => {
      btnCheckUpdates.disabled = true;
      btnCheckUpdates.textContent = 'Checking...';
      try {
        await browser.runtime.sendMessage({ action: 'checkForUpdates' });
        await loadHistory();
      } catch (e) {
        console.warn('[Silverfox] Update check failed:', e);
      } finally {
        btnCheckUpdates.disabled = false;
        btnCheckUpdates.textContent = 'Check updates';
      }
    };
  }

  if (btnUpdateAll) {
    btnUpdateAll.onclick = async () => {
      btnUpdateAll.disabled = true;
      btnUpdateAll.textContent = 'Updating...';
      showStatus('Updating outdated extensions', 'loading');
      try {
        const res = await browser.runtime.sendMessage({ action: 'updateAll' });
        if (res && res.success) {
          showStatus(`Updated ${res.updatedCount} extension${res.updatedCount === 1 ? '' : 's'}`, 'success');
        }
        await loadHistory();
      } catch (e) {
        showStatus(`Update error: ${e.message}`, 'error');
      } finally {
        btnUpdateAll.disabled = false;
      }
    };
  }

  function parsePopupInput() {
    const rawVal = inputUrl.value.trim();
    if (!rawVal) return null;
    if (typeof CrxParser !== 'undefined' && CrxParser.parseExtensionSource) {
      return CrxParser.parseExtensionSource(rawVal);
    }
    const match = rawVal.match(/([a-p]{32})/i);
    return match ? { extensionId: match[1].toLowerCase(), store: 'auto' } : null;
  }

  // Hydrate footer version from manifest
  const footerVerEl = document.querySelector('.footer-ver');
  if (footerVerEl && typeof browser !== 'undefined' && browser.runtime && typeof browser.runtime.getManifest === 'function') {
    const ver = browser.runtime.getManifest()?.version;
    if (ver) footerVerEl.textContent = `v${ver}`;
  }

  function setBusy(busy) {
    if (btnManualConvert) btnManualConvert.disabled = busy;
    if (btnManualJit) btnManualJit.disabled = busy;
  }

  // Manual URL / ID conversion
  async function runManualConversion(explicitTarget = null) {
    const parsed = explicitTarget || parsePopupInput();
    if (!parsed) {
      if (!explicitTarget && !inputUrl.value.trim()) return;
      showStatus('Invalid Chrome or Edge extension URL or ID', 'error');
      return;
    }

    const { extensionId, store = 'auto' } = parsed;
    setBusy(true);
    showStatus('Fetching package', 'loading');

    try {
      const resp = await new Promise((resolve, reject) => {
        let port = null;
        let completed = false;
        try {
          if (typeof browser !== 'undefined' && browser.runtime && browser.runtime.connect) {
            port = browser.runtime.connect({ name: 'silverfox-convert' });
          }
        } catch (_) {
          port = null;
        }

        if (port) {
          port.onMessage.addListener((msg) => {
            if (msg.type === 'progress') {
              showStatus(msg.message, 'loading');
            } else if (msg.type === 'result') {
              completed = true;
              try { port.disconnect(); } catch (_) {}
              resolve(msg);
            }
          });
          port.onDisconnect.addListener(() => {
            if (!completed) {
              const err = browser.runtime.lastError;
              reject(new Error(err?.message || 'Connection lost'));
            }
          });
          port.postMessage({ action: 'convertAndDownload', extensionId, options: { store } });
        } else {
          browser.runtime.sendMessage({ action: 'convertAndDownload', extensionId, options: { store } })
            .then(resolve)
            .catch(reject);
        }
      });

      if (!resp.success) {
        if (!resp.compatible && resp.report && Array.isArray(resp.report.blockers) && resp.report.blockers.length > 0) {
          const blockerNames = resp.report.blockers.map(b => b.title).join(', ');
          throw new Error(`Incompatible: ${blockerNames}`);
        }
        throw new Error(resp.error || 'Conversion failed');
      }

      showStatus(
        resp.nativeInstalled ? `Installed to profile: ${resp.name}` : `Converted: ${resp.filename}`,
        'success'
      );
      inputUrl.value = '';
      loadHistory();
    } catch (e) {
      showStatus(`Error: ${e.message}`, 'error');
    } finally {
      setBusy(false);
    }
  }

  async function runManualJit() {
    if (!inputUrl.value.trim()) return;
    const parsed = parsePopupInput();
    if (!parsed) {
      showStatus('Invalid Chrome or Edge extension URL or ID', 'error');
      return;
    }
    setBusy(true);
    showStatus('Starting JIT preview host', 'loading');
    try {
      const resp = await browser.runtime.sendMessage({
        action: 'installJitExtension',
        extensionId: parsed.extensionId,
        options: { store: parsed.store, openPopup: true }
      });
      if (!resp || !resp.success) {
        throw new Error((resp && resp.error) || 'JIT installation failed');
      }
      showStatus(`Opened JIT preview: ${resp.name}`, 'success');
      inputUrl.value = '';
      await loadJitList();
      await loadHistory();
    } catch (e) {
      showStatus(`Error: ${e.message}`, 'error');
    } finally {
      setBusy(false);
    }
  }

  if (btnManualJit) {
    btnManualJit.onclick = runManualJit;
  }

  if (manualForm) {
    manualForm.addEventListener('submit', (e) => {
      e.preventDefault();
      runManualConversion();
    });
  } else if (btnManualConvert) {
    btnManualConvert.onclick = runManualConversion;
  }

  // Load and render conversion history
  async function loadHistory() {
    try {
      const resp = await browser.runtime.sendMessage({ action: 'getHistory' });
      const history = (resp && resp.history) || [];
      const updates = (resp && resp.updates) || [];
      const updateMap = new Map(updates.map(u => [u.extensionId, u]));

      if (btnUpdateAll) {
        if (updates.length > 0) {
          btnUpdateAll.style.display = 'inline-flex';
          btnUpdateAll.textContent = `Update all (${updates.length})`;
        } else {
          btnUpdateAll.style.display = 'none';
        }
      }

      historyContainer.textContent = '';
      if (history.length === 0) {
        const emptyDiv = document.createElement('div');
        emptyDiv.className = 'history-empty';
        emptyDiv.textContent = 'No conversions yet';
        historyContainer.appendChild(emptyDiv);
        return;
      }

      for (const item of history.slice(0, 5)) {
        const itemDiv = document.createElement('div');
        itemDiv.className = 'history-item';

        const leftCol = document.createElement('div');
        const nameDiv = document.createElement('div');
        nameDiv.className = 'history-item-name';
        const displayName = item.name || item.filename || 'Extension';
        nameDiv.textContent = displayName;
        nameDiv.title = displayName;

        const dateDiv = document.createElement('div');
        dateDiv.className = 'history-item-date';
        dateDiv.textContent = item.date ? new Date(item.date).toLocaleDateString() : '';

        leftCol.appendChild(nameDiv);
        leftCol.appendChild(dateDiv);

        const rightCol = document.createElement('div');
        rightCol.className = 'history-item-right';

        const availUpdate = item.extensionId ? updateMap.get(item.extensionId) : null;
        if (availUpdate) {
          const updateBtn = document.createElement('button');
          updateBtn.className = 'btn-update';
          updateBtn.textContent = `Update v${availUpdate.latestVersion}`;
          updateBtn.onclick = () => {
            runManualConversion({ extensionId: item.extensionId, store: item.store || 'auto' });
          };
          rightCol.appendChild(updateBtn);
        }

        const badge = document.createElement('span');
        badge.className = 'history-badge';
        badge.textContent = item.status === 'jit' ? 'JIT' : '.xpi';
        rightCol.appendChild(badge);

        itemDiv.appendChild(leftCol);
        itemDiv.appendChild(rightCol);
        historyContainer.appendChild(itemDiv);
      }
    } catch (err) {
      console.warn('[Silverfox Popup] Error loading history:', err);
    }
  }

  async function loadJitList() {
    if (!jitSection || !jitContainer) return;
    try {
      const resp = await browser.runtime.sendMessage({ action: 'listJitExtensions' });
      const items = (resp && resp.items) || [];
      if (items.length === 0) {
        jitSection.style.display = 'none';
        jitContainer.textContent = '';
        return;
      }
      jitSection.style.display = 'block';
      jitContainer.textContent = '';

      for (const item of items) {
        const row = document.createElement('div');
        row.className = 'history-item';

        const left = document.createElement('div');
        const nm = document.createElement('div');
        nm.className = 'history-item-name';
        nm.textContent = item.name || item.extensionId;
        const sub = document.createElement('div');
        sub.className = 'history-item-date';
        sub.textContent = `v${item.version} (${item.enabled ? 'active' : 'paused'})`;
        left.appendChild(nm);
        left.appendChild(sub);

        const right = document.createElement('div');
        right.className = 'history-item-right';

        const openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'btn-update';
        openBtn.textContent = 'Open';
        openBtn.onclick = () => {
          browser.tabs.create({
            url: browser.runtime.getURL(`jit/jit-runner.html?id=${encodeURIComponent(item.extensionId)}`)
          });
        };
        right.appendChild(openBtn);

        row.appendChild(left);
        row.appendChild(right);
        jitContainer.appendChild(row);
      }
    } catch (_) {}
  }

  loadJitList();
  loadHistory();
});
