/**
 * Silverfox Add-on Loader Controller
 * Manages loading guide, parameter hydration, clipboard helpers, and history view.
 */

document.addEventListener('DOMContentLoaded', async () => {
  const urlParams = new URLSearchParams(window.location.search);
  let paramXpi = urlParams.get('xpi');
  let paramName = urlParams.get('name');
  let paramId = urlParams.get('id');

  const packageNameEl = document.getElementById('package-name');
  const packageFilenameEl = document.getElementById('package-filename');
  const packageIdRow = document.getElementById('package-id-row');
  const packageIdEl = document.getElementById('package-id');
  const stepFilenameEl = document.getElementById('step-filename');
  const dragFilenameEl = document.getElementById('drag-filename');
  const profileInstallCmdEl = document.getElementById('profile-install-cmd');

  const btnCopyDebuggerUrl = document.getElementById('btn-copy-debugger-url');
  const debuggerUrlInput = document.getElementById('debugger-url-input');
  const btnCopyInstallCmd = document.getElementById('btn-copy-install-cmd');

  const historyTbody = document.getElementById('history-tbody');
  const historyCountEl = document.getElementById('history-count');

  // Load history from storage
  let historyList = [];
  if (typeof browser !== 'undefined' && browser.storage && browser.storage.local) {
    try {
      const data = await browser.storage.local.get(['conversionHistory']);
      if (Array.isArray(data.conversionHistory)) {
        historyList = data.conversionHistory;
      }
    } catch (storageErr) {
      console.warn('[Silverfox Loader] Could not read storage history:', storageErr);
    }
  }

  // Hydrate active package if not in query parameters
  if (!paramXpi && historyList.length > 0) {
    const latest = historyList[0];
    paramXpi = latest.filename;
    paramName = latest.name;
    paramId = latest.extensionId;
  }

  const activeFilename = paramXpi || 'extension.xpi';
  const activeName = paramName || 'Converted Extension';

  packageNameEl.textContent = activeName;
  packageFilenameEl.textContent = activeFilename;
  stepFilenameEl.textContent = activeFilename;
  dragFilenameEl.textContent = activeFilename;

  if (paramId) {
    packageIdEl.textContent = paramId;
    packageIdRow.style.display = 'flex';
  }

  profileInstallCmdEl.textContent = `python3 scripts/install-to-profile.py ~/Downloads/${activeFilename}`;

  // Clipboard handler helper
  async function copyToClipboard(text, button, originalLabel = 'Copy') {
    try {
      await navigator.clipboard.writeText(text);
      button.textContent = 'Copied';
      setTimeout(() => {
        button.textContent = originalLabel;
      }, 2000);
    } catch (err) {
      console.error('[Silverfox Loader] Failed to copy text:', err);
    }
  }

  // Copy Debugger URL
  if (btnCopyDebuggerUrl && debuggerUrlInput) {
    btnCopyDebuggerUrl.addEventListener('click', () => {
      copyToClipboard(debuggerUrlInput.value, btnCopyDebuggerUrl, 'Copy address');
    });
  }

  // Copy Install Command
  if (btnCopyInstallCmd && profileInstallCmdEl) {
    btnCopyInstallCmd.addEventListener('click', () => {
      copyToClipboard(profileInstallCmdEl.textContent.trim(), btnCopyInstallCmd, 'Copy command');
    });
  }

  // Render History Table
  if (historyTbody && historyList.length > 0) {
    historyTbody.innerHTML = '';
    historyCountEl.textContent = `${historyList.length} item${historyList.length === 1 ? '' : 's'}`;

    for (const item of historyList) {
      const tr = document.createElement('tr');

      const tdName = document.createElement('td');
      tdName.textContent = item.name || 'Unnamed';
      tdName.style.fontWeight = '500';

      const tdVer = document.createElement('td');
      tdVer.textContent = item.version || '1.0.0';

      const tdFile = document.createElement('td');
      const codeFile = document.createElement('code');
      codeFile.textContent = item.filename || 'unknown.xpi';
      tdFile.appendChild(codeFile);

      const tdDate = document.createElement('td');
      if (item.date) {
        const d = new Date(item.date);
        tdDate.textContent = d.toLocaleDateString() + ' ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      } else {
        tdDate.textContent = '-';
      }

      tr.appendChild(tdName);
      tr.appendChild(tdVer);
      tr.appendChild(tdFile);
      tr.appendChild(tdDate);

      historyTbody.appendChild(tr);
    }
  } else if (historyCountEl) {
    historyCountEl.textContent = '0 items';
  }
});
