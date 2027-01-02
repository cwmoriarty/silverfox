/**
 * Silverfox Zero-Copy Binary ZIP Engine (FastZip)
 *
 * Provides a JSZip-compatible interface optimized for patching Chrome/Edge CRX3
 * archives into Firefox .xpi packages:
 *   1. O(N) Central Directory parsing via DataView (no upfront decompression)
 *   2. Native C++ raw deflate/inflate (Node zlib or browser CompressionStream/DecompressionStream)
 *   3. Zero-copy binary splicing for all untouched archive entries (no re-compression or CRC32)
 *   4. Automatic fallback to JSZip for ZIP64 or non-standard archives
 */

(function (global) {
  'use strict';

  const textDecoder = new TextDecoder('utf-8');
  const textEncoder = new TextEncoder();

  // Optional Node.js native zlib for synchronous C++ inflate/deflate
  let nodeZlib = null;
  if (typeof require === 'function') {
    try {
      nodeZlib = require('zlib');
    } catch (_) {
      nodeZlib = null;
    }
  }

  // Precomputed IEEE 802.3 CRC-32 lookup table
  const CRC32_TABLE = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    }
    CRC32_TABLE[i] = c >>> 0;
  }

  function crc32(bytes) {
    let crc = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) {
      crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
    }
    return (crc ^ 0xFFFFFFFF) >>> 0;
  }

  function concatUint8Arrays(chunks, totalLen) {
    if (chunks.length === 1) return chunks[0];
    let len = totalLen;
    if (len === undefined) {
      len = 0;
      for (let i = 0; i < chunks.length; i++) len += chunks[i].byteLength;
    }
    const out = new Uint8Array(len);
    let off = 0;
    for (let i = 0; i < chunks.length; i++) {
      out.set(chunks[i], off);
      off += chunks[i].byteLength;
    }
    return out;
  }

  const MAX_INFLATE_BYTES = 64 * 1024 * 1024; // 64 MB per-entry decompression cap

  async function runWebStream(bytes, StreamCtor, maxOutputBytes = 0) {
    const stream = new StreamCtor('deflate-raw');
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    const writePromise = (async () => {
      await writer.write(bytes);
      await writer.close();
    })();
    // Prevent unhandled rejection if reader fails before writePromise is awaited
    writePromise.catch(() => {});

    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (maxOutputBytes > 0 && total > maxOutputBytes) {
          throw new Error(`ZIP entry exceeds maximum decompressed size (${maxOutputBytes} bytes)`);
        }
        chunks.push(value);
      }
      await writePromise;
      return concatUint8Arrays(chunks, total);
    } catch (err) {
      try { await writer.abort(err); } catch (_) {}
      try { await reader.cancel(err); } catch (_) {}
      throw err;
    }
  }

  async function inflateRaw(compressedBytes, maxOutputBytes = MAX_INFLATE_BYTES) {
    if (compressedBytes.byteLength === 0) return new Uint8Array(0);
    if (nodeZlib && typeof nodeZlib.inflateRawSync === 'function') {
      const buf = nodeZlib.inflateRawSync(compressedBytes, { maxOutputLength: maxOutputBytes });
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    }
    if (typeof DecompressionStream === 'function') {
      return runWebStream(compressedBytes, DecompressionStream, maxOutputBytes);
    }
    throw new Error('No native deflate-raw decompressor available');
  }

  async function deflateRaw(rawBytes) {
    if (rawBytes.byteLength === 0) return new Uint8Array(0);
    if (nodeZlib && typeof nodeZlib.deflateRawSync === 'function') {
      const buf = nodeZlib.deflateRawSync(rawBytes, { level: 6 });
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    }
    if (typeof CompressionStream === 'function') {
      try {
        return await runWebStream(rawBytes, CompressionStream);
      } catch (_) {
        return null;
      }
    }
    return null; // Signal caller to fall back to STORE
  }

  function hasNativeRawCodec() {
    if (nodeZlib && typeof nodeZlib.inflateRawSync === 'function') return true;
    return typeof DecompressionStream === 'function' && typeof CompressionStream === 'function';
  }

  function normalizeInputBytes(data) {
    if (data instanceof Uint8Array) return data;
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (typeof data === 'string') return textEncoder.encode(data);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    throw new Error('Unsupported entry data type for FastZip');
  }

  class FastZipEntry {
    constructor(opts) {
      this.name = opts.name;
      this.dir = Boolean(opts.dir);
      this.options = { compression: opts.compressionMethod === 0 ? 'STORE' : 'DEFLATE' };
      this._dirty = Boolean(opts.dirty);
      this._rawBuf = opts.rawBuf || null;
      this._localHeaderOffset = opts.localHeaderOffset || 0;
      this._compressionMethod = opts.compressionMethod || 0;
      this._crc32 = opts.crc32 || 0;
      this._compressedSize = opts.compressedSize || 0;
      this._uncompressedSize = opts.uncompressedSize || 0;
      this._flags = opts.flags || 0;
      this._dosTime = opts.dosTime || 0;
      this._dosDate = opts.dosDate || 0x21;
      this._externalAttr = opts.externalAttr || 0;
      this._nameBytes = opts.nameBytes || textEncoder.encode(this.name);
      this._dirtyBytes = opts.dirtyBytes || null;
      this._cachedUncompressed = null;
      this._data = {
        uncompressedSize: this._uncompressedSize,
        compressedSize: this._compressedSize,
        compression: { magic: this._compressionMethod === 8 ? '\x08\x00' : '\x00\x00' }
      };
    }

    _getRawCompressedSlice() {
      const view = new DataView(this._rawBuf.buffer, this._rawBuf.byteOffset, this._rawBuf.byteLength);
      const off = this._localHeaderOffset;
      if (off + 30 > this._rawBuf.byteLength || view.getUint32(off, true) !== 0x04034B50) {
        throw new Error(`Invalid local file header for "${this.name}"`);
      }
      const nameLen = view.getUint16(off + 26, true);
      const extraLen = view.getUint16(off + 28, true);
      const dataStart = off + 30 + nameLen + extraLen;
      const dataEnd = dataStart + this._compressedSize;
      if (dataEnd > this._rawBuf.byteLength) {
        throw new Error(`Truncated ZIP entry data for "${this.name}"`);
      }
      return this._rawBuf.subarray(dataStart, dataEnd);
    }

    async async(type) {
      let bytes;
      if (this.dir) {
        bytes = new Uint8Array(0);
      } else if (this._dirty) {
        bytes = this._dirtyBytes;
      } else if (this._cachedUncompressed) {
        bytes = this._cachedUncompressed;
      } else {
        const compSlice = this._getRawCompressedSlice();
        if (this._compressionMethod === 0) {
          bytes = compSlice;
        } else if (this._compressionMethod === 8) {
          bytes = await inflateRaw(compSlice);
        } else {
          throw new Error(`Unsupported ZIP compression method ${this._compressionMethod} for "${this.name}"`);
        }
        // Cache only small files (< 128 KB) like manifest.json / locales to keep memory bounded
        if (bytes.byteLength <= 128 * 1024) {
          this._cachedUncompressed = bytes;
        }
      }

      if (type === 'text' || type === 'string') {
        return textDecoder.decode(bytes);
      }
      if (type === 'uint8array') {
        return bytes;
      }
      if (type === 'arraybuffer') {
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      }
      throw new Error(`Unsupported FastZip async type "${type}"`);
    }
  }

  class FastZipArchive {
    constructor(rawBuf) {
      this._rawBuf = rawBuf;
      this.files = Object.create(null);
      this.__isFastZip = true;
    }

    file(name, data, options) {
      if (arguments.length === 1) {
        const entry = this.files[name];
        return (entry && !entry.dir) ? entry : null;
      }
      const rawBytes = normalizeInputBytes(data);
      const wantStore = options && options.compression === 'STORE';
      const entry = new FastZipEntry({
        name,
        dir: false,
        dirty: true,
        dirtyBytes: rawBytes,
        compressionMethod: wantStore ? 0 : 8,
        uncompressedSize: rawBytes.byteLength,
        compressedSize: rawBytes.byteLength,
        flags: 0x0800 // UTF-8 filename flag
      });
      this.files[name] = entry;
      return this;
    }

    remove(name) {
      if (name in this.files) {
        delete this.files[name];
      }
      const prefix = name.endsWith('/') ? name : `${name}/`;
      for (const k of Object.keys(this.files)) {
        if (k.startsWith(prefix)) delete this.files[k];
      }
      return this;
    }

    async generateAsync(options = {}) {
      const entries = Object.values(this.files);
      const prepared = new Array(entries.length);

      let totalLocalSize = 0;
      let totalCdSize = 0;

      // Prepare dirty entries in parallel (typically only 2-5 files)
      await Promise.all(entries.map(async (entry, idx) => {
        const nameBytes = entry._nameBytes;
        const nameLen = nameBytes.byteLength;

        if (!entry._dirty) {
          // ZERO-COPY PATH: reuse raw compressed bytes & CRC32 straight from source CRX
          const isDir = entry.dir;
          const compSlice = isDir ? new Uint8Array(0) : entry._getRawCompressedSlice();
          const flags = entry._flags & ~0x0008; // Clear data-descriptor bit since header has exact sizes
          prepared[idx] = {
            nameBytes,
            method: isDir ? 0 : entry._compressionMethod,
            flags,
            dosTime: entry._dosTime,
            dosDate: entry._dosDate,
            crc: isDir ? 0 : entry._crc32,
            compSize: isDir ? 0 : compSlice.byteLength,
            uncompSize: isDir ? 0 : entry._uncompressedSize,
            extAttr: entry._externalAttr,
            payload: compSlice
          };
          totalLocalSize += 30 + nameLen + (isDir ? 0 : compSlice.byteLength);
          totalCdSize += 46 + nameLen;
          return;
        }

        const rawBytes = entry._dirtyBytes;
        const entryCrc = crc32(rawBytes);
        let method = 0;
        let payload = rawBytes;

        if (entry.options.compression !== 'STORE' && rawBytes.byteLength >= 64) {
          const deflated = await deflateRaw(rawBytes);
          if (deflated && deflated.byteLength < rawBytes.byteLength) {
            method = 8;
            payload = deflated;
          }
        }

        prepared[idx] = {
          nameBytes,
          method,
          flags: 0x0800,
          dosTime: 0,
          dosDate: 0x21,
          crc: entryCrc,
          compSize: payload.byteLength,
          uncompSize: rawBytes.byteLength,
          extAttr: 0,
          payload
        };
        totalLocalSize += 30 + nameLen + payload.byteLength;
        totalCdSize += 46 + nameLen;
      }));

      const outType = options.type || (typeof Blob !== 'undefined' ? 'blob' : 'uint8array');

      // Zero-copy Blob assembly in browsers: avoids allocating and copying multi-MB untouched payloads
      if (outType === 'blob' && typeof Blob !== 'undefined') {
        const parts = [];
        const cdAndEocd = new Uint8Array(totalCdSize + 22);
        const cdView = new DataView(cdAndEocd.buffer);
        let localOff = 0;
        let cdOff = 0;

        for (let i = 0; i < prepared.length; i++) {
          const p = prepared[i];
          const nameLen = p.nameBytes.byteLength;
          const entryLocalOffset = localOff;

          const lfh = new Uint8Array(30 + nameLen);
          const lView = new DataView(lfh.buffer);
          lView.setUint32(0, 0x04034B50, true);
          lView.setUint16(4, 20, true);
          lView.setUint16(6, p.flags, true);
          lView.setUint16(8, p.method, true);
          lView.setUint16(10, p.dosTime, true);
          lView.setUint16(12, p.dosDate, true);
          lView.setUint32(14, p.crc, true);
          lView.setUint32(18, p.compSize, true);
          lView.setUint32(22, p.uncompSize, true);
          lView.setUint16(26, nameLen, true);
          lView.setUint16(28, 0, true);
          lfh.set(p.nameBytes, 30);
          parts.push(lfh);
          if (p.compSize > 0) parts.push(p.payload);
          localOff += 30 + nameLen + p.compSize;

          cdView.setUint32(cdOff, 0x02014B50, true);
          cdView.setUint16(cdOff + 4, 20, true);
          cdView.setUint16(cdOff + 6, 20, true);
          cdView.setUint16(cdOff + 8, p.flags, true);
          cdView.setUint16(cdOff + 10, p.method, true);
          cdView.setUint16(cdOff + 12, p.dosTime, true);
          cdView.setUint16(cdOff + 14, p.dosDate, true);
          cdView.setUint32(cdOff + 16, p.crc, true);
          cdView.setUint32(cdOff + 20, p.compSize, true);
          cdView.setUint32(cdOff + 24, p.uncompSize, true);
          cdView.setUint16(cdOff + 28, nameLen, true);
          cdView.setUint16(cdOff + 30, 0, true);
          cdView.setUint16(cdOff + 32, 0, true);
          cdView.setUint16(cdOff + 34, 0, true);
          cdView.setUint16(cdOff + 36, 0, true);
          cdView.setUint32(cdOff + 38, p.extAttr, true);
          cdView.setUint32(cdOff + 42, entryLocalOffset, true);
          cdAndEocd.set(p.nameBytes, cdOff + 46);
          cdOff += 46 + nameLen;
        }

        cdView.setUint32(cdOff, 0x06054B50, true);
        cdView.setUint16(cdOff + 4, 0, true);
        cdView.setUint16(cdOff + 6, 0, true);
        cdView.setUint16(cdOff + 8, prepared.length, true);
        cdView.setUint16(cdOff + 10, prepared.length, true);
        cdView.setUint32(cdOff + 12, totalCdSize, true);
        cdView.setUint32(cdOff + 16, totalLocalSize, true);
        cdView.setUint16(cdOff + 20, 0, true);
        parts.push(cdAndEocd);

        return new Blob(parts, { type: 'application/x-xpinstall' });
      }

      const totalSize = totalLocalSize + totalCdSize + 22;
      const out = new Uint8Array(totalSize);
      const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

      let localOff = 0;
      let cdOff = totalLocalSize;

      for (let i = 0; i < prepared.length; i++) {
        const p = prepared[i];
        const nameLen = p.nameBytes.byteLength;
        const entryLocalOffset = localOff;

        // Write Local File Header (30 bytes + name + raw payload)
        view.setUint32(localOff, 0x04034B50, true);
        view.setUint16(localOff + 4, 20, true); // Version needed: 2.0
        view.setUint16(localOff + 6, p.flags, true);
        view.setUint16(localOff + 8, p.method, true);
        view.setUint16(localOff + 10, p.dosTime, true);
        view.setUint16(localOff + 12, p.dosDate, true);
        view.setUint32(localOff + 14, p.crc, true);
        view.setUint32(localOff + 18, p.compSize, true);
        view.setUint32(localOff + 22, p.uncompSize, true);
        view.setUint16(localOff + 26, nameLen, true);
        view.setUint16(localOff + 28, 0, true); // extra length = 0
        out.set(p.nameBytes, localOff + 30);
        if (p.compSize > 0) {
          out.set(p.payload, localOff + 30 + nameLen);
        }
        localOff += 30 + nameLen + p.compSize;

        // Write Central Directory Record (46 bytes + name)
        view.setUint32(cdOff, 0x02014B50, true);
        view.setUint16(cdOff + 4, 20, true); // Version made by
        view.setUint16(cdOff + 6, 20, true); // Version needed
        view.setUint16(cdOff + 8, p.flags, true);
        view.setUint16(cdOff + 10, p.method, true);
        view.setUint16(cdOff + 12, p.dosTime, true);
        view.setUint16(cdOff + 14, p.dosDate, true);
        view.setUint32(cdOff + 16, p.crc, true);
        view.setUint32(cdOff + 20, p.compSize, true);
        view.setUint32(cdOff + 24, p.uncompSize, true);
        view.setUint16(cdOff + 28, nameLen, true);
        view.setUint16(cdOff + 30, 0, true); // extra length
        view.setUint16(cdOff + 32, 0, true); // comment length
        view.setUint16(cdOff + 34, 0, true); // disk number start
        view.setUint16(cdOff + 36, 0, true); // internal attrs
        view.setUint32(cdOff + 38, p.extAttr, true);
        view.setUint32(cdOff + 42, entryLocalOffset, true);
        out.set(p.nameBytes, cdOff + 46);
        cdOff += 46 + nameLen;
      }

      // Write End of Central Directory Record (22 bytes)
      view.setUint32(cdOff, 0x06054B50, true);
      view.setUint16(cdOff + 4, 0, true);
      view.setUint16(cdOff + 6, 0, true);
      view.setUint16(cdOff + 8, prepared.length, true);
      view.setUint16(cdOff + 10, prepared.length, true);
      view.setUint32(cdOff + 12, totalCdSize, true);
      view.setUint32(cdOff + 16, totalLocalSize, true);
      view.setUint16(cdOff + 20, 0, true);

      if (outType === 'nodebuffer' && typeof Buffer !== 'undefined') {
        return Buffer.from(out.buffer, out.byteOffset, out.byteLength);
      }
      return out;
    }
  }

  /**
   * Parses a raw ZIP Uint8Array/ArrayBuffer into a FastZipArchive in O(entries) time.
   * Returns null if the archive uses ZIP64, encryption, or unsupported compression methods.
   */
  function parseZip(rawData) {
    if (!hasNativeRawCodec()) return null;
    let buf = null;
    if (ArrayBuffer.isView(rawData)) {
      buf = new Uint8Array(rawData.buffer, rawData.byteOffset, rawData.byteLength);
    } else if (rawData instanceof ArrayBuffer) {
      buf = new Uint8Array(rawData);
    }
    if (!buf || buf.byteLength < 22) return null;

    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

    // Find End of Central Directory signature (PK\x05\x06) within last 65,557 bytes
    const minEocd = Math.max(0, buf.byteLength - 65557);
    let eocdOff = -1;
    for (let i = buf.byteLength - 22; i >= minEocd; i--) {
      if (
        buf[i] === 0x50 && buf[i + 1] === 0x4B &&
        buf[i + 2] === 0x05 && buf[i + 3] === 0x06
      ) {
        const commentLen = view.getUint16(i + 20, true);
        if (i + 22 + commentLen === buf.byteLength) {
          eocdOff = i;
          break;
        }
      }
    }
    if (eocdOff < 0) return null;

    const diskNum = view.getUint16(eocdOff + 4, true);
    const cdDiskNum = view.getUint16(eocdOff + 6, true);
    if (diskNum !== 0 || cdDiskNum !== 0) return null; // Multi-disk archive -> fallback

    const entryCount = view.getUint16(eocdOff + 10, true);
    const cdSize = view.getUint32(eocdOff + 12, true);
    const cdOffset = view.getUint32(eocdOff + 16, true);

    // Fall back to JSZip for ZIP64 or out-of-bounds Central Directory
    if (entryCount === 0xFFFF || cdSize === 0xFFFFFFFF || cdOffset === 0xFFFFFFFF) return null;
    if (cdOffset + cdSize > eocdOff) return null;

    const archive = new FastZipArchive(buf);
    let pos = cdOffset;
    const cdEnd = cdOffset + cdSize;
    let parsedCount = 0;

    for (let i = 0; i < entryCount; i++) {
      if (pos + 46 > cdEnd) return null;
      if (view.getUint32(pos, true) !== 0x02014B50) return null;

      const flags = view.getUint16(pos + 8, true);
      if (flags & 0x0001) return null; // Encrypted entry -> fallback

      const method = view.getUint16(pos + 10, true);
      if (method !== 0 && method !== 8) return null; // Non-STORE/DEFLATE -> fallback

      const dosTime = view.getUint16(pos + 12, true);
      const dosDate = view.getUint16(pos + 14, true);
      const entryCrc = view.getUint32(pos + 16, true);
      const compSize = view.getUint32(pos + 20, true);
      const uncompSize = view.getUint32(pos + 24, true);
      const nameLen = view.getUint16(pos + 28, true);
      const extraLen = view.getUint16(pos + 30, true);
      const commentLen = view.getUint16(pos + 32, true);
      const extAttr = view.getUint32(pos + 38, true);
      const localHeaderOffset = view.getUint32(pos + 42, true);

      if (compSize === 0xFFFFFFFF || uncompSize === 0xFFFFFFFF || localHeaderOffset === 0xFFFFFFFF) {
        return null; // ZIP64 entry
      }

      const nameStart = pos + 46;
      const nextPos = nameStart + nameLen + extraLen + commentLen;
      if (nextPos > cdEnd) return null;

      const nameBytes = buf.subarray(nameStart, nameStart + nameLen);
      // If UTF-8 flag (bit 11) is unset and filename has non-ASCII bytes, fall back to JSZip for CP437
      if ((flags & 0x0800) === 0) {
        for (let b = 0; b < nameBytes.length; b++) {
          if (nameBytes[b] >= 0x80) return null;
        }
      }
      const name = textDecoder.decode(nameBytes);

      archive.files[name] = new FastZipEntry({
        name,
        dir: name.endsWith('/'),
        dirty: false,
        rawBuf: buf,
        localHeaderOffset,
        compressionMethod: method,
        crc32: entryCrc,
        compressedSize: compSize,
        uncompressedSize: uncompSize,
        flags,
        dosTime,
        dosDate,
        externalAttr: extAttr,
        nameBytes
      });

      pos = nextPos;
      parsedCount++;
    }

    if (parsedCount !== entryCount) return null;
    return archive;
  }

  /**
   * Loads a raw ZIP buffer via FastZip (zero-copy) or falls back to JSZip.loadAsync.
   */
  async function loadAsync(rawData, fallbackJSZip) {
    const fast = parseZip(rawData);
    if (fast) return fast;
    const jszip = fallbackJSZip || global.JSZip || (typeof require === 'function' ? require('../lib/jszip.min.js') : null);
    if (!jszip || typeof jszip.loadAsync !== 'function') {
      throw new Error('Could not parse ZIP archive and JSZip fallback is unavailable.');
    }
    return jszip.loadAsync(rawData);
  }

  const FastZip = {
    parseZip,
    loadAsync,
    crc32,
    hasNativeRawCodec
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = FastZip;
  } else {
    global.FastZip = FastZip;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
