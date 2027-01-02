/**
 * Silverfox Background Event Script
 * Coordinates CRX downloads, compatibility analysis, translation, and local Firefox installation.
 */

/* global JSZip, FastZip, CrxParser, CompatibilityEngine, Translator, JitHost */

// Serialized storage mutation queue to prevent read-modify-write races
let storageQueue = Promise.resolve();
function enqueueStorageOp(fn) {
  const next = storageQueue.then(fn, fn);
  storageQueue = next.catch(() => {});
  return next;
}

// Lightweight in-memory JIT cache so tabs.onUpdated does zero storage I/O when no JIT CSS rules exist
let jitMapCache = null;
let hasJitCssRules = false;

function refreshJitCssFlag(map) {
  hasJitCssRules = false;
  if (!map || typeof map !== 'object') return;
  for (const b of Object.values(map)) {
    if (b && b.enabled && Array.isArray(b.contentScripts) && b.contentScripts.some(cs => Array.isArray(cs.cssCodes) && cs.cssCodes.length > 0)) {
      hasJitCssRules = true;
      return;
    }
  }
}

async function getJitMapCached() {
  if (jitMapCache !== null) return jitMapCache;
  if (typeof browser === 'undefined' || !browser.storage || !browser.storage.local) {
    jitMapCache = {};
    hasJitCssRules = false;
    return jitMapCache;
  }
  const data = await browser.storage.local.get(JitHost.STORAGE_KEY_EXTENSIONS);
  jitMapCache = (data && data[JitHost.STORAGE_KEY_EXTENSIONS] && typeof data[JitHost.STORAGE_KEY_EXTENSIONS] === 'object')
    ? data[JitHost.STORAGE_KEY_EXTENSIONS]
    : {};
  refreshJitCssFlag(jitMapCache);
  return jitMapCache;
}

if (typeof browser !== 'undefined' && browser.storage && browser.storage.onChanged) {
  browser.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes && changes[JitHost.STORAGE_KEY_EXTENSIONS]) {
      const next = changes[JitHost.STORAGE_KEY_EXTENSIONS].newValue;
      jitMapCache = (next && typeof next === 'object') ? next : {};
      refreshJitCssFlag(jitMapCache);
    }
  });
}

const NATIVE_HOST_NAME = 'com.cwmoriarty.silverfox_installer';

// In-memory + versioned persistent cache for extension evaluations across MV3 event-page restarts
const evaluationCache = new Map();
const MAX_CACHE_SIZE = 100;
const EVALUATION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const EVAL_STORAGE_KEY = 'silverfoxEvalCacheV1';
const ENGINE_VERSION = (typeof browser !== 'undefined' && browser.runtime && typeof browser.runtime.getManifest === 'function')
  ? (browser.runtime.getManifest()?.version || '1.1.2')
  : '1.1.2';
let evalCacheHydratePromise = null;

// In-flight deduplication maps so rapid SPA nav or double clicks never fire duplicate CRX downloads
const inFlightBuffers = new Map();
const inFlightChecks = new Map();

function hydrateEvaluationCache() {
  if (evalCacheHydratePromise) return evalCacheHydratePromise;
  evalCacheHydratePromise = (async () => {
    if (typeof browser === 'undefined' || !browser.storage || !browser.storage.local) return;
    try {
      const raw = await browser.storage.local.get(EVAL_STORAGE_KEY);
      const saved = raw && raw[EVAL_STORAGE_KEY];
      if (saved && typeof saved === 'object') {
        const now = Date.now();
        let pruned = false;
        for (const [id, entry] of Object.entries(saved)) {
          if (
            entry &&
            entry.timestamp &&
            entry.engineVersion === ENGINE_VERSION &&
            now - entry.timestamp < EVALUATION_TTL_MS &&
            entry.data
          ) {
            evaluationCache.set(id, entry);
          } else {
            pruned = true;
          }
        }
        if (pruned) persistEvaluationCache();
      }
    } catch (_) {}
  })();
  return evalCacheHydratePromise;
}

function persistEvaluationCache() {
  if (typeof browser === 'undefined' || !browser.storage || !browser.storage.local) return;
  enqueueStorageOp(async () => {
    const obj = {};
    for (const [id, entry] of evaluationCache.entries()) {
      // Omit large file-index arrays from persisted storage to keep local storage compact
      const slimData = entry.data && entry.data.report
        ? {
            ...entry.data,
            report: { ...entry.data.report, jsScanCompleted: false, chromeExtRefFiles: null }
          }
        : entry.data;
      obj[id] = { timestamp: entry.timestamp, engineVersion: ENGINE_VERSION, data: slimData };
    }
    await browser.storage.local.set({ [EVAL_STORAGE_KEY]: obj }).catch(() => {});
  });
}

// Binary buffer cache: prevents duplicate network fetches while enforcing a strict byte ceiling
const bufferCache = new Map();
const MAX_BUFFER_CACHE_SIZE = 5;
const MAX_BUFFER_CACHE_BYTES = 50 * 1024 * 1024; // 50 MB total byte budget
const BUFFER_TTL_MS = 5 * 60 * 1000; // 5 minutes
let bufferCacheBytes = 0;

function pruneExpiredBuffers(now = Date.now()) {
  for (const [key, entry] of bufferCache.entries()) {
    if (now - entry.timestamp >= BUFFER_TTL_MS) {
      bufferCacheBytes -= entry.byteLength;
      bufferCache.delete(key);
    }
  }
  if (bufferCacheBytes < 0) bufferCacheBytes = 0;
}

// Reference-counted keepalive pinger so concurrent jobs share one timer and release cleanly
let activeKeepAliveCount = 0;
let keepAliveInterval = null;

/**
 * Acquires a reference to the periodic keepalive pinger preventing Firefox MV3 event pages
 * from terminating during long-running network downloads or zip extractions.
 */
function createKeepAlive() {
  activeKeepAliveCount++;
  if (!keepAliveInterval) {
    keepAliveInterval = setInterval(() => {
      if (typeof browser !== 'undefined' && browser.runtime && browser.runtime.getPlatformInfo) {
        browser.runtime.getPlatformInfo().catch(() => {});
      }
    }, 4000);
  }
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    activeKeepAliveCount = Math.max(0, activeKeepAliveCount - 1);
    if (activeKeepAliveCount === 0 && keepAliveInterval) {
      clearInterval(keepAliveInterval);
      keepAliveInterval = null;
    }
  };
}

