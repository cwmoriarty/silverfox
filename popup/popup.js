/**
 * Silverfox Popup Controller
 */

document.addEventListener('DOMContentLoaded', () => {
  const inputUrl = document.getElementById('input-url');
  const btnManualConvert = document.getElementById('btn-manual-convert');
  const manualStatus = document.getElementById('manual-status');
  const historyContainer = document.getElementById('history-container');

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

  // Manual URL / ID conversion
  btnManualConvert.onclick = async () => {
    const rawVal = inputUrl.value.trim();
    if (!rawVal) return;

    const match = rawVal.match(/([a-p]{32})/i);
    if (!match) {
      showStatus('Invalid Chrome extension URL or ID', 'error');
      return;
    }

    const extensionId = match[1].toLowerCase();
    btnManualConvert.disabled = true;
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
              resolve(msg);
            }
          });
          port.onDisconnect.addListener(() => {
            if (!completed) {
              const err = browser.runtime.lastError;
              reject(new Error(err?.message || 'Connection lost'));
            }
          });
          port.postMessage({ action: 'convertAndDownload', extensionId });
        } else {
          browser.runtime.sendMessage({ action: 'convertAndDownload', extensionId })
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

      showStatus(`Converted: ${resp.filename}`, 'success');
      inputUrl.value = '';
      loadHistory();
    } catch (e) {
      showStatus(`Error: ${e.message}`, 'error');
    } finally {
      btnManualConvert.disabled = false;
    }
  };

  // Load and render conversion history
  async function loadHistory() {
    try {
      const resp = await browser.runtime.sendMessage({ action: 'getHistory' });
      const history = (resp && resp.history) || [];
      const updates = (resp && resp.updates) || [];
      const updateMap = new Map(updates.map(u => [u.extensionId, u]));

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
            inputUrl.value = item.extensionId;
            btnManualConvert.click();
          };
          rightCol.appendChild(updateBtn);
        }

        const badge = document.createElement('span');
        badge.className = 'history-badge';
        badge.textContent = '.xpi';
        rightCol.appendChild(badge);

        itemDiv.appendChild(leftCol);
        itemDiv.appendChild(rightCol);
        historyContainer.appendChild(itemDiv);
      }
    } catch (err) {
      console.warn('[Silverfox Popup] Error loading history:', err);
    }
  }

  loadHistory();
});
