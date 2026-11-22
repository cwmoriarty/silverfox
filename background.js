/**
 * Silverfox Background Event Script
 * Coordinates CRX downloads, compatibility analysis, translation, and local Firefox installation.
 */

/* global JSZip, CrxParser, CompatibilityEngine, Translator */

// In-memory cache for extension evaluations to avoid duplicate downloads
const evaluationCache = new Map();
const MAX_CACHE_SIZE = 20;

// Binary buffer cache: prevents duplicate network fetches and disk buffer recreation
const bufferCache = new Map();
const MAX_BUFFER_CACHE_SIZE = 5;
const BUFFER_TTL_MS = 5 * 60 * 1000; // 5 minutes

/**
 * Creates a periodic keepalive pinger to prevent Firefox MV3 event pages from terminating
 * during long-running network downloads or CPU-heavy zip extractions.
 */
function createKeepAlive() {
  const timer = setInterval(() => {
    if (typeof browser !== 'undefined' && browser.runtime && browser.runtime.getPlatformInfo) {
      browser.runtime.getPlatformInfo().catch(() => {});
    }
  }, 4000);
  return () => clearInterval(timer);
}

/**
 * Retrieves a cached CRX buffer or fetches it from Google's update servers.
 */
async function getOrFetchCrxBuffer(extensionId, progressCallback) {
  const cached = bufferCache.get(extensionId);
  if (cached && (Date.now() - cached.timestamp < BUFFER_TTL_MS)) {
    if (progressCallback) {
      progressCallback({ status: 'cached', percent: 60, message: 'Using cached package binary' });
    }
    return cached.buffer;
  }
  const buffer = await CrxParser.fetchCrxBuffer(extensionId, progressCallback);
  if (bufferCache.size >= MAX_BUFFER_CACHE_SIZE) {
    const oldestKey = bufferCache.keys().next().value;
    bufferCache.delete(oldestKey);
  }
  bufferCache.set(extensionId, {
    timestamp: Date.now(),
    buffer
  });
  return buffer;
}

/**
 * Caches an evaluation result
 */
function cacheResult(extensionId, data) {
  if (evaluationCache.size >= MAX_CACHE_SIZE) {
    const oldestKey = evaluationCache.keys().next().value;
    evaluationCache.delete(oldestKey);
  }
  evaluationCache.set(extensionId, {
    timestamp: Date.now(),
    data
  });
}

/**
 * Handles checking compatibility of a Chrome extension.
 */
async function handleCheckCompatibility(extensionId) {
  if (evaluationCache.has(extensionId)) {
    const cached = evaluationCache.get(extensionId);
    // 15-minute cache
    if (Date.now() - cached.timestamp < 15 * 60 * 1000) {
      return { success: true, ...cached.data };
    }
  }

  const stopKeepAlive = createKeepAlive();
  try {
    const crxBuffer = await getOrFetchCrxBuffer(extensionId);
    const zipBytes = CrxParser.extractZipFromCrx(crxBuffer);
    const zip = await JSZip.loadAsync(zipBytes);

    const manifestFile = zip.file('manifest.json');
    if (!manifestFile) {
      return {
        success: false,
        error: 'manifest.json missing from Chrome CRX package.'
      };
    }

    const manifest = JSON.parse(await manifestFile.async('text'));
    const humanName = await Translator.resolveManifestString(manifest.name, zip, manifest) || manifest.name || 'Extension';
    const scanResults = await CompatibilityEngine.scanZipForApis(zip);
    const report = CompatibilityEngine.evaluateCompatibility(manifest, scanResults, humanName);

    const result = {
      extensionId,
      name: humanName,
      version: manifest.version || '1.0',
      compatible: report.compatible,
      report
    };

    cacheResult(extensionId, result);
    return { success: true, ...result };
  } catch (err) {
    console.error(`[Silverfox] Compatibility check error for ${extensionId}:`, err);
    return {
      success: false,
      extensionId,
      error: err.message || 'Failed to inspect extension.'
    };
  } finally {
    stopKeepAlive();
  }
}

/**
 * Handles converting and downloading the extension.
 */
