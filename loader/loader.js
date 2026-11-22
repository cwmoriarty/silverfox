/**
 * Silverfox Add-on Loader Controller
 * Manages loading guide, parameter hydration, clipboard helpers,
 * conversion history, and local CRX/ZIP drag-and-drop conversion.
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

  // Local Converter Elements
  const dropZone = document.getElementById('drop-zone');
  const localFileInput = document.getElementById('local-file-input');
  const localConvertStatus = document.getElementById('local-convert-status');
  const localStatusBar = document.getElementById('local-status-bar');
  const localStatusMsg = document.getElementById('local-status-msg');
  const localStatusPercent = document.getElementById('local-status-percent');
  const localStatusLogs = document.getElementById('local-status-logs');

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

  function setActivePackage(name, filename, id) {
    const fn = filename || 'extension.xpi';
    const nm = name || 'Converted Extension';
    packageNameEl.textContent = nm;
    packageFilenameEl.textContent = fn;
    stepFilenameEl.textContent = fn;
    dragFilenameEl.textContent = fn;

    if (id) {
      packageIdEl.textContent = id;
      packageIdRow.style.display = 'flex';
    }

    if (profileInstallCmdEl) {
      profileInstallCmdEl.textContent = `python3 scripts/install-to-profile.py ~/Downloads/${fn}`;
    }
  }

  // Hydrate active package if not in query parameters
  if (!paramXpi && historyList.length > 0) {
    const latest = historyList[0];
    paramXpi = latest.filename;
    paramName = latest.name;
    paramId = latest.extensionId;
  }

  setActivePackage(paramName, paramXpi, paramId);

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
  function renderHistoryTable() {
    if (!historyTbody) return;

    if (historyList.length > 0) {
      historyTbody.innerHTML = '';
      if (historyCountEl) {
        historyCountEl.textContent = `${historyList.length} item${historyList.length === 1 ? '' : 's'}`;
      }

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
  }

  renderHistoryTable();

  // ==========================================================================
  // Local File Drop & Conversion Handling
  // ==========================================================================

  function updateLocalProgress(percent, msg, logText = null, isError = false) {
    if (!localConvertStatus) return;
    localConvertStatus.style.display = 'block';

    const clamped = Math.min(100, Math.max(0, percent));
    if (localStatusBar) {
      localStatusBar.style.width = `${clamped}%`;
      localStatusBar.style.backgroundColor = isError ? '#EF4444' : 'var(--color-accent-red)';
    }
    if (localStatusPercent) localStatusPercent.textContent = `${clamped}%`;
    if (localStatusMsg) localStatusMsg.textContent = msg;

    if (logText && localStatusLogs) {
      const line = `[${new Date().toLocaleTimeString()}] ${logText}\n`;
      localStatusLogs.textContent += line;
      localStatusLogs.scrollTop = localStatusLogs.scrollHeight;
    }
  }

  async function handleLocalFile(file) {
    if (!file) return;

    const lowerName = file.name.toLowerCase();
    if (!lowerName.endsWith('.crx') && !lowerName.endsWith('.zip')) {
      updateLocalProgress(0, 'Unsupported file format', 'Selected file must have a .crx or .zip extension', true);
      return;
    }

    if (typeof JSZip === 'undefined' || typeof Translator === 'undefined' || typeof CrxParser === 'undefined') {
      updateLocalProgress(0, 'Engine unavailable', 'Translation libraries are not loaded in this window', true);
      return;
    }

    if (localStatusLogs) localStatusLogs.textContent = '';
    updateLocalProgress(10, 'Reading file contents...', `Loaded ${file.name} (${file.size} bytes)`);

    try {
      const buffer = await file.arrayBuffer();
      const header = new Uint8Array(buffer.slice(0, 4));

      let zipBuffer = null;
      const isCrx = header[0] === 0x43 && header[1] === 0x72 && header[2] === 0x32 && header[3] === 0x34; // 'Cr24'

      if (isCrx) {
        updateLocalProgress(30, 'Unpacking CRX archive...', 'Parsing CRX3 binary header and extracting inner payload');
        zipBuffer = CrxParser.extractZipFromCrx(buffer);
      } else {
        updateLocalProgress(30, 'Reading ZIP archive...', 'Reading raw ZIP archive buffer');
        zipBuffer = buffer;
      }

      updateLocalProgress(50, 'Inspecting manifest...', 'Parsing manifest.json and scanning files');
      const zip = await JSZip.loadAsync(zipBuffer);
      const manifestEntry = zip.file('manifest.json');
      if (!manifestEntry) {
        throw new Error('Archive does not contain a manifest.json file');
      }

      const manifestText = await manifestEntry.async('text');
      const manifest = JSON.parse(manifestText);

      updateLocalProgress(65, 'Checking compatibility...', `Evaluating permissions and APIs for ${manifest.name || file.name}`);
      const report = CompatibilityEngine.evaluateCompatibility(manifest, {});
      if (!report.compatible) {
        const blockerMsg = report.blockers.map(b => b.title).join(', ');
        throw new Error(`Extension is not compatible with Firefox: ${blockerMsg}`);
      }

      updateLocalProgress(80, 'Translating extension...', 'Injecting Gecko ID, CSP rules, and runtime shims');
      const syntheticId = 'local' + Math.random().toString(36).substring(2, 10) + '00000000000000000000';
      const cleanId = syntheticId.substring(0, 32);

      const translation = await Translator.translateExtension(zip, cleanId);
      if (!translation.success) {
        throw new Error(translation.error || 'Translation failed');
      }

      updateLocalProgress(90, 'Packaging Firefox .xpi...', `Compressing files into ${translation.filename}`);
      const xpiBlob = await translation.zip.generateAsync({ type: 'blob' });

      // Trigger browser download
      const dlUrl = URL.createObjectURL(xpiBlob);
      const a = document.createElement('a');
      a.href = dlUrl;
      a.download = translation.filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => { try { URL.revokeObjectURL(dlUrl); } catch (_) {} }, 60000);

      updateLocalProgress(100, 'Conversion completed', `Saved ${translation.filename} to Downloads folder.`);
      setActivePackage(translation.name, translation.filename, translation.geckoId);

      // Record in conversion history
      const newHistoryItem = {
        extensionId: translation.geckoId,
        name: translation.name,
        version: translation.version,
        filename: translation.filename,
        date: new Date().toISOString(),
        status: 'converted'
      };

      if (typeof browser !== 'undefined' && browser.storage && browser.storage.local) {
        historyList.unshift(newHistoryItem);
        await browser.storage.local.set({ conversionHistory: historyList.slice(0, 50) });
        renderHistoryTable();
      }
    } catch (err) {
      console.error('[Silverfox Loader] Local conversion failed:', err);
      updateLocalProgress(0, 'Conversion failed', err.message || 'Unknown processing error', true);
    }
  }

  // Setup Drop Zone Listeners
  if (dropZone && localFileInput) {
    dropZone.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropZone.classList.add('dragover');
    });

    dropZone.addEventListener('dragleave', (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropZone.classList.remove('dragover');
    });

    dropZone.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropZone.classList.remove('dragover');
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
        handleLocalFile(e.dataTransfer.files[0]);
      }
    });

    dropZone.addEventListener('click', () => {
      localFileInput.click();
    });

    localFileInput.addEventListener('change', () => {
      if (localFileInput.files && localFileInput.files.length > 0) {
        handleLocalFile(localFileInput.files[0]);
      }
    });
  }
});