// Track active download blob URLs so they are revoked only once Firefox finishes writing
const pendingDownloadUrls = new Map();

if (typeof browser !== 'undefined' && browser.downloads && browser.downloads.onChanged) {
  browser.downloads.onChanged.addListener((delta) => {
    if (!delta || !pendingDownloadUrls.has(delta.id)) return;
    const state = delta.state && delta.state.current;
    if (state === 'complete' || state === 'interrupted') {
      const entry = pendingDownloadUrls.get(delta.id);
      pendingDownloadUrls.delete(delta.id);
      clearTimeout(entry.fallbackTimer);
      entry.stopKeepAlive();
      try { URL.revokeObjectURL(entry.url); } catch (_) {}
    }
  });
}

function registerDownloadCleanup(downloadId, downloadUrl) {
  if (downloadId === null || downloadId === undefined) {
    try { URL.revokeObjectURL(downloadUrl); } catch (_) {}
    return;
  }
  const stopDlKeepAlive = createKeepAlive();
  const fallbackTimer = setTimeout(() => {
    if (pendingDownloadUrls.has(downloadId)) {
      pendingDownloadUrls.delete(downloadId);
      stopDlKeepAlive();
      try { URL.revokeObjectURL(downloadUrl); } catch (_) {}
    }
  }, 10 * 60 * 1000);

  pendingDownloadUrls.set(downloadId, {
    url: downloadUrl,
    fallbackTimer,
    stopKeepAlive: stopDlKeepAlive
  });
}

/**
 * Retrieves a cached CRX buffer or fetches it from Chrome or Edge update servers.
 */
async function getOrFetchCrxBuffer(extensionId, progressCallback, store = 'auto') {
  pruneExpiredBuffers();
  const cacheKey = `${store}:${extensionId}`;
  const cached = bufferCache.get(cacheKey) || (store === 'auto' ? (bufferCache.get(`chrome:${extensionId}`) || bufferCache.get(`edge:${extensionId}`)) : null);
  if (cached) {
    if (progressCallback) {
      progressCallback({ status: 'cached', percent: 60, message: 'Using cached package binary' });
    }
    return cached.buffer;
  }

  const existingFlight = inFlightBuffers.get(cacheKey) ||
    (store === 'auto' ? (inFlightBuffers.get(`chrome:${extensionId}`) || inFlightBuffers.get(`edge:${extensionId}`)) : null);
  if (existingFlight) {
    if (typeof progressCallback === 'function') {
      existingFlight.listeners.add(progressCallback);
    }
    return existingFlight.promise;
  }

  const listeners = new Set();
  if (typeof progressCallback === 'function') listeners.add(progressCallback);
  const fanOutProgress = (prog) => {
    for (const fn of listeners) {
      try { fn(prog); } catch (_) {}
    }
  };

  const fetchPromise = (async () => {
    const buffer = await CrxParser.fetchCrxBuffer(extensionId, fanOutProgress, { store });
    const resolvedStore = buffer.__silverfoxStore || (store === 'edge' ? 'edge' : 'chrome');
    const resolvedKey = `${resolvedStore}:${extensionId}`;
    const byteLength = buffer ? buffer.byteLength : 0;

    if (byteLength > 0 && byteLength <= MAX_BUFFER_CACHE_BYTES) {
      while (
        bufferCache.size >= MAX_BUFFER_CACHE_SIZE ||
        (bufferCache.size > 0 && bufferCacheBytes + byteLength > MAX_BUFFER_CACHE_BYTES)
      ) {
        const oldestKey = bufferCache.keys().next().value;
        const oldest = bufferCache.get(oldestKey);
        if (oldest) bufferCacheBytes -= oldest.byteLength;
        bufferCache.delete(oldestKey);
      }
      bufferCache.set(resolvedKey, {
        timestamp: Date.now(),
        byteLength,
        buffer
      });
      bufferCacheBytes += byteLength;
    }
    return buffer;
  })();

  inFlightBuffers.set(cacheKey, { promise: fetchPromise, listeners });
  try {
    return await fetchPromise;
  } finally {
    inFlightBuffers.delete(cacheKey);
  }
}

function getCachedEvaluation(extensionId) {
  const cached = evaluationCache.get(extensionId);
  if (!cached) return null;
  if (Date.now() - cached.timestamp >= EVALUATION_TTL_MS) {
    evaluationCache.delete(extensionId);
    return null;
  }
  return cached.data;
}

/**
 * Caches an evaluation result
 */
function cacheResult(extensionId, data) {
  if (evaluationCache.has(extensionId)) {
    evaluationCache.delete(extensionId);
  } else if (evaluationCache.size >= MAX_CACHE_SIZE) {
    const oldestKey = evaluationCache.keys().next().value;
    evaluationCache.delete(oldestKey);
  }
  evaluationCache.set(extensionId, {
    timestamp: Date.now(),
    data
  });
  persistEvaluationCache();
}

/**
 * Summarizes applied manifest fixes and shims for conversion history display.
 */
function summarizeReportFixes(report, forced = false, signed = false, extraTag = '') {
  const tags = [];
  if (extraTag) tags.push(extraTag);
  if (signed) tags.push('AMO signed');
  if (forced) tags.push('Forced build');
  if (report && Array.isArray(report.warnings) && report.warnings.length > 0) {
    tags.push(`${report.warnings.length} shim${report.warnings.length === 1 ? '' : 's'}`);
  }
  if (report && Array.isArray(report.fixesApplied) && report.fixesApplied.some(f => f.id === 'CONVERT_SERVICE_WORKER')) {
    tags.push('MV3 worker');
  }
  return tags.length > 0 ? tags.join(', ') : 'Standard WebExtension';
}

function uint8ToStandardBase64(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(u8).toString('base64');
  }
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < u8.length; i += step) {
    binary += String.fromCharCode.apply(null, u8.subarray(i, i + step));
  }
  return btoa(binary);
}