async function handleConvertAndDownload(extensionId, options = {}, progressCallback) {
  const stopKeepAlive = createKeepAlive();
  try {
    if (progressCallback) {
      progressCallback({
        status: 'starting',
        percent: 5,
        message: 'Connecting to Chrome update server'
      });
    }

    const crxBuffer = await getOrFetchCrxBuffer(extensionId, progressCallback);

    if (progressCallback) {
      progressCallback({
        status: 'unpacking',
        percent: 65,
        message: 'Unpacking CRX container and extracting archive'
      });
    }

    const zipBytes = CrxParser.extractZipFromCrx(crxBuffer);
    const zip = await JSZip.loadAsync(zipBytes);

    if (progressCallback) {
      progressCallback({
        status: 'translating',
        percent: 75,
        message: 'Analyzing compatibility and translating Manifest V3'
      });
    }

    const translation = await Translator.translateExtension(zip, extensionId, options);

    if (!translation.success) {
      return {
        success: false,
        compatible: false,
        report: translation.report,
        name: translation.name,
        error: translation.error
      };
    }

    if (progressCallback) {
      progressCallback({
        status: 'packaging',
        percent: 90,
        message: 'Packaging translated WebExtension into .xpi'
      });
    }

    // Initiate browser download
    const blob = translation.output instanceof Blob
      ? translation.output
      : new Blob([translation.output], { type: 'application/x-xpinstall' });

    const downloadUrl = URL.createObjectURL(blob);
    let downloadId = null;

    if (typeof browser !== 'undefined' && browser.downloads && browser.downloads.download) {
      try {
        downloadId = await browser.downloads.download({
          url: downloadUrl,
          filename: translation.filename,
          saveAs: false
        });
      } catch (dlErr) {
        console.warn('[Silverfox] browser.downloads.download failed, falling back:', dlErr);
      }
    }

    // Revoke object URL after 60 seconds to prevent memory leaks
    setTimeout(() => {
      try { URL.revokeObjectURL(downloadUrl); } catch (_) {}
    }, 60000);

    // Automatically open Firefox add-on loader screen where the user points to the file
    let loaderTabOpened = false;
    if (typeof browser !== 'undefined' && browser.tabs && browser.tabs.create) {
      try {
        const loaderUrl = browser.runtime.getURL(
          `loader/loader.html?xpi=${encodeURIComponent(translation.filename)}&name=${encodeURIComponent(translation.name)}&id=${encodeURIComponent(extensionId)}`
        );
        await browser.tabs.create({
          url: loaderUrl,
          active: true
        });
        loaderTabOpened = true;
      } catch (tabErr) {
        console.warn('[Silverfox] Could not auto-open loader tab:', tabErr);
      }
    }

    // Save to history in storage
    await recordConversionHistory({
      extensionId,
      name: translation.name,
      version: translation.version,
      filename: translation.filename,
      date: new Date().toISOString(),
      status: 'converted'
    });

    return {
      success: true,
      compatible: true,
      downloadId,
      downloadUrl, // can be used by content script for fallback link
      filename: translation.filename,
      name: translation.name,
      version: translation.version,
      geckoId: translation.id,
      report: translation.report,
      loaderTabOpened
    };
  } catch (err) {
    console.error(`[Silverfox] Conversion error for ${extensionId}:`, err);
    return {
      success: false,
      error: err.message || 'Failed to convert extension.'
    };
  } finally {
    stopKeepAlive();
  }
}

/**
 * Checks Chrome Web Store for the latest published version of an extension.
 * Performs a zero-download HEAD request against Google's update endpoint.
 */
async function checkLatestVersion(extensionId) {
  try {
    const url = CrxParser.buildCrxDownloadUrl(extensionId);
    const response = await fetch(url, { method: 'HEAD', redirect: 'manual' });
    const location = response.headers.get('location');
    if (!location) return null;
    const match = location.match(/_([0-9]+)_([0-9]+)_([0-9]+)(?:_([0-9]+))?\.crx/);
    if (match) {
      return [match[1], match[2], match[3]].join('.') + (match[4] && match[4] !== '0' ? '.' + match[4] : '');
    }
  } catch (e) {
    console.warn(`[Silverfox] Update check failed for ${extensionId}:`, e.message);
  }
  return null;
}

