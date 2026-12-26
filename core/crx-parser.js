/**
 * Silverfox CRX Parser & Downloader
 * Handles fetching, unpacking, and extracting the raw PKZip archive from Chrome CRX packages (CRX2 and CRX3).
 */

(function (global) {
  'use strict';

  const CHROME_VERSION = '145.0.0.0';
  const MAX_CRX_BYTES = 150 * 1024 * 1024; // 150 MB safety cap against memory exhaustion
  const FETCH_TIMEOUT_MS = 30000;
  const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);

  /**
   * Constructs the official Google Update service URL for downloading .crx files.
   * Includes modern Chrome version and architecture parameters so extensions with
   * minimum_chrome_version >= 131 or platform-aware manifests do not return HTTP 204.
   * @param {string} extensionId - 32-character Chrome extension ID.
   * @param {string} [chromeVersion] - Simulated Chrome client version.
   * @returns {string} Download URL.
   */
  function buildCrxDownloadUrl(extensionId, chromeVersion = CHROME_VERSION) {
    if (!/^[a-p]{32}$/i.test(extensionId)) {
      throw new Error(`Invalid Chrome extension ID: "${extensionId}". Must be 32 lowercase letters (a-p).`);
    }
    const cleanId = extensionId.toLowerCase();
    const encodedPayload = encodeURIComponent(`id=${cleanId}&installsource=ondemand&uc`);
    return `https://clients2.google.com/service/update2/crx?response=redirect&os=mac&arch=x64&os_arch=x86_64&nacl_arch=x86-64&prod=chromecrx&prodchannel=stable&prodversion=${chromeVersion}&lang=en-US&acceptformat=crx2,crx3,puff&x=${encodedPayload}`;
  }

  /**
   * Constructs the official Microsoft Edge Add-ons update service URL for downloading .crx files.
   * @param {string} extensionId - 32-character Edge extension ID.
   * @returns {string} Download URL.
   */
  function buildEdgeCrxDownloadUrl(extensionId) {
    if (!/^[a-p]{32}$/i.test(extensionId)) {
      throw new Error(`Invalid Edge extension ID: "${extensionId}". Must be 32 lowercase letters (a-p).`);
    }
    const cleanId = extensionId.toLowerCase();
    const encodedPayload = encodeURIComponent(`id=${cleanId}&installsource=ondemand&uc`);
    return `https://edge.microsoft.com/extensionwebstorebase/v1/crx?response=redirect&acceptformat=crx3&x=${encodedPayload}`;
  }

  /**
   * Parses a Chrome Web Store URL, Microsoft Edge Add-ons URL, or bare 32-character extension ID.
   * @param {string} input
   * @returns {{ extensionId: string, store: 'chrome'|'edge'|'auto' } | null}
   */
  function parseExtensionSource(input) {
    if (typeof input !== 'string') return null;
    const trimmed = input.trim();
    if (!trimmed) return null;

    let store = 'auto';
    if (/(?:^|\/\/|\.)(?:microsoftedge|edge)\.microsoft\.com\//i.test(trimmed)) {
      store = 'edge';
    } else if (/(?:^|\/\/|\.)(?:chromewebstore\.google\.com|chrome\.google\.com)\//i.test(trimmed)) {
      store = 'chrome';
    }

    const detailMatch = trimmed.match(/(?:detail\/)(?:[^/?#]+\/)?([a-p]{32})/i);
    if (detailMatch) {
      return { extensionId: detailMatch[1].toLowerCase(), store };
    }
    const bareMatch = trimmed.match(/^(?:[a-p]{32})$/i) || (store !== 'auto' ? trimmed.match(/\b([a-p]{32})\b/i) : null);
    if (bareMatch) {
      const id = (bareMatch[1] || bareMatch[0]).toLowerCase();
      return { extensionId: id, store };
    }
    return null;
  }

  async function downloadStreamedCrx(url, extensionId, storeLabel, progressCallback) {
    if (progressCallback) {
      progressCallback({
        status: 'connecting',
        percent: 5,
        message: `Connecting to ${storeLabel} update server`
      });
    }

    let response = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const connectTimer = controller ? setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS) : null;
      const fetchOpts = {
        method: 'GET',
        headers: {
          'Accept': 'application/x-chrome-extension,application/octet-stream,*/*'
        }
      };
      if (controller) fetchOpts.signal = controller.signal;
      try {
        response = await fetch(url, fetchOpts);
        if (connectTimer) clearTimeout(connectTimer);
        if (!RETRYABLE_STATUSES.has(response.status) || attempt === 2) {
          break;
        }
      } catch (netErr) {
        if (connectTimer) clearTimeout(connectTimer);
        if (attempt === 2) throw netErr;
      }
      await new Promise(r => setTimeout(r, 400 * Math.pow(2, attempt)));
    }

    if (response.status === 204) {
      const err = new Error(`${storeLabel} returned 204 (No Content) for extension "${extensionId}". The extension may be discontinued, restricted to specific platforms, or delisted.`);
      err.httpStatus = 204;
      throw err;
    }

    if (!response.ok) {
      const err = new Error(`Failed to download CRX for "${extensionId}" from ${storeLabel}: HTTP ${response.status} ${response.statusText}`);
      err.httpStatus = response.status;
      throw err;
    }

    const contentLengthHeader = response.headers.get('content-length');
    const totalBytes = contentLengthHeader ? parseInt(contentLengthHeader, 10) : 0;
    if (totalBytes > MAX_CRX_BYTES) {
      throw new Error(`Extension package exceeds the 150 MB safety limit (${(totalBytes / (1024 * 1024)).toFixed(1)} MB).`);
    }

    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      const chunks = [];
      let receivedBytes = 0;
      let lastReportTime = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        receivedBytes += value.length;
        if (receivedBytes > MAX_CRX_BYTES) {
          try { await reader.cancel(); } catch (_) {}
          throw new Error('Extension package exceeded the 150 MB safety limit during download.');
        }
        chunks.push(value);

        const now = Date.now();
        if (progressCallback && (now - lastReportTime > 250)) {
          lastReportTime = now;
          const mbReceived = (receivedBytes / (1024 * 1024)).toFixed(1);
          let percent = 10;
          let message = `Downloading package: ${mbReceived} MB`;
          if (totalBytes > 0) {
            const mbTotal = (totalBytes / (1024 * 1024)).toFixed(1);
            const downloadPct = Math.min(100, Math.round((receivedBytes / totalBytes) * 100));
            percent = Math.round(10 + (downloadPct * 0.5));
            message = `Downloading package: ${mbReceived} MB / ${mbTotal} MB (${downloadPct}%)`;
          }
          progressCallback({
            status: 'downloading',
            percent,
            loaded: receivedBytes,
            total: totalBytes,
            message
          });
        }
      }

      if (receivedBytes === 0) {
        throw new Error(`Received empty package for extension "${extensionId}".`);
      }

      if (progressCallback) {
        const mbReceived = (receivedBytes / (1024 * 1024)).toFixed(1);
        const finalTotal = totalBytes || receivedBytes;
        const message = totalBytes > 0
          ? `Downloading package: ${mbReceived} MB / ${(totalBytes / (1024 * 1024)).toFixed(1)} MB (100%)`
          : `Downloading package: ${mbReceived} MB`;
        progressCallback({
          status: 'downloading',
          percent: 60,
          loaded: receivedBytes,
          total: finalTotal,
          message
        });
      }

      const assembled = new Uint8Array(receivedBytes);
      let offset = 0;
      for (const chunk of chunks) {
        assembled.set(chunk, offset);
        offset += chunk.length;
      }
      return assembled.buffer;
    }

    const arrayBuffer = await response.arrayBuffer();
    if (!arrayBuffer || arrayBuffer.byteLength === 0) {
      throw new Error(`Received empty package for extension "${extensionId}".`);
    }
    if (arrayBuffer.byteLength > MAX_CRX_BYTES) {
      throw new Error(`Extension package exceeds the 150 MB safety limit (${(arrayBuffer.byteLength / (1024 * 1024)).toFixed(1)} MB).`);
    }
    return arrayBuffer;
  }

  /**
   * Fetches the CRX binary data from Chrome Web Store or Microsoft Edge Add-ons update servers.
   * When options.store is 'auto' (default), tries Chrome Web Store first and falls back to Edge Add-ons on 204/404.
   * @param {string} extensionId
   * @param {function} [progressCallback]
   * @param {{ store?: 'chrome'|'edge'|'auto' }} [options]
   * @returns {Promise<ArrayBuffer>}
   */
  async function fetchCrxBuffer(extensionId, progressCallback, options = {}) {
    const requestedStore = (options && options.store) || 'auto';

    if (requestedStore === 'edge') {
      const buf = await downloadStreamedCrx(
        buildEdgeCrxDownloadUrl(extensionId),
        extensionId,
        'Microsoft Edge Add-ons',
        progressCallback
      );
      Object.defineProperty(buf, '__silverfoxStore', { value: 'edge', configurable: true });
      return buf;
    }

    try {
      const buf = await downloadStreamedCrx(
        buildCrxDownloadUrl(extensionId),
        extensionId,
        'Chrome Web Store',
        progressCallback
      );
      Object.defineProperty(buf, '__silverfoxStore', { value: 'chrome', configurable: true });
      return buf;
    } catch (chromeErr) {
      if (requestedStore === 'auto' && (chromeErr.httpStatus === 204 || chromeErr.httpStatus === 404)) {
        try {
          const edgeBuf = await downloadStreamedCrx(
            buildEdgeCrxDownloadUrl(extensionId),
            extensionId,
            'Microsoft Edge Add-ons',
            progressCallback
          );
          Object.defineProperty(edgeBuf, '__silverfoxStore', { value: 'edge', configurable: true });
          return edgeBuf;
        } catch (_) {
          throw chromeErr;
        }
      }
      throw chromeErr;
    }
  }

  /**
   * Extracts the raw PKZip file bytes from a CRX package ArrayBuffer.
   * Supports CRX3, CRX2, and raw ZIP fallbacks.
   *
   * @param {ArrayBuffer|Uint8Array} crxData
   * @returns {Uint8Array} Raw ZIP archive bytes
   */
  function extractZipFromCrx(crxData) {
    const uint8 = crxData instanceof Uint8Array ? crxData : new Uint8Array(crxData);
    const dataView = new DataView(uint8.buffer, uint8.byteOffset, uint8.byteLength);

    // If it already starts with PK\x03\x04, it is already a bare ZIP archive!
    if (uint8.length >= 4 &&
        uint8[0] === 0x50 && uint8[1] === 0x4B &&
        uint8[2] === 0x03 && uint8[3] === 0x04) {
      return uint8;
    }

    // Verify CRX magic signature 'Cr24' (0x43, 0x72, 0x32, 0x34)
    if (uint8.length < 16 ||
        uint8[0] !== 0x43 || uint8[1] !== 0x72 ||
        uint8[2] !== 0x32 || uint8[3] !== 0x34) {
      // Fallback: search for PK\x03\x04 signature anywhere in the first 64KB
      const zipOffset = findZipSignature(uint8);
      if (zipOffset >= 0) {
        return uint8.subarray(zipOffset);
      }
      throw new Error('Invalid CRX format: Missing "Cr24" magic header and no ZIP signature found.');
    }

    const version = dataView.getUint32(4, true); // Little-endian
    let zipOffset = -1;

    if (version === 3) {
      // CRX3: Header length is at offset 8 (uint32 LE)
      const headerLength = dataView.getUint32(8, true);
      zipOffset = 12 + headerLength;
    } else if (version === 2) {
      // CRX2: Public key length at 8, Signature length at 12
      const pubKeyLength = dataView.getUint32(8, true);
      const sigLength = dataView.getUint32(12, true);
      zipOffset = 16 + pubKeyLength + sigLength;
    } else {
      // Unknown version: attempt signature search
      zipOffset = findZipSignature(uint8);
    }

    if (zipOffset < 0 || zipOffset >= uint8.length) {
      zipOffset = findZipSignature(uint8);
    }

    if (zipOffset < 0 || zipOffset >= uint8.length) {
      throw new Error(`Failed to locate ZIP payload in CRX (detected version ${version}, computed offset ${zipOffset}).`);
    }

    // Double check that zipOffset begins with PK\x03\x04
    if (uint8[zipOffset] !== 0x50 || uint8[zipOffset + 1] !== 0x4B ||
        uint8[zipOffset + 2] !== 0x03 || uint8[zipOffset + 3] !== 0x04) {
      // If computed offset didn't hit PK\x03\x04, scan forward nearby
      const scanned = findZipSignature(uint8, Math.max(0, zipOffset - 32));
      if (scanned >= 0) {
        zipOffset = scanned;
      } else {
        throw new Error(`Corrupted CRX archive: ZIP header signature (PK\\x03\\x04) missing at offset ${zipOffset}.`);
      }
    }

    return uint8.subarray(zipOffset);
  }

  /**
   * Helper to scan a Uint8Array for PK\x03\x04 (0x50, 0x4B, 0x03, 0x04)
   */
  function findZipSignature(uint8, startOffset = 0) {
    const limit = Math.min(uint8.length - 4, startOffset + 65536);
    for (let i = startOffset; i <= limit; i++) {
      if (uint8[i] === 0x50 && uint8[i + 1] === 0x4B &&
          uint8[i + 2] === 0x03 && uint8[i + 3] === 0x04) {
        return i;
      }
    }
    return -1;
  }

  const CrxParser = {
    CHROME_VERSION,
    buildCrxDownloadUrl,
    buildEdgeCrxDownloadUrl,
    parseExtensionSource,
    fetchCrxBuffer,
    extractZipFromCrx,
    findZipSignature
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = CrxParser;
  } else {
    global.CrxParser = CrxParser;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
