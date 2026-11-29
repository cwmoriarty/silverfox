/**
 * Silverfox CRX Parser & Downloader
 * Handles fetching, unpacking, and extracting the raw PKZip archive from Chrome CRX packages (CRX2 and CRX3).
 */

(function (global) {
  'use strict';

  const CHROME_VERSION = '145.0.0.0';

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
   * Fetches the CRX binary data from the Chrome Web Store update server.
   * Streams chunks when available to report live download progress for large extensions.
   * @param {string} extensionId
   * @param {function} [progressCallback]
   * @returns {Promise<ArrayBuffer>}
   */
  async function fetchCrxBuffer(extensionId, progressCallback) {
    const url = buildCrxDownloadUrl(extensionId);
    if (progressCallback) {
      progressCallback({
        status: 'connecting',
        percent: 5,
        message: 'Connecting to Chrome update server'
      });
    }

    const response = await fetch(url, {
      method: 'GET',
      headers: {
        'Accept': 'application/x-chrome-extension,application/octet-stream,*/*'
      }
    });

    if (response.status === 204) {
      throw new Error(`Chrome Web Store returned 204 (No Content) for extension "${extensionId}". The extension may be discontinued, restricted to specific platforms, or delisted.`);
    }

    if (!response.ok) {
      throw new Error(`Failed to download CRX for "${extensionId}": HTTP ${response.status} ${response.statusText}`);
    }

    const contentLengthHeader = response.headers.get('content-length');
    const totalBytes = contentLengthHeader ? parseInt(contentLengthHeader, 10) : 0;

    // Stream chunks if body reader is available to provide live progress
    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      const chunks = [];
      let receivedBytes = 0;
      let lastReportTime = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        receivedBytes += value.length;

        const now = Date.now();
        if (progressCallback && (now - lastReportTime > 250)) {
          lastReportTime = now;
          const mbReceived = (receivedBytes / (1024 * 1024)).toFixed(1);
          let percent = 10;
          let message = `Downloading package: ${mbReceived} MB`;
          if (totalBytes > 0) {
            const mbTotal = (totalBytes / (1024 * 1024)).toFixed(1);
            const downloadPct = Math.min(100, Math.round((receivedBytes / totalBytes) * 100));
            // Map download 0-100% to progress bar 10-60%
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

      // Assemble chunks into a single Uint8Array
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

    return arrayBuffer;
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