/**
 * Version comparator helper. Returns true if remote is strictly newer than local.
 */
function isNewerVersion(remote, local) {
  if (!remote || !local) return false;
  const rParts = remote.split('.').map(n => parseInt(n, 10) || 0);
  const lParts = local.split('.').map(n => parseInt(n, 10) || 0);
  const len = Math.max(rParts.length, lParts.length);
  for (let i = 0; i < len; i++) {
    const r = rParts[i] || 0;
    const l = lParts[i] || 0;
    if (r > l) return true;
    if (r < l) return false;
  }
  return false;
}

/**
 * Scans recent conversion history to check if newer versions are available on the Chrome Web Store.
 */
async function checkForHistoryUpdates() {
  if (typeof browser === 'undefined' || !browser.storage) return [];
  try {
    const data = await browser.storage.local.get('conversionHistory');
    const history = Array.isArray(data.conversionHistory) ? data.conversionHistory : [];
    const updates = [];
    const seenIds = new Set();

    for (const item of history.slice(0, 10)) {
      if (!item.extensionId || !item.version) continue;
      if (!/^[a-p]{32}$/i.test(item.extensionId)) continue;
      if (seenIds.has(item.extensionId)) continue;
      seenIds.add(item.extensionId);

      const latest = await checkLatestVersion(item.extensionId);
      if (latest && isNewerVersion(latest, item.version)) {
        updates.push({
          extensionId: item.extensionId,
          name: item.name,
          currentVersion: item.version,
          latestVersion: latest
        });
      }
    }
    await browser.storage.local.set({ availableUpdates: updates });
    return updates;
  } catch (err) {
    console.error('[Silverfox] Error checking for history updates:', err);
    return [];
  }
}

/**
 * Appends to conversion history in browser.storage.local, deduplicating previous versions
 * of the same extension and clearing any resolved update notification.
 */
async function recordConversionHistory(item) {
  if (typeof browser === 'undefined' || !browser.storage) return;
  try {
    const data = await browser.storage.local.get(['conversionHistory', 'availableUpdates']);
    const rawHistory = Array.isArray(data.conversionHistory) ? data.conversionHistory : [];
    const history = rawHistory.filter(existing => {
      if (item.extensionId && existing.extensionId === item.extensionId) return false;
      if (!item.extensionId && item.filename && existing.filename === item.filename) return false;
      return true;
    });
    history.unshift(item);
    if (history.length > 50) history.length = 50;

    const updates = Array.isArray(data.availableUpdates)
      ? data.availableUpdates.filter(u => u.extensionId !== item.extensionId)
      : [];

    await browser.storage.local.set({
      conversionHistory: history,
      availableUpdates: updates
    });
  } catch (e) {
    console.error('[Silverfox] Error saving conversion history:', e);
  }
}

/**
 * Persistent Port Connection Dispatcher
 * Keeps background event page active and streams real-time progress events.
 */
if (typeof browser !== 'undefined' && browser.runtime && browser.runtime.onConnect) {
  browser.runtime.onConnect.addListener((port) => {
    if (port.name !== 'silverfox-convert') return;

    const stopKeepAlive = createKeepAlive();

    port.onMessage.addListener(async (msg) => {
      if (msg && msg.action === 'convertAndDownload') {
        try {
          const onProgress = (prog) => {
            try {
              port.postMessage({ type: 'progress', ...prog });
            } catch (_) {}
          };
          const result = await handleConvertAndDownload(msg.extensionId, msg.options, onProgress);
          port.postMessage({ type: 'result', ...result });
        } catch (err) {
          port.postMessage({ type: 'result', success: false, error: err.message });
        }
      }
    });

    port.onDisconnect.addListener(() => {
      stopKeepAlive();
    });
  });
}

/**
 * One-Shot Message Dispatcher
 */
browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.action) return false;

  switch (message.action) {
    case 'checkCompatibility':
      handleCheckCompatibility(message.extensionId)
        .then(sendResponse)
        .catch(err => sendResponse({ success: false, error: err.message }));
      return true; // Keep message channel open for async response

    case 'convertAndDownload':
      handleConvertAndDownload(message.extensionId, message.options)
        .then(sendResponse)
        .catch(err => sendResponse({ success: false, error: err.message }));
      return true;

    case 'openDebugger':
    case 'openLoader': {
      const q = [];
      if (message.filename) q.push(`xpi=${encodeURIComponent(message.filename)}`);
      if (message.name) q.push(`name=${encodeURIComponent(message.name)}`);
      if (message.extensionId) q.push(`id=${encodeURIComponent(message.extensionId)}`);
      const qs = q.length > 0 ? `?${q.join('&')}` : '';
      const loaderUrl = browser.runtime.getURL(`loader/loader.html${qs}`);
      browser.tabs.create({ url: loaderUrl, active: true })
        .then(() => sendResponse({ success: true, url: loaderUrl }))
        .catch(err => {
          console.error('[Silverfox] Could not open loader tab:', err);
          sendResponse({ success: false, error: err.message });
        });
      return true;
    }

    case 'getHistory':
      if (typeof browser !== 'undefined' && browser.storage) {
        browser.storage.local.get(['conversionHistory', 'availableUpdates'])
          .then(data => sendResponse({
            success: true,
            history: data.conversionHistory || [],
            updates: data.availableUpdates || []
          }))
          .catch(err => sendResponse({ success: false, error: err.message }));
        return true;
      }
      sendResponse({ success: true, history: [], updates: [] });
      return false;

    case 'checkForUpdates':
      checkForHistoryUpdates()
        .then(updates => sendResponse({ success: true, updates }))
        .catch(err => sendResponse({ success: false, error: err.message }));
      return true;

    default:
      sendResponse({ success: false, error: `Unknown action "${message.action}"` });
      return false;
  }
});

// ============================================================================
// Section 7: Context Menu Integration
// ============================================================================

const menusApi = (typeof browser !== 'undefined' && (browser.menus || browser.contextMenus)) || null;

function setupContextMenu() {
  if (!menusApi || !menusApi.create) return;

  try {
    menusApi.removeAll().then(() => {
      menusApi.create({
        id: 'silverfox-convert-context-menu',
        title: 'Convert Chrome extension with Silverfox',
        contexts: ['link'],
        targetUrlPatterns: [
          '*://chromewebstore.google.com/detail/*',
          '*://chrome.google.com/webstore/detail/*'
        ]
      }, () => {
        if (typeof browser !== 'undefined' && browser.runtime && browser.runtime.lastError) {
          console.warn('[Silverfox] Context menu notice:', browser.runtime.lastError);
        }
      });
    }).catch(err => {
      console.warn('[Silverfox] Could not initialize context menu:', err);
    });
  } catch (err) {
    console.warn('[Silverfox] Context menu setup error:', err);
  }
}

setupContextMenu();

if (menusApi && menusApi.onClicked) {
  menusApi.onClicked.addListener(async (info) => {
    if (info.menuItemId === 'silverfox-convert-context-menu' && info.linkUrl) {
      const match = info.linkUrl.match(/(?:detail\/)(?:[^\/\?\#]+\/)?([a-p]{32})/i);
      if (match && match[1]) {
        const extensionId = match[1].toLowerCase();
        console.info(`[Silverfox] Context menu initiated conversion for ID: ${extensionId}`);
        try {
          const result = await handleConvertAndDownload(extensionId);
          if (!result || !result.success) {
            const blockerMsg = result?.report?.blockers?.length
              ? `${result.error || 'Incompatible'}: ${result.report.blockers.map(b => b.title).join(', ')}`
              : (result?.error || 'Conversion failed');
            if (typeof browser !== 'undefined' && browser.tabs && browser.tabs.create) {
              const errUrl = browser.runtime.getURL(
                `loader/loader.html?error=${encodeURIComponent(blockerMsg)}&name=${encodeURIComponent(result?.name || extensionId)}&id=${encodeURIComponent(extensionId)}`
              );
              await browser.tabs.create({ url: errUrl, active: true });
            }
          }
        } catch (err) {
          console.error('[Silverfox] Context menu conversion error:', err);
        }
      }
    }
  });
}

console.info('[Silverfox] Background service initialized.');
