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
  const paramError = urlParams.get('error');

  const packageBadgeEl = document.querySelector('#package-card .card-badge');
  const packageNameEl = document.getElementById('package-name');
  const packageFilenameEl = document.getElementById('package-filename');
  const packageIdRow = document.getElementById('package-id-row');
  const packageIdEl = document.getElementById('package-id');
  const packageJitRow = document.getElementById('package-jit-row');
  const btnLaunchJit = document.getElementById('btn-launch-jit');
  const stepFilenameEl = document.getElementById('step-filename');
  const dragFilenameEl = document.getElementById('drag-filename');
  const profileInstallCmdEl = document.getElementById('profile-install-cmd');

  const btnCopyDebuggerUrl = document.getElementById('btn-copy-debugger-url');
  const debuggerUrlInput = document.getElementById('debugger-url-input');
  const btnCopyInstallCmd = document.getElementById('btn-copy-install-cmd');

  const historyTbody = document.getElementById('history-tbody');
  const historyCountEl = document.getElementById('history-count');

  // AMO Unlisted Signing Form Elements
  const amoForm = document.getElementById('amo-settings-form');
  const amoApiKeyInput = document.getElementById('amo-api-key');
  const amoApiSecretInput = document.getElementById('amo-api-secret');
  const amoAutoSignInput = document.getElementById('amo-auto-sign');
  const btnToggleAmoSecret = document.getElementById('btn-toggle-amo-secret');
  const btnClearAmo = document.getElementById('btn-clear-amo');
  const amoSaveStatus = document.getElementById('amo-save-status');

  // Local Converter Elements
  const dropZone = document.getElementById('drop-zone');
  const localFileInput = document.getElementById('local-file-input');
  const localConvertStatus = document.getElementById('local-convert-status');
  const localStatusBar = document.getElementById('local-status-bar');
  const localStatusMsg = document.getElementById('local-status-msg');
  const localStatusPercent = document.getElementById('local-status-percent');
  const localStatusLogs = document.getElementById('local-status-logs');

  // Load history and AMO signing preferences from storage
  let historyList = [];
  if (typeof browser !== 'undefined' && browser.storage && browser.storage.local) {
    try {
      const data = await browser.storage.local.get(['conversionHistory', 'amoApiKey', 'amoApiSecret', 'amoAutoSign']);
      if (Array.isArray(data.conversionHistory)) {
        historyList = data.conversionHistory;
      }
      if (amoApiKeyInput && data.amoApiKey) amoApiKeyInput.value = data.amoApiKey;
      if (amoApiSecretInput && data.amoApiSecret) amoApiSecretInput.value = data.amoApiSecret;
      if (amoAutoSignInput) amoAutoSignInput.checked = Boolean(data.amoAutoSign);
    } catch (storageErr) {
      console.warn('[Silverfox Loader] Could not read storage history:', storageErr);
    }
  }

  if (btnToggleAmoSecret && amoApiSecretInput) {
    btnToggleAmoSecret.addEventListener('click', () => {
      const unmask = amoApiSecretInput.type === 'password';
      amoApiSecretInput.type = unmask ? 'text' : 'password';
      btnToggleAmoSecret.setAttribute('aria-pressed', String(unmask));
      btnToggleAmoSecret.setAttribute('aria-label', unmask ? 'Hide API secret' : 'Show API secret');
      btnToggleAmoSecret.textContent = unmask ? 'Hide' : 'Show';
    });
  }

  if (amoForm) {
    amoForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (typeof browser === 'undefined' || !browser.storage || !browser.storage.local) return;
      const apiKey = amoApiKeyInput ? amoApiKeyInput.value.trim() : '';
      const apiSecret = amoApiSecretInput ? amoApiSecretInput.value.trim() : '';
      const autoSign = amoAutoSignInput ? amoAutoSignInput.checked : false;
      await browser.storage.local.set({
        amoApiKey: apiKey,
        amoApiSecret: apiSecret,
        amoAutoSign: autoSign
      });
      if (amoSaveStatus) {
        amoSaveStatus.textContent = 'Settings saved';
        setTimeout(() => { amoSaveStatus.textContent = ''; }, 2500);
      }
    });
  }

  if (btnClearAmo) {
    btnClearAmo.addEventListener('click', async () => {
      if (amoApiKeyInput) amoApiKeyInput.value = '';
      if (amoApiSecretInput) amoApiSecretInput.value = '';
      if (amoAutoSignInput) amoAutoSignInput.checked = false;
      if (typeof browser !== 'undefined' && browser.storage && browser.storage.local) {
        await browser.storage.local.remove(['amoApiKey', 'amoApiSecret', 'amoAutoSign']);
      }
      if (amoSaveStatus) {
        amoSaveStatus.textContent = 'Credentials cleared';
        setTimeout(() => { amoSaveStatus.textContent = ''; }, 2500);
      }
    });
  }

  function setActivePackage(name, filename, id) {
    const fn = filename || 'extension.xpi';
    const nm = name || 'Converted extension';
    packageNameEl.textContent = nm;
    packageFilenameEl.textContent = fn;
    stepFilenameEl.textContent = fn;
    dragFilenameEl.textContent = fn;

    if (packageBadgeEl) {
      packageBadgeEl.textContent = 'Ready to load';
    }

    if (id) {
      packageIdEl.textContent = id;
      packageIdRow.style.display = 'flex';
      if (packageJitRow && /^[a-p]{32}$/i.test(id)) {
        packageJitRow.style.display = 'flex';
      }
    } else if (packageIdRow) {
      packageIdEl.textContent = '';
      packageIdRow.style.display = 'none';
      if (packageJitRow) packageJitRow.style.display = 'none';
    }

    if (profileInstallCmdEl) {
      profileInstallCmdEl.textContent = `python3 scripts/install-to-profile.py ~/Downloads/${fn}`;
    }
  }

  // Hydrate active package if not in query parameters
  if (!paramXpi && !paramError && historyList.length > 0) {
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

  if (btnLaunchJit) {
    btnLaunchJit.addEventListener('click', async () => {
      const id = packageIdEl ? packageIdEl.textContent.trim() : '';
      if (!/^[a-p]{32}$/i.test(id)) return;
      btnLaunchJit.disabled = true;
      btnLaunchJit.textContent = 'Starting JIT...';
      try {
        const res = await browser.runtime.sendMessage({
          action: 'installJitExtension',
          extensionId: id.toLowerCase(),
          options: { openPopup: true }
        });
        btnLaunchJit.textContent = res && res.success ? 'Opened JIT host' : 'JIT failed';
      } catch (_) {
        btnLaunchJit.textContent = 'Run instantly in JIT host';
      } finally {
        btnLaunchJit.disabled = false;
      }
    });
  }

  // Render History Table
  function renderHistoryTable() {
    if (!historyTbody) return;

    if (historyList.length > 0) {
      historyTbody.textContent = '';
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

        const tdNotes = document.createElement('td');
        tdNotes.textContent = item.fixesSummary || 'Standard WebExtension';
        tdNotes.className = 'notes-cell';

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
        tr.appendChild(tdNotes);
        tr.appendChild(tdDate);

        historyTbody.appendChild(tr);
      }
    } else if (historyCountEl) {
      historyCountEl.textContent = '0 items';
    }
  }

  renderHistoryTable();

  if (typeof browser !== 'undefined' && browser.storage && browser.storage.onChanged) {
    browser.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes.conversionHistory) {
        historyList = Array.isArray(changes.conversionHistory.newValue)
          ? changes.conversionHistory.newValue
          : [];
        renderHistoryTable();
      }
    });
  }

  // ==========================================================================
  // Local File Drop & Conversion Handling
  // ==========================================================================

  function updateLocalProgress(percent, msg, logText = null, isError = false) {
    if (!localConvertStatus) return;
    localConvertStatus.style.display = 'block';

    const clamped = Math.min(100, Math.max(0, percent));
    if (localStatusBar) {
      localStatusBar.style.width = `${clamped}%`;
      localStatusBar.style.backgroundColor = isError ? 'var(--color-danger)' : 'var(--brand-color)';
    }
    if (localStatusPercent) localStatusPercent.textContent = `${clamped}%`;
    if (localStatusMsg) localStatusMsg.textContent = msg;

    if (logText && localStatusLogs) {
      const line = `[${new Date().toLocaleTimeString()}] ${logText}\n`;
      localStatusLogs.textContent += line;
      localStatusLogs.scrollTop = localStatusLogs.scrollHeight;
    }
  }

  if (paramError) {
    if (packageBadgeEl) {
      packageBadgeEl.textContent = 'Conversion failed';
    }
    updateLocalProgress(0, 'Conversion failed', paramError, true);
  }

  async function handleLocalFile(file) {
    if (!file) return;

    const lowerName = file.name.toLowerCase();
    if (!lowerName.endsWith('.crx') && !lowerName.endsWith('.zip')) {
      updateLocalProgress(0, 'Unsupported file format', 'Selected file must have a .crx or .zip extension', true);
      return;
    }

    const MAX_LOCAL_FILE_BYTES = 150 * 1024 * 1024;
    if (file.size > MAX_LOCAL_FILE_BYTES) {
      updateLocalProgress(0, 'File too large', `Selected file exceeds the 150 MB safety limit (${(file.size / (1024 * 1024)).toFixed(1)} MB)`, true);
      return;
    }

    if (typeof JSZip === 'undefined' || typeof Translator === 'undefined' || typeof CrxParser === 'undefined') {
      updateLocalProgress(0, 'Engine unavailable', 'Translation libraries are not loaded in this window', true);
      return;
    }

    if (localStatusLogs) localStatusLogs.textContent = '';
    updateLocalProgress(10, 'Reading file contents', `Loaded ${file.name} (${file.size} bytes)`);

    try {
      const buffer = await file.arrayBuffer();
      const header = new Uint8Array(buffer.slice(0, 4));

      let zipBuffer = null;
      const isCrx = header[0] === 0x43 && header[1] === 0x72 && header[2] === 0x32 && header[3] === 0x34; // 'Cr24'

      if (isCrx) {
        updateLocalProgress(30, 'Unpacking CRX archive', 'Parsing CRX binary header and extracting inner ZIP payload');
        zipBuffer = CrxParser.extractZipFromCrx(buffer);
      } else {
        updateLocalProgress(30, 'Reading ZIP archive', 'Reading raw ZIP archive buffer');
        zipBuffer = buffer;
      }

      updateLocalProgress(55, 'Inspecting manifest and source files', 'Parsing manifest.json and scanning code for API compatibility');
      const zip = (typeof FastZip !== 'undefined' && FastZip.loadAsync)
        ? await FastZip.loadAsync(zipBuffer, JSZip)
        : await JSZip.loadAsync(zipBuffer);
      const manifestEntry = zip.file('manifest.json');
      if (!manifestEntry) {
        throw new Error('Archive does not contain a manifest.json file');
      }

      const idMatch = file.name.match(/([a-p]{32})/i);
      const extId = idMatch ? idMatch[1].toLowerCase() : Translator.sanitizeIdentifier(file.name.replace(/\.(crx|zip)$/i, ''));

      updateLocalProgress(75, 'Translating extension', 'Transforming manifest, injecting Gecko ID, CSP rules, and runtime shims');
      const translation = await Translator.translateExtension(zip, extId);
      if (!translation.success) {
        if (!translation.compatible && translation.report && Array.isArray(translation.report.blockers) && translation.report.blockers.length > 0) {
          const blockerMsg = translation.report.blockers.map(b => b.title).join(', ');
          throw new Error(`Extension is not compatible with Firefox: ${blockerMsg}`);
        }
        throw new Error(translation.error || 'Translation failed');
      }

      updateLocalProgress(90, 'Packaging Firefox .xpi', `Preparing ${translation.filename} for download`);
      const xpiBlob = translation.output instanceof Blob
        ? translation.output
        : new Blob([translation.output], { type: 'application/x-xpinstall' });

      // Trigger browser download
      const dlUrl = URL.createObjectURL(xpiBlob);
      const a = document.createElement('a');
      a.href = dlUrl;
      a.download = translation.filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => { try { URL.revokeObjectURL(dlUrl); } catch (_) {} }, 60000);

      const resolvedGeckoId = translation.id || translation.geckoId;
      const recordId = idMatch ? extId : resolvedGeckoId;
      updateLocalProgress(100, 'Conversion complete', `Saved ${translation.filename} (${resolvedGeckoId}) to Downloads folder`);
      setActivePackage(translation.name, translation.filename, recordId);

      // Record in conversion history atomically via background service (fallback to fresh storage read)
      const warnCount = Array.isArray(translation.report?.warnings) ? translation.report.warnings.length : 0;
      const fixesSummary = warnCount > 0
        ? `${warnCount} shim${warnCount === 1 ? '' : 's'}`
        : 'Standard WebExtension';
      const newHistoryItem = {
        extensionId: recordId,
        name: translation.name,
        version: translation.version,
        filename: translation.filename,
        date: new Date().toISOString(),
        status: 'converted',
        fixesSummary
      };

      let recordedViaBg = false;
      if (typeof browser !== 'undefined' && browser.runtime && browser.runtime.sendMessage) {
        try {
          const res = await browser.runtime.sendMessage({ action: 'recordHistory', item: newHistoryItem });
          recordedViaBg = !!(res && res.success);
        } catch (_) {}
      }

      if (typeof browser !== 'undefined' && browser.storage && browser.storage.local) {
        const fresh = await browser.storage.local.get(['conversionHistory']);
        const baseList = Array.isArray(fresh.conversionHistory) ? fresh.conversionHistory : historyList;
        if (!recordedViaBg) {
          historyList = baseList.filter(existing => {
            if (recordId && existing.extensionId === recordId) return false;
            if (translation.filename && existing.filename === translation.filename) return false;
            return true;
          });
          historyList.unshift(newHistoryItem);
          if (historyList.length > 50) historyList.length = 50;
          await browser.storage.local.set({ conversionHistory: historyList });
        } else {
          historyList = baseList;
        }
      }
      renderHistoryTable();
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

    dropZone.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        localFileInput.click();
      }
    });

    localFileInput.addEventListener('change', () => {
      if (localFileInput.files && localFileInput.files.length > 0) {
        const picked = localFileInput.files[0];
        localFileInput.value = '';
        handleLocalFile(picked);
      }
    });
  }
});