async function probeNativeInstaller() {
  if (typeof browser === 'undefined' || !browser.runtime || typeof browser.runtime.sendNativeMessage !== 'function') {
    return { available: false, permissionGranted: false, reason: 'sendNativeMessage unavailable' };
  }
  let permGranted = true;
  if (browser.permissions && typeof browser.permissions.contains === 'function') {
    try {
      permGranted = await browser.permissions.contains({ permissions: ['nativeMessaging'] });
    } catch (_) {
      permGranted = false;
    }
  }
  if (!permGranted) {
    return { available: false, permissionGranted: false, reason: 'nativeMessaging permission not granted' };
  }
  try {
    const res = await browser.runtime.sendNativeMessage(NATIVE_HOST_NAME, { action: 'ping' });
    if (res && res.ok) {
      return {
        available: true,
        permissionGranted: true,
        version: res.version || ENGINE_VERSION,
        profileDir: res.profileDir || null
      };
    }
    return { available: false, permissionGranted: true, reason: (res && res.error) || 'Host did not acknowledge ping' };
  } catch (err) {
    return { available: false, permissionGranted: true, reason: err.message };
  }
}

async function installViaNativeHost(xpiBytes, geckoId) {
  if (typeof browser === 'undefined' || !browser.runtime || typeof browser.runtime.sendNativeMessage !== 'function') {
    return null;
  }
  if (browser.permissions && typeof browser.permissions.contains === 'function') {
    const granted = await browser.permissions.contains({ permissions: ['nativeMessaging'] }).catch(() => false);
    if (!granted) return null;
  }
  const u8 = xpiBytes instanceof Blob
    ? new Uint8Array(await xpiBytes.arrayBuffer())
    : (xpiBytes instanceof Uint8Array ? xpiBytes : new Uint8Array(xpiBytes));
  // Native messaging frames cap at 64 MB; base64 adds 33% overhead, so fall back to Downloads above 45 MB
  if (u8.byteLength > 45 * 1024 * 1024) {
    return null;
  }
  const resp = await browser.runtime.sendNativeMessage(NATIVE_HOST_NAME, {
    action: 'installXpi',
    geckoId,
    xpiBase64: uint8ToStandardBase64(u8)
  });
  if (!resp || !resp.ok) {
    throw new Error((resp && resp.error) || 'Native profile installation failed');
  }
  return resp;
}

/**
 * Normalizes an extension title to its core brand prefix for Mozilla Add-ons matching.
 */
function normalizeBrandTitle(title) {
  return String(title || '')
    .split(/[:\-–—|(\[]/)[0]
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * Queries Mozilla Add-ons API v5 to detect whether an official Firefox build already exists.
 */
async function lookupOfficialAmoAddon(humanName) {
  const brand = normalizeBrandTitle(humanName);
  if (!brand || brand.length < 3 || brand === 'extension') return null;
  try {
    const fetchOpts = { headers: { 'Accept': 'application/json' } };
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      fetchOpts.signal = AbortSignal.timeout(3000);
    }
    const url = `https://addons.mozilla.org/api/v5/addons/search/?q=${encodeURIComponent(brand)}&app=firefox&type=extension&page_size=4`;
    const res = await fetch(url, fetchOpts);
    if (!res.ok) return null;
    const data = await res.json();
    const results = Array.isArray(data && data.results) ? data.results : [];
    for (const item of results) {
      if (!item || (item.average_daily_users || 0) < 500) continue;
      let amoName = '';
      if (typeof item.name === 'string') {
        amoName = item.name;
      } else if (item.name && typeof item.name === 'object') {
        amoName = item.name['en-US'] || item.name.en || Object.values(item.name)[0] || '';
      }
      if (normalizeBrandTitle(amoName) === brand) {
        return {
          name: amoName,
          url: item.url || `https://addons.mozilla.org/firefox/addon/${item.slug}/`,
          users: item.average_daily_users || 0
        };
      }
    }
  } catch (_) {}
  return null;
}

function toBase64Url(bytes) {
  let binary = '';
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < u8.length; i++) {
    binary += String.fromCharCode(u8[i]);
  }
  const b64 = typeof btoa === 'function' ? btoa(binary) : Buffer.from(u8).toString('base64');
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/**
 * Generates an HS256 JWT for authenticating requests to Mozilla AMO API v5 using Web Crypto.
 */
async function createAmoJwt(issuer, secret, nowSec = Math.floor(Date.now() / 1000)) {
  const cryptoObj = globalThis.crypto;
  if (!cryptoObj || !cryptoObj.subtle) {
    throw new Error('Web Crypto API unavailable for AMO signing.');
  }
  const enc = new TextEncoder();
  const header = toBase64Url(enc.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const jti = typeof cryptoObj.randomUUID === 'function'
    ? cryptoObj.randomUUID()
    : toBase64Url(cryptoObj.getRandomValues(new Uint8Array(16)));
  const payload = toBase64Url(enc.encode(JSON.stringify({
    iss: String(issuer).trim(),
    jti,
    iat: nowSec,
    exp: nowSec + 180
  })));
  const signingInput = `${header}.${payload}`;
  const key = await cryptoObj.subtle.importKey(
    'raw',
    enc.encode(String(secret).trim()),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await cryptoObj.subtle.sign('HMAC', key, enc.encode(signingInput));
  return `${signingInput}.${toBase64Url(sig)}`;
}

/**
 * Uploads and signs an unlisted .xpi via Mozilla AMO API v5, returning the signed download URL.
 */
async function signXpiWithAmo(xpiBlob, filename, geckoId, version, creds, progressCallback) {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const authHeader = async () => ({ Authorization: `JWT ${await createAmoJwt(creds.apiKey, creds.apiSecret)}` });
  const withTimeout = (opts) => {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      return { ...opts, signal: AbortSignal.timeout(30000) };
    }
    return opts;
  };

  if (progressCallback) {
    progressCallback({ status: 'signing', percent: 92, message: 'Uploading package to Mozilla AMO for unlisted signing' });
  }

  const form = new FormData();
  form.append('upload', xpiBlob, filename);
  form.append('channel', 'unlisted');

  const upRes = await fetch('https://addons.mozilla.org/api/v5/addons/upload/', withTimeout({
    method: 'POST',
    headers: await authHeader(),
    body: form
  }));
  if (!upRes.ok) {
    throw new Error(`AMO upload rejected (HTTP ${upRes.status})`);
  }
  const upData = await upRes.json();
  const uploadUuid = upData.uuid;
  if (!uploadUuid) throw new Error('AMO upload response missing UUID');

  let uploadProcessed = false;
  for (let attempt = 0; attempt < 20; attempt++) {
    await sleep(2500);
    const pollRes = await fetch(`https://addons.mozilla.org/api/v5/addons/upload/${encodeURIComponent(uploadUuid)}/`, withTimeout({
      headers: await authHeader()
    }));
    if (!pollRes.ok) continue;
    const pollData = await pollRes.json();
    if (pollData.processed) {
      if (!pollData.valid) {
        const msg = pollData.validation?.messages?.[0]?.message || 'AMO validation failed';
        throw new Error(`AMO validation error: ${msg}`);
      }
      uploadProcessed = true;
      break;
    }
  }
  if (!uploadProcessed) {
    throw new Error('Timed out waiting for Mozilla AMO upload validation');
  }

  if (progressCallback) {
    progressCallback({ status: 'signing', percent: 96, message: 'Awaiting signed Firefox package from Mozilla AMO' });
  }

  const verUrl = `https://addons.mozilla.org/api/v5/addons/addon/${encodeURIComponent(geckoId)}/versions/${encodeURIComponent(version)}/`;
  let verRes = await fetch(verUrl, withTimeout({
    method: 'PUT',
    headers: { ...(await authHeader()), 'Content-Type': 'application/json' },
    body: JSON.stringify({ upload: uploadUuid })
  }));
  if (verRes.status === 404) {
    verRes = await fetch('https://addons.mozilla.org/api/v5/addons/addon/', withTimeout({
      method: 'POST',
      headers: { ...(await authHeader()), 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: { upload: uploadUuid } })
    }));
  }
  if (!verRes.ok) {
    throw new Error(`AMO version creation failed (HTTP ${verRes.status})`);
  }

  for (let attempt = 0; attempt < 20; attempt++) {
    await sleep(2500);
    const checkRes = await fetch(verUrl, withTimeout({ headers: await authHeader() }));
    if (!checkRes.ok) continue;
    const checkData = await checkRes.json();
    if (checkData && checkData.file && checkData.file.url) {
      const fileUrl = String(checkData.file.url);
      if (!/^https:\/\//i.test(fileUrl)) {
        throw new Error('AMO returned a non-HTTPS download URL');
      }
      return fileUrl;
    }
  }
  throw new Error('Timed out waiting for Mozilla AMO signature');
}

globalThis.SilverfoxAmo = { createAmoJwt, signXpiWithAmo, lookupOfficialAmoAddon };

function syncUpdateBadge(updates) {
  if (typeof browser === 'undefined' || !browser.action || !browser.action.setBadgeText) return;
  const count = Array.isArray(updates) ? updates.length : 0;
  try {
    browser.action.setBadgeText({ text: count > 0 ? String(count) : '' }).catch(() => {});
    if (count > 0 && browser.action.setBadgeBackgroundColor) {
      browser.action.setBadgeBackgroundColor({ color: '#2d6a4f' }).catch(() => {});
    }
  } catch (_) {}
}

/**
 * Handles checking compatibility of a Chrome or Edge extension.
 */
async function handleCheckCompatibility(extensionId, store = 'auto') {
  await hydrateEvaluationCache();
  const cachedData = getCachedEvaluation(extensionId);
  if (cachedData) {
    return { success: true, ...cachedData };
  }

  const flightKey = `${store}:${extensionId}`;
  if (inFlightChecks.has(flightKey)) {
    return inFlightChecks.get(flightKey);
  }

  const checkPromise = (async () => {
    const stopKeepAlive = createKeepAlive();
    try {
      const crxBuffer = await getOrFetchCrxBuffer(extensionId, null, store);
      const resolvedStore = crxBuffer.__silverfoxStore || (store === 'edge' ? 'edge' : 'chrome');
      const zipBytes = CrxParser.extractZipFromCrx(crxBuffer);
      const zip = (typeof FastZip !== 'undefined' && FastZip.loadAsync)
        ? await FastZip.loadAsync(zipBytes, JSZip)
        : await JSZip.loadAsync(zipBytes);

      const manifestFile = zip.file('manifest.json');
      if (!manifestFile) {
        return {
          success: false,
          error: 'manifest.json missing from CRX package.'
        };
      }

      const manifest = JSON.parse(await manifestFile.async('text'));
      const humanName = await Translator.resolveManifestString(manifest.name, zip, manifest) || manifest.name || 'Extension';
      const fastFatal = CompatibilityEngine.hasFatalManifestBlockers
        ? CompatibilityEngine.hasFatalManifestBlockers(manifest)
        : false;
      const [scanResults, amoAddon] = await Promise.all([
        CompatibilityEngine.scanZipForApis(zip, { skipJsScan: fastFatal }),
        lookupOfficialAmoAddon(humanName)
      ]);
      const report = CompatibilityEngine.evaluateCompatibility(manifest, scanResults, humanName);

      const result = {
        extensionId,
        store: resolvedStore,
        name: humanName,
        version: manifest.version || '1.0',
        compatible: report.compatible,
        report,
        amoAddon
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
  })();

  inFlightChecks.set(flightKey, checkPromise);
  try {
    return await checkPromise;
  } finally {
    inFlightChecks.delete(flightKey);
  }
}

/**
 * Installs a Chrome/Edge extension into Silverfox's in-browser JIT Virtual Extension Host
 * (zero .xpi signing and zero browser restart required).
 */
async function handleInstallJitExtension(extensionId, options = {}, progressCallback) {
  await hydrateEvaluationCache();
  const stopKeepAlive = createKeepAlive();
  try {
    const requestedStore = (options && options.store) || 'auto';
    const cachedEval = getCachedEvaluation(extensionId);

    if (progressCallback) {
      progressCallback({ status: 'starting', percent: 10, message: 'Fetching package for JIT virtual host' });
    }
    const crxBuffer = await getOrFetchCrxBuffer(extensionId, progressCallback, requestedStore);
    const resolvedStore = crxBuffer.__silverfoxStore || (requestedStore === 'edge' ? 'edge' : 'chrome');
    const zipBytes = CrxParser.extractZipFromCrx(crxBuffer);
    const zip = (typeof FastZip !== 'undefined' && FastZip.loadAsync)
      ? await FastZip.loadAsync(zipBytes, JSZip)
      : await JSZip.loadAsync(zipBytes);

    const translation = await Translator.translateExtension(zip, extensionId, {
      ...options,
      force: Boolean(options && options.force),
      returnZipOnly: true,
      cachedReport: cachedEval ? cachedEval.report : undefined,
      resolvedName: cachedEval ? cachedEval.name : undefined
    });

    if (!translation.success) {
      return {
        success: false,
        compatible: false,
        report: translation.report,
        name: translation.name,
        error: translation.error
      };
    }

    const outZip = translation.outputZip || await JSZip.loadAsync(translation.output);
    const bundle = await JitHost.extractVirtualBundle(outZip, translation.translatedManifest, extensionId, {
      name: translation.name,
      store: resolvedStore,
      enabled: true
    });

    if (typeof browser !== 'undefined' && browser.storage && browser.storage.local) {
      await enqueueStorageOp(async () => {
        const existing = await browser.storage.local.get(JitHost.STORAGE_KEY_EXTENSIONS);
        const jitMap = (existing && existing[JitHost.STORAGE_KEY_EXTENSIONS] && typeof existing[JitHost.STORAGE_KEY_EXTENSIONS] === 'object')
          ? { ...existing[JitHost.STORAGE_KEY_EXTENSIONS] }
          : {};
        // Delete before re-inserting so updated entries move to the MRU tail before LRU eviction
        if (Object.prototype.hasOwnProperty.call(jitMap, bundle.extensionId)) {
          delete jitMap[bundle.extensionId];
        }
        jitMap[bundle.extensionId] = bundle;
        const keys = Object.keys(jitMap);
        const evictedDataKeys = [];
        if (keys.length > 15) {
          const evictedId = keys[0];
          delete jitMap[evictedId];
          for (const area of ['local', 'sync', 'session', 'managed']) {
            evictedDataKeys.push(`${JitHost.STORAGE_KEY_DATA_PREFIX}${evictedId}:${area}`);
          }
        }
        await browser.storage.local.set({ [JitHost.STORAGE_KEY_EXTENSIONS]: jitMap });
        if (evictedDataKeys.length > 0) {
          await browser.storage.local.remove(evictedDataKeys);
        }
        jitMapCache = jitMap;
        refreshJitCssFlag(jitMap);
        await JitHost.syncUserScripts(jitMap, browser);
      });
    }

    const fixesSummary = summarizeReportFixes(translation.report, !!translation.forced, false, 'JIT host');
    await recordConversionHistory({
      extensionId,
      store: resolvedStore,
      name: translation.name,
      version: translation.version,
      filename: `${bundle.extensionId} (JIT)`,
      date: new Date().toISOString(),
      status: 'jit',
      fixesSummary
    });

    const runnerUrl = (typeof browser !== 'undefined' && browser.runtime && browser.runtime.getURL)
      ? browser.runtime.getURL(`jit/jit-runner.html?id=${encodeURIComponent(bundle.extensionId)}`)
      : null;

    if (options && options.openPopup !== false && runnerUrl && browser?.tabs?.create) {
      await browser.tabs.create({ url: runnerUrl, active: true }).catch(() => {});
    }

    return {
      success: true,
      jitInstalled: true,
      extensionId: bundle.extensionId,
      name: bundle.name,
      version: bundle.version,
      surfaces: bundle.surfaces,
      runnerUrl
    };
  } catch (err) {
    console.error(`[Silverfox] JIT install error for ${extensionId}:`, err);
    return {
      success: false,
      error: err.message || 'Failed to start JIT virtual extension.'
    };
  } finally {
    stopKeepAlive();
  }
}

/**
 * Handles converting and downloading the extension.
 */
async function handleConvertAndDownload(extensionId, options = {}, progressCallback) {
  await hydrateEvaluationCache();
  const stopKeepAlive = createKeepAlive();
  try {
    const requestedStore = (options && options.store) || 'auto';
    const cachedEval = getCachedEvaluation(extensionId);
    if (cachedEval && !cachedEval.compatible && !options.force) {
      return {
        success: false,
        compatible: false,
        report: cachedEval.report,
        name: cachedEval.name,
        error: 'Extension contains fatal incompatibilities with Firefox.'
      };
    }

    if (progressCallback) {
      progressCallback({
        status: 'starting',
        percent: 5,
        message: `Connecting to ${requestedStore === 'edge' ? 'Microsoft Edge' : 'Chrome'} update server`
      });
    }

    const crxBuffer = await getOrFetchCrxBuffer(extensionId, progressCallback, requestedStore);
    const resolvedStore = crxBuffer.__silverfoxStore || (requestedStore === 'edge' ? 'edge' : 'chrome');

    if (progressCallback) {
      progressCallback({
        status: 'unpacking',
        percent: 65,
        message: 'Unpacking CRX container and extracting archive'
      });
    }

    const zipBytes = CrxParser.extractZipFromCrx(crxBuffer);
    const zip = (typeof FastZip !== 'undefined' && FastZip.loadAsync)
      ? await FastZip.loadAsync(zipBytes, JSZip)
      : await JSZip.loadAsync(zipBytes);

    if (progressCallback) {
      progressCallback({
        status: 'translating',
        percent: 75,
        message: 'Analyzing compatibility and translating Manifest V3'
      });
    }

    const translation = await Translator.translateExtension(zip, extensionId, {
      ...options,
      cachedReport: cachedEval ? cachedEval.report : undefined,
      resolvedName: cachedEval ? cachedEval.name : undefined
    });

    if (translation.report && !cachedEval) {
      cacheResult(extensionId, {
        extensionId,
        store: resolvedStore,
        name: translation.name,
        version: translation.version || '1.0',
        compatible: !!translation.compatible,
        report: translation.report
      });
    }

    if (!translation.success) {
      return {
        success: false,
        compatible: false,
        report: translation.report,
        name: translation.name,
        error: translation.error
      };
    }

    // Evict large raw CRX buffer once successfully converted to reclaim memory promptly
    for (const k of [`${resolvedStore}:${extensionId}`, `auto:${extensionId}`]) {
      const bufEntry = bufferCache.get(k);
      if (bufEntry) {
        bufferCacheBytes = Math.max(0, bufferCacheBytes - bufEntry.byteLength);
        bufferCache.delete(k);
      }
    }

    if (progressCallback) {
      progressCallback({
        status: 'packaging',
        percent: 90,
        message: 'Packaging translated WebExtension into .xpi'
      });
    }

    // Read optional AMO signing, native profile installer, & direct-install preferences
    let prefs = {};
    if (typeof browser !== 'undefined' && browser.storage && browser.storage.local) {
      try {
        prefs = await browser.storage.local.get([
          'directInstallMode',
          'nativeAutoInstall',
          'amoAutoSign',
          'amoApiKey',
          'amoApiSecret'
        ]);
      } catch (_) {}
    }

    const blob = translation.output instanceof Blob
      ? translation.output
      : new Blob([translation.output], { type: 'application/x-xpinstall' });

    let signedInstallUrl = null;
    if (prefs.amoAutoSign && prefs.amoApiKey && prefs.amoApiSecret) {
      try {
        signedInstallUrl = await signXpiWithAmo(
          blob,
          translation.filename,
          translation.id,
          translation.version,
          { apiKey: prefs.amoApiKey, apiSecret: prefs.amoApiSecret },
          progressCallback
        );
      } catch (signErr) {
        console.warn('[Silverfox] Optional AMO signing fell back to local unsigned .xpi:', signErr.message);
      }
    }

    let nativeInstallRes = null;
    if (!signedInstallUrl && prefs.nativeAutoInstall) {
      try {
        nativeInstallRes = await installViaNativeHost(translation.output, translation.id);
      } catch (natErr) {
        console.warn('[Silverfox] Native profile install fell back to Downloads:', natErr.message);
      }
    }

    let downloadId = null;
    if (signedInstallUrl && typeof browser !== 'undefined' && browser.tabs && browser.tabs.create) {
      await browser.tabs.create({ url: signedInstallUrl, active: true });
    } else if (!nativeInstallRes) {
      const downloadUrl = URL.createObjectURL(blob);
      if (typeof browser !== 'undefined' && browser.downloads && browser.downloads.download) {
        try {
          downloadId = await browser.downloads.download({
            url: downloadUrl,
            filename: translation.filename,
            saveAs: false
          });
        } catch (dlErr) {
          console.warn('[Silverfox] browser.downloads.download failed:', dlErr);
        }
      }
      registerDownloadCleanup(downloadId, downloadUrl);
    }

    // Open Firefox add-on loader tab unless skipped by preference, native profile install, or signed install
    let loaderTabOpened = false;
    const skipLoader = Boolean(signedInstallUrl || nativeInstallRes || options.skipLoaderTab || prefs.directInstallMode);
    if (!skipLoader && typeof browser !== 'undefined' && browser.tabs && browser.tabs.create) {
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

    const extraTag = nativeInstallRes ? 'Profile installed' : (resolvedStore === 'edge' ? 'Edge store' : '');
    const fixesSummary = summarizeReportFixes(translation.report, !!translation.forced, !!signedInstallUrl, extraTag);

    // Save to history in storage
    await recordConversionHistory({
      extensionId,
      store: resolvedStore,
      name: translation.name,
      version: translation.version,
      filename: translation.filename,
      date: new Date().toISOString(),
      status: signedInstallUrl ? 'signed' : (nativeInstallRes ? 'profile-installed' : 'converted'),
      fixesSummary
    });

    return {
      success: true,
      compatible: translation.compatible,
      forced: !!translation.forced,
      signed: !!signedInstallUrl,
      nativeInstalled: Boolean(nativeInstallRes),
      nativeInstallPath: nativeInstallRes ? nativeInstallRes.installedPath : null,
      store: resolvedStore,
      downloadId,
      filename: translation.filename,
      name: translation.name,
      version: translation.version,
      geckoId: translation.id,
      report: translation.report,
      fixesSummary,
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
 * Checks Chrome Web Store or Microsoft Edge Add-ons for the latest published version of an extension.
 */
async function checkLatestVersion(extensionId, store = 'chrome') {
  try {
    if (store === 'edge') {
      const edgeOpts = { method: 'GET', headers: { Accept: 'application/json' } };
      if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
        edgeOpts.signal = AbortSignal.timeout(5000);
      }
      const edgeRes = await fetch(
        `https://microsoftedge.microsoft.com/addons/getproductdetailsbycrxid/${encodeURIComponent(extensionId)}`,
        edgeOpts
      );
      if (!edgeRes.ok) return null;
      const edgeJson = await edgeRes.json();
      return (edgeJson && typeof edgeJson.version === 'string' && edgeJson.version.trim()) || null;
    }

    const url = CrxParser.buildCrxDownloadUrl(extensionId);
    const fetchOpts = { method: 'HEAD', redirect: 'manual' };
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      fetchOpts.signal = AbortSignal.timeout(5000);
    }
    const response = await fetch(url, fetchOpts);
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
 * Scans recent conversion history in parallel to check if newer versions are available on the Chrome Web Store.
 */
async function checkForHistoryUpdates() {
  if (typeof browser === 'undefined' || !browser.storage) return [];
  try {
    const data = await browser.storage.local.get('conversionHistory');
    const history = Array.isArray(data.conversionHistory) ? data.conversionHistory : [];
    const seenIds = new Set();
    const candidates = [];

    for (const item of history) {
      if (!item.extensionId || !item.version) continue;
      if (!/^[a-p]{32}$/i.test(item.extensionId)) continue;
      const lowerId = item.extensionId.toLowerCase();
      if (seenIds.has(lowerId)) continue;
      seenIds.add(lowerId);
      candidates.push({ ...item, extensionId: lowerId });
      if (candidates.length >= 10) break;
    }

    const settled = await Promise.allSettled(
      candidates.map(async (item) => {
        const latest = await checkLatestVersion(item.extensionId, item.store || 'chrome');
        if (latest && isNewerVersion(latest, item.version)) {
          return {
            extensionId: item.extensionId,
            store: item.store || 'chrome',
            name: item.name,
            currentVersion: item.version,
            latestVersion: latest
          };
        }
        return null;
      })
    );

    const updates = settled
      .filter(r => r.status === 'fulfilled' && r.value)
      .map(r => r.value);

    await browser.storage.local.set({ availableUpdates: updates });
    syncUpdateBadge(updates);
    return updates;
  } catch (err) {
    console.error('[Silverfox] Error checking for history updates:', err);
    return [];
  }
}

/**
 * Converts and downloads all outdated extensions listed in availableUpdates sequentially.
 */
async function handleUpdateAll() {
  if (typeof browser === 'undefined' || !browser.storage) {
    return { success: true, updatedCount: 0, failedCount: 0 };
  }
  const data = await browser.storage.local.get('availableUpdates');
  const updates = Array.isArray(data.availableUpdates) ? data.availableUpdates : [];
  let updatedCount = 0;
  let failedCount = 0;

  for (const u of updates) {
    if (!u || !u.extensionId) continue;
    const res = await handleConvertAndDownload(u.extensionId, { name: u.name, store: u.store || 'chrome', skipLoaderTab: true });
    if (res && res.success) updatedCount++;
    else failedCount++;
  }
  return { success: true, updatedCount, failedCount };
}

/**
 * Appends to conversion history in browser.storage.local, deduplicating previous versions
 * of the same extension and clearing any resolved update notification.
 */
async function recordConversionHistory(item) {
  if (typeof browser === 'undefined' || !browser.storage) return;
  return enqueueStorageOp(async () => {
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
      syncUpdateBadge(updates);
    } catch (e) {
      console.error('[Silverfox] Error saving conversion history:', e);
    }
  });
}

const ALLOWED_STORE_CONTENT_RE = /^https?:\/\/(?:chromewebstore\.google\.com\/|chrome\.google\.com\/webstore\/|microsoftedge\.microsoft\.com\/addons\/)/i;
const CONTENT_ALLOWED_ACTIONS = new Set([
  'checkCompatibility',
  'convertAndDownload',
  'installJitExtension',
  'openLoader',
  'openDebugger'
]);

function isOwnExtensionSender(sender) {
  if (!sender) return false;
  if (typeof browser !== 'undefined' && browser.runtime && browser.runtime.id && sender.id && sender.id !== browser.runtime.id) {
    return false;
  }
  return true;
}

function isPrivilegedExtensionSender(sender) {
  if (!isOwnExtensionSender(sender)) return false;
  if (!sender.tab) return true;
  const extOrigin = (typeof browser !== 'undefined' && browser.runtime && typeof browser.runtime.getURL === 'function')
    ? browser.runtime.getURL('')
    : '';
  return Boolean(extOrigin && typeof sender.url === 'string' && sender.url.startsWith(extOrigin));
}

function isAllowedStoreContentSender(sender) {
  if (!isOwnExtensionSender(sender) || !sender.tab) return false;
  const senderUrl = String(sender.url || (sender.tab && sender.tab.url) || '');
  return ALLOWED_STORE_CONTENT_RE.test(senderUrl);
}

/**
 * Persistent Port Connection Dispatcher
 * Keeps background event page active and streams real-time progress events.
 */
if (typeof browser !== 'undefined' && browser.runtime && browser.runtime.onConnect) {
  browser.runtime.onConnect.addListener((port) => {
    if (port.name !== 'silverfox-convert') return;
    if (!isPrivilegedExtensionSender(port.sender) && !isAllowedStoreContentSender(port.sender)) {
      try { port.disconnect(); } catch (_) {}
      return;
    }

    port.onMessage.addListener(async (msg) => {
      if (msg && msg.action === 'convertAndDownload') {
        try {
          const onProgress = (prog) => {
            try {
              port.postMessage({ type: 'progress', ...prog });
            } catch (_) {}
          };
          const result = await handleConvertAndDownload(msg.extensionId, msg.options, onProgress);
          try {
            port.postMessage({ type: 'result', ...result });
          } catch (_) {}
        } catch (err) {
          try {
            port.postMessage({ type: 'result', success: false, error: err.message });
          } catch (_) {}
        } finally {
          try {
            port.disconnect();
          } catch (_) {}
        }
      }
    });
  });
}

/**
 * One-Shot Message Dispatcher
 */
browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.action) return false;

  const isPrivileged = isPrivilegedExtensionSender(sender);
  const isAllowedStore = !isPrivileged && isAllowedStoreContentSender(sender);
  if (!isPrivileged && !(isAllowedStore && CONTENT_ALLOWED_ACTIONS.has(message.action))) {
    sendResponse({ success: false, error: 'Unauthorized sender for action' });
    return false;
  }

  switch (message.action) {
    case 'checkCompatibility':
      handleCheckCompatibility(message.extensionId, message.store || 'auto')
        .then(sendResponse)
        .catch(err => sendResponse({ success: false, error: err.message }));
      return true; // Keep message channel open for async response

    case 'convertAndDownload':
      handleConvertAndDownload(message.extensionId, message.options)
        .then(sendResponse)
        .catch(err => sendResponse({ success: false, error: err.message }));
      return true;

    case 'installJitExtension':
      handleInstallJitExtension(message.extensionId, message.options)
        .then(sendResponse)
        .catch(err => sendResponse({ success: false, error: err.message }));
      return true;

    case 'listJitExtensions':
      if (typeof browser !== 'undefined' && browser.storage && browser.storage.local) {
        browser.storage.local.get(JitHost.STORAGE_KEY_EXTENSIONS)
          .then(data => {
            const map = (data && data[JitHost.STORAGE_KEY_EXTENSIONS]) || {};
            const items = Object.values(map).map(b => ({
              extensionId: b.extensionId,
              name: b.name,
              version: b.version,
              store: b.store,
              enabled: b.enabled !== false,
              surfaces: b.surfaces || {},
              installedAt: b.installedAt
            }));
            sendResponse({ success: true, items });
          })
          .catch(err => sendResponse({ success: false, error: err.message }));
        return true;
      }
      sendResponse({ success: true, items: [] });
      return false;

    case 'setJitEnabled':
      if (typeof browser !== 'undefined' && browser.storage && browser.storage.local && message.extensionId) {
        enqueueStorageOp(async () => {
          const data = await browser.storage.local.get(JitHost.STORAGE_KEY_EXTENSIONS);
          const map = { ...((data && data[JitHost.STORAGE_KEY_EXTENSIONS]) || {}) };
          const id = String(message.extensionId).toLowerCase();
          if (map[id]) {
            map[id] = { ...map[id], enabled: Boolean(message.enabled) };
            await browser.storage.local.set({ [JitHost.STORAGE_KEY_EXTENSIONS]: map });
            jitMapCache = map;
            refreshJitCssFlag(map);
            await JitHost.syncUserScripts(map, browser);
          }
        })
          .then(() => sendResponse({ success: true }))
          .catch(err => sendResponse({ success: false, error: err.message }));
        return true;
      }
      sendResponse({ success: false, error: 'Missing extensionId' });
      return false;

    case 'removeJitExtension':
      if (typeof browser !== 'undefined' && browser.storage && browser.storage.local && message.extensionId) {
        enqueueStorageOp(async () => {
          const data = await browser.storage.local.get(JitHost.STORAGE_KEY_EXTENSIONS);
          const map = { ...((data && data[JitHost.STORAGE_KEY_EXTENSIONS]) || {}) };
          const id = String(message.extensionId).toLowerCase();
          delete map[id];
          await browser.storage.local.set({ [JitHost.STORAGE_KEY_EXTENSIONS]: map });
          await browser.storage.local.remove([
            `${JitHost.STORAGE_KEY_DATA_PREFIX}${id}:local`,
            `${JitHost.STORAGE_KEY_DATA_PREFIX}${id}:sync`,
            `${JitHost.STORAGE_KEY_DATA_PREFIX}${id}:session`,
            `${JitHost.STORAGE_KEY_DATA_PREFIX}${id}:managed`
          ]);
          jitMapCache = map;
          refreshJitCssFlag(map);
          await JitHost.syncUserScripts(map, browser);
        })
          .then(() => sendResponse({ success: true }))
          .catch(err => sendResponse({ success: false, error: err.message }));
        return true;
      }
      sendResponse({ success: false, error: 'Missing extensionId' });
      return false;

    case 'syncJitScripts':
      if (typeof browser !== 'undefined' && browser.storage && browser.storage.local) {
        browser.storage.local.get(JitHost.STORAGE_KEY_EXTENSIONS)
          .then(data => {
            const map = (data && data[JitHost.STORAGE_KEY_EXTENSIONS] && typeof data[JitHost.STORAGE_KEY_EXTENSIONS] === 'object')
              ? data[JitHost.STORAGE_KEY_EXTENSIONS]
              : {};
            jitMapCache = map;
            refreshJitCssFlag(map);
            return JitHost.syncUserScripts(map, browser);
          })
          .then(res => sendResponse({ success: true, ...res }))
          .catch(err => sendResponse({ success: false, error: err.message }));
        return true;
      }
      sendResponse({ success: true, registered: 0 });
      return false;

    case 'probeNativeInstaller':
      probeNativeInstaller()
        .then(res => sendResponse({ success: true, ...res }))
        .catch(err => sendResponse({ success: false, available: false, error: err.message }));
      return true;

    case 'recordHistory':
      if (message.item && typeof message.item === 'object') {
        recordConversionHistory(message.item)
          .then(() => sendResponse({ success: true }))
          .catch(err => sendResponse({ success: false, error: err.message }));
        return true;
      }
      sendResponse({ success: false, error: 'Invalid history item' });
      return false;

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

    case 'updateAll':
      handleUpdateAll()
        .then(res => sendResponse(res))
        .catch(err => sendResponse({ success: false, error: err.message }));
      return true;

    default:
      sendResponse({ success: false, error: `Unknown action "${message.action}"` });
      return false;
  }
});

// ============================================================================
// Periodic Update Check Alarm (Every 12 Hours)
// ============================================================================

if (typeof browser !== 'undefined' && browser.alarms) {
  try {
    browser.alarms.create('silverfox-update-check', { periodInMinutes: 720 });
    browser.alarms.onAlarm.addListener((alarm) => {
      if (alarm && alarm.name === 'silverfox-update-check') {
        checkForHistoryUpdates().catch(() => {});
      }
    });
  } catch (_) {}
}

// ============================================================================
// JIT Virtual Extension Host Tab Stylesheet & Script Sync
// ============================================================================

if (typeof browser !== 'undefined' && browser.storage && browser.storage.local) {
  getJitMapCached()
    .then(map => {
      if (Object.keys(map).length > 0) {
        JitHost.syncUserScripts(map, browser).catch(() => {});
      }
    })
    .catch(() => {});
}

if (typeof browser !== 'undefined' && browser.runtime && browser.runtime.onUserScriptMessage) {
  browser.runtime.onUserScriptMessage.addListener((msg, sender) => {
    if (!msg || msg.__sfJitUserScriptRpc !== true || !msg.extId) return undefined;
    const id = String(msg.extId).toLowerCase();
    if (sender && typeof sender.userScriptId === 'string' && !sender.userScriptId.startsWith(`sf_jit_${id}_`)) {
      return undefined;
    }
    return getJitMapCached().then((map) => {
      const bundle = map[id];
      if (!bundle || !bundle.enabled) return undefined;
      return JitHost.handleJitRpc(id, bundle, msg.method, msg.args, browser, { fromUserScript: true });
    });
  });
}

if (typeof browser !== 'undefined' && browser.tabs && browser.tabs.onUpdated) {
  browser.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo.status !== 'complete' || !tab || !tab.url || !/^https?:\/\//i.test(tab.url)) return;
    if (jitMapCache !== null && !hasJitCssRules) return;
    getJitMapCached()
      .then(map => {
        if (hasJitCssRules) {
          return JitHost.injectMatchingTabCss(tabId, tab.url, map, browser);
        }
        return 0;
      })
      .catch(() => {});
  });
}

// ============================================================================
// Section 7: Context Menu Integration (Chrome Web Store & Microsoft Edge Add-ons)
// ============================================================================

const menusApi = (typeof browser !== 'undefined' && (browser.menus || browser.contextMenus)) || null;

function setupContextMenu() {
  if (!menusApi || !menusApi.create) return;

  try {
    menusApi.removeAll().then(() => {
      menusApi.create({
        id: 'silverfox-convert-context-menu',
        title: 'Convert extension with Silverfox',
        contexts: ['link'],
        targetUrlPatterns: [
          '*://chromewebstore.google.com/detail/*',
          '*://chrome.google.com/webstore/detail/*',
          '*://microsoftedge.microsoft.com/addons/detail/*'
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
      const parsed = CrxParser.parseExtensionSource(info.linkUrl);
      if (parsed && parsed.extensionId) {
        const { extensionId, store } = parsed;
        console.info(`[Silverfox] Context menu initiated conversion for ID: ${extensionId} (${store})`);
        try {
          const result = await handleConvertAndDownload(extensionId, { store });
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
