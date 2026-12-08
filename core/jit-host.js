/**
 * Silverfox Just-in-Time (JIT) Virtual Extension Host
 *
 * Runs compatible Chrome/Edge extensions directly inside Silverfox without .xpi signing
 * or browser restarts:
 *   1. Extracts UI assets, locales, content stylesheets, and content scripts from a translated JSZip
 *   2. Compiles extension HTML surfaces (popup, sidebar, options, newtab) for execution inside an
 *      isolated sandboxed <iframe srcdoc> with a scoped postMessage chrome.* RPC bridge
 *   3. Syncs content stylesheets (via browser.scripting.insertCSS) and content scripts
 *      (via browser.userScripts when granted) onto matching tabs
 */

(function (global) {
  'use strict';

  const STORAGE_KEY_EXTENSIONS = 'jitVirtualExtensions';
  const STORAGE_KEY_DATA_PREFIX = 'jitExtData:';
  const MAX_ASSET_BYTES = 512 * 1024; // 512 KB per embedded UI asset
  const MAX_BUNDLE_BYTES = 6 * 1024 * 1024; // 6 MB cap per virtual extension bundle

  const MIME_BY_EXT = {
    html: 'text/html',
    htm: 'text/html',
    css: 'text/css',
    js: 'text/javascript',
    mjs: 'text/javascript',
    json: 'application/json',
    svg: 'image/svg+xml',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    ico: 'image/x-icon',
    woff: 'font/woff',
    woff2: 'font/woff2'
  };

  function getMimeType(filePath) {
    const ext = String(filePath || '').split(/[?#]/)[0].split('.').pop().toLowerCase();
    return MIME_BY_EXT[ext] || 'application/octet-stream';
  }

  function isTextAsset(filePath) {
    return /\.(?:html?|css|m?js|json|svg|txt)$/i.test(String(filePath || '').split(/[?#]/)[0]);
  }

  function uint8ToBase64(u8) {
    if (typeof Buffer !== 'undefined') {
      return Buffer.from(u8).toString('base64');
    }
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < u8.length; i += chunk) {
      binary += String.fromCharCode.apply(null, u8.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  function resolveRelPath(baseFile, targetRel) {
    if (!targetRel || typeof targetRel !== 'string') return null;
    const cleanTarget = targetRel.trim().split(/[?#]/)[0];
    if (!cleanTarget || /^(?:https?:|data:|blob:|javascript:|mailto:|about:|moz-extension:|chrome-extension:)/i.test(cleanTarget)) {
      return null;
    }
    const baseDir = baseFile && baseFile.includes('/')
      ? baseFile.slice(0, baseFile.lastIndexOf('/') + 1)
      : '';
    const combined = cleanTarget.startsWith('/') ? cleanTarget.slice(1) : `${baseDir}${cleanTarget}`;
    const segs = [];
    for (const part of combined.split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') segs.pop();
      else segs.push(part);
    }
    return segs.join('/');
  }

  /**
   * Builds the chrome.* / browser.* shim prepended to USER_SCRIPT content scripts
   * so virtual extensions can call chrome.storage.*, chrome.i18n.*, and chrome.runtime.*
   * routed through Firefox's browser.runtime.onUserScriptMessage channel.
   */
  function buildUserScriptChromeShim(bundle) {
    const safeMeta = {
      id: bundle.extensionId,
      manifest: bundle.manifest || {},
      messages: bundle.messages || {}
    };
    return `(function () {
  'use strict';
  const META = ${JSON.stringify(safeMeta)};
  const rawSend = (typeof browser !== 'undefined' && browser.runtime && typeof browser.runtime.sendMessage === 'function')
    ? browser.runtime.sendMessage.bind(browser.runtime)
    : null;

  function rpc(method, args, cb) {
    const p = rawSend
      ? Promise.resolve(rawSend({ __sfJitUserScriptRpc: true, extId: META.id, method, args }))
      : Promise.resolve(undefined);
    if (typeof cb === 'function') {
      p.then((res) => cb(res), () => cb(undefined));
      return undefined;
    }
    return p;
  }

  function makeEvent() {
    return { addListener: () => {}, removeListener: () => {}, hasListener: () => false, hasListeners: () => false };
  }

  function makeStorageArea(area) {
    return {
      onChanged: makeEvent(),
      get: (keys, cb) => rpc('storage.get', { area, keys: keys === undefined ? null : keys }, cb),
      set: (items, cb) => rpc('storage.set', { area, items: items || {} }, cb),
      remove: (keys, cb) => rpc('storage.remove', { area, keys }, cb),
      clear: (cb) => rpc('storage.clear', { area }, cb),
      getBytesInUse: (_k, cb) => { if (typeof cb === 'function') { cb(0); return; } return Promise.resolve(0); }
    };
  }

  const api = {
    runtime: {
      id: META.id,
      lastError: null,
      getManifest: () => META.manifest,
      getURL: (p) => String(p || '').replace(/^\\/+/, ''),
      sendMessage: (a, b, c) => {
        const msg = typeof a === 'string' ? b : a;
        const cb = typeof b === 'function' ? b : (typeof c === 'function' ? c : null);
        return rpc('runtime.sendMessage', { message: msg }, cb);
      },
      onMessage: makeEvent()
    },
    storage: {
      local: makeStorageArea('local'),
      sync: makeStorageArea('sync'),
      session: makeStorageArea('session'),
      managed: makeStorageArea('managed'),
      onChanged: makeEvent()
    },
    i18n: {
      getUILanguage: () => navigator.language || 'en',
      getMessage: (key, subs) => {
        if (!key) return '';
        if (key === '@@extension_id') return META.id;
        const lower = String(key).toLowerCase();
        let entry = META.messages[key];
        if (!entry) {
          for (const k of Object.keys(META.messages)) {
            if (k.toLowerCase() === lower) { entry = META.messages[k]; break; }
          }
        }
        if (!entry || typeof entry.message !== 'string') return '';
        let out = entry.message;
        const arr = Array.isArray(subs) ? subs : (subs !== undefined ? [subs] : []);
        arr.forEach((val, idx) => {
          out = out.replace(new RegExp('\\\\$' + (idx + 1), 'g'), String(val));
        });
        return out;
      }
    }
  };
  globalThis.chrome = Object.assign(globalThis.chrome || {}, api);
  globalThis.browser = Object.assign(globalThis.browser || {}, api);
})();\n`;
  }

  /**
   * Matches a URL against a WebExtension match pattern (<all_urls>, *://*.example.com/*, etc.).
   */
  function matchesUrlPattern(urlStr, pattern) {
    if (!urlStr || !pattern) return false;
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch (_) {
      return false;
    }
    if (!/^(?:https?|file|ftp):$/.test(parsed.protocol)) return false;
    if (pattern === '<all_urls>') return true;

    const m = pattern.match(/^(\*|https?|file|ftp):\/\/([^/]*)\/(.*)$/i);
    if (!m) return false;
    const [, schemePat, hostPat, pathPat] = m;

    if (schemePat === '*') {
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    } else if (`${schemePat.toLowerCase()}:` !== parsed.protocol) {
      return false;
    }

    if (parsed.protocol !== 'file:' && hostPat !== '*') {
      const host = parsed.hostname.toLowerCase();
      const targetHost = hostPat.toLowerCase();
      if (targetHost.startsWith('*.')) {
        const bare = targetHost.slice(2);
        if (host !== bare && !host.endsWith(`.${bare}`)) return false;
      } else if (host !== targetHost) {
        return false;
      }
    }

    const escapedPath = pathPat
      .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*');
    const pathRe = new RegExp(`^/${escapedPath}$`);
    const fullPath = `${parsed.pathname}${parsed.search}`;
    return pathRe.test(fullPath) || pathRe.test(parsed.pathname);
  }

  function contentScriptMatchesUrl(cs, urlStr) {
    if (!cs || !Array.isArray(cs.matches)) return false;
    if (!cs.matches.some(p => matchesUrlPattern(urlStr, p))) return false;
    if (Array.isArray(cs.excludeMatches) && cs.excludeMatches.some(p => matchesUrlPattern(urlStr, p))) {
      return false;
    }
    return true;
  }

  /**
   * Extracts a compact, self-contained virtual extension bundle from a translated JSZip archive.
   */
  async function extractVirtualBundle(translatedZip, translatedManifest, extensionId, meta = {}) {
    const tm = translatedManifest || {};
    const surfaces = {};
    const addSurface = (key, rawPath) => {
      if (typeof rawPath === 'string' && rawPath && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawPath)) {
        surfaces[key] = rawPath.replace(/^(?:\.\/|\/)+/, '');
      }
    };
    addSurface('popup', tm.action?.default_popup || tm.browser_action?.default_popup);
    addSurface('sidebar', tm.sidebar_action?.default_panel);
    addSurface('options', tm.options_ui?.page);
    addSurface('newtab', tm.chrome_url_overrides?.newtab);

    // Extract default locale messages for chrome.i18n.getMessage
    let messages = {};
    const defLoc = tm.default_locale || 'en';
    for (const candLoc of [defLoc, 'en', 'en_US']) {
      const locEntry = Object.keys(translatedZip.files).find(
        k => k.toLowerCase() === `_locales/${candLoc.toLowerCase()}/messages.json`
      );
      if (locEntry && !translatedZip.files[locEntry].dir) {
        try {
          messages = JSON.parse(await translatedZip.files[locEntry].async('text'));
          break;
        } catch (_) {}
      }
    }

    // Extract content scripts and stylesheets directly
    const contentScripts = [];
    for (const cs of (tm.content_scripts || [])) {
      const jsCodes = [];
      const cssCodes = [];
      for (const jsPath of (cs.js || [])) {
        if (jsPath === 'silverfox-shim.js') continue;
        const f = translatedZip.file(jsPath);
        if (f) {
          try { jsCodes.push(await f.async('text')); } catch (_) {}
        }
      }
      for (const cssPath of (cs.css || [])) {
        const f = translatedZip.file(cssPath);
        if (f) {
          try { cssCodes.push(await f.async('text')); } catch (_) {}
        }
      }
      if (jsCodes.length > 0 || cssCodes.length > 0) {
        contentScripts.push({
          matches: cs.matches || [],
          excludeMatches: cs.exclude_matches || [],
          runAt: cs.run_at || 'document_idle',
          allFrames: Boolean(cs.all_frames),
          world: cs.world || 'ISOLATED',
          jsCodes,
          cssCodes
        });
      }
    }

    // Collect extension assets needed for UI surfaces (text files + bounded binary data URIs)
    const files = {};
    let totalBytes = 0;
    for (const [name, entry] of Object.entries(translatedZip.files)) {
      if (!entry || entry.dir) continue;
      if (name === 'silverfox-shim.js' || name.startsWith('_locales/')) continue;
      const uncompSize = entry._data?.uncompressedSize || 0;
      if (uncompSize > MAX_ASSET_BYTES) continue;
      if (totalBytes + uncompSize > MAX_BUNDLE_BYTES) continue;

      try {
        if (isTextAsset(name)) {
          const text = await entry.async('text');
          totalBytes += text.length;
          if (totalBytes <= MAX_BUNDLE_BYTES) {
            files[name] = { kind: 'text', mime: getMimeType(name), data: text };
          }
        } else if (/\.(?:png|jpe?g|gif|webp|ico|woff2?)$/i.test(name)) {
          const u8 = await entry.async('uint8array');
          totalBytes += u8.byteLength;
          if (totalBytes <= MAX_BUNDLE_BYTES) {
            const mime = getMimeType(name);
            files[name] = { kind: 'dataurl', mime, data: `data:${mime};base64,${uint8ToBase64(u8)}` };
          }
        }
      } catch (_) {}
    }

    return {
      extensionId: String(extensionId).toLowerCase(),
      geckoId: tm.browser_specific_settings?.gecko?.id || `${extensionId}@silverfox.jit`,
      name: meta.name || tm.name || 'Extension',
      version: tm.version || '1.0.0',
      store: meta.store || 'chrome',
      enabled: meta.enabled !== false,
      installedAt: new Date().toISOString(),
      manifest: tm,
      surfaces,
      messages,
      contentScripts,
      files
    };
  }

  /**
   * Builds the postMessage-backed chrome.* / browser.* shim injected into sandboxed JIT UI iframes
   * and userScripts content contexts.
   */
  function buildJitBridgeScript(bundle) {
    const safeMeta = {
      id: bundle.extensionId,
      manifest: bundle.manifest || {},
      messages: bundle.messages || {}
    };
    return `(function () {
  'use strict';
  const META = ${escapeInlineScriptEnd(JSON.stringify(safeMeta))};
  let seq = 0;
  const pending = new Map();

  window.addEventListener('message', (ev) => {
    const d = ev && ev.data;
    if (!d || d.__sfJitReply !== true || !pending.has(d.reqId)) return;
    const entry = pending.get(d.reqId);
    pending.delete(d.reqId);
    if (d.error) entry.reject(new Error(d.error));
    else entry.resolve(d.result);
  });

  function rpc(method, args, cb) {
    const reqId = 'jit_' + (++seq) + '_' + Date.now();
    const p = new Promise((resolve, reject) => {
      pending.set(reqId, { resolve, reject });
      setTimeout(() => {
        if (pending.has(reqId)) {
          pending.delete(reqId);
          resolve(undefined);
        }
      }, 8000);
    });
    window.parent.postMessage({ __sfJitRpc: true, extId: META.id, reqId, method, args }, '*');
    if (typeof cb === 'function') {
      p.then((res) => cb(res), () => cb(undefined));
      return undefined;
    }
    return p;
  }

  function makeEvent() {
    const listeners = new Set();
    return {
      addListener: (fn) => { if (typeof fn === 'function') listeners.add(fn); },
      removeListener: (fn) => { listeners.delete(fn); },
      hasListener: (fn) => listeners.has(fn),
      hasListeners: () => listeners.size > 0,
      _emit: (...a) => { for (const fn of listeners) { try { fn(...a); } catch (_) {} } }
    };
  }

  function makeStorageArea(area) {
    const onChanged = makeEvent();
    return {
      onChanged,
      get: (keys, cb) => rpc('storage.get', { area, keys: keys === undefined ? null : keys }, cb),
      set: (items, cb) => rpc('storage.set', { area, items: items || {} }, cb),
      remove: (keys, cb) => rpc('storage.remove', { area, keys }, cb),
      clear: (cb) => rpc('storage.clear', { area }, cb),
      getBytesInUse: (_keys, cb) => {
        if (typeof cb === 'function') { cb(0); return undefined; }
        return Promise.resolve(0);
      }
    };
  }

  const storageChanged = makeEvent();
  const runtimeOnMessage = makeEvent();

  const chromeApi = {
    runtime: {
      id: META.id,
      lastError: null,
      getManifest: () => META.manifest,
      getURL: (p) => String(p || '').replace(/^\\/+/, ''),
      sendMessage: (a, b, c) => {
        const msg = typeof a === 'string' ? b : a;
        const cb = typeof b === 'function' ? b : (typeof c === 'function' ? c : null);
        return rpc('runtime.sendMessage', { message: msg }, cb);
      },
      connect: () => ({
        name: 'jit',
        postMessage: () => {},
        disconnect: () => {},
        onMessage: makeEvent(),
        onDisconnect: makeEvent()
      }),
      onMessage: runtimeOnMessage,
      onInstalled: makeEvent(),
      onStartup: makeEvent(),
      getPlatformInfo: (cb) => rpc('runtime.getPlatformInfo', {}, cb),
      openOptionsPage: (cb) => rpc('runtime.openOptionsPage', {}, cb)
    },
    storage: {
      local: makeStorageArea('local'),
      sync: makeStorageArea('sync'),
      session: makeStorageArea('session'),
      managed: makeStorageArea('managed'),
      onChanged: storageChanged
    },
    i18n: {
      getUILanguage: () => navigator.language || 'en',
      getMessage: (key, subs) => {
        if (!key) return '';
        if (key === '@@extension_id') return META.id;
        const lower = String(key).toLowerCase();
        let entry = META.messages[key];
        if (!entry) {
          for (const k of Object.keys(META.messages)) {
            if (k.toLowerCase() === lower) { entry = META.messages[k]; break; }
          }
        }
        if (!entry || typeof entry.message !== 'string') return '';
        let out = entry.message;
        const arr = Array.isArray(subs) ? subs : (subs !== undefined ? [subs] : []);
        arr.forEach((val, idx) => {
          out = out.replace(new RegExp('\\\\$' + (idx + 1), 'g'), String(val));
        });
        return out;
      }
    },
    tabs: {
      query: (queryInfo, cb) => rpc('tabs.query', { queryInfo: queryInfo || {} }, cb),
      getCurrent: (cb) => rpc('tabs.getCurrent', {}, cb),
      create: (createProps, cb) => rpc('tabs.create', { createProps: createProps || {} }, cb),
      update: (tabId, updateProps, cb) => {
        if (typeof tabId === 'object') return rpc('tabs.update', { tabId: null, updateProps: tabId }, updateProps);
        return rpc('tabs.update', { tabId, updateProps: updateProps || {} }, cb);
      },
      sendMessage: (_tabId, _msg, cb) => {
        if (typeof cb === 'function') { cb(undefined); return undefined; }
        return Promise.resolve(undefined);
      },
      onUpdated: makeEvent(),
      onActivated: makeEvent(),
      onRemoved: makeEvent()
    },
    action: {
      setBadgeText: (d, cb) => rpc('action.noop', d, cb),
      setBadgeBackgroundColor: (d, cb) => rpc('action.noop', d, cb),
      setTitle: (d, cb) => rpc('action.noop', d, cb),
      setIcon: (d, cb) => rpc('action.noop', d, cb),
      onClicked: makeEvent()
    },
    notifications: {
      create: (id, opts, cb) => {
        if (typeof id === 'object') return rpc('notifications.create', { id: '', options: id }, opts);
        return rpc('notifications.create', { id, options: opts || {} }, cb);
      },
      clear: (_id, cb) => rpc('action.noop', {}, cb),
      onClicked: makeEvent()
    },
    permissions: {
      contains: (_p, cb) => { if (typeof cb === 'function') { cb(true); return; } return Promise.resolve(true); },
      request: (_p, cb) => { if (typeof cb === 'function') { cb(true); return; } return Promise.resolve(true); }
    },
    sidePanel: {
      setOptions: () => Promise.resolve(),
      setPanelBehavior: () => Promise.resolve(),
      open: () => rpc('runtime.openSidebar', {})
    },
    offscreen: {
      createDocument: () => Promise.resolve(),
      closeDocument: () => Promise.resolve(),
      hasDocument: () => Promise.resolve(false)
    }
  };
  chromeApi.browserAction = chromeApi.action;
  window.chrome = Object.assign(window.chrome || {}, chromeApi);
  window.browser = Object.assign(window.browser || {}, chromeApi);
})();`;
  }

  function findBundleFile(files, targetPath) {
    if (!targetPath || !files) return null;
    if (files[targetPath]) return { key: targetPath, entry: files[targetPath] };
    const lower = targetPath.toLowerCase();
    for (const k of Object.keys(files)) {
      if (k.toLowerCase() === lower) return { key: k, entry: files[k] };
    }
    return null;
  }

  function toDataUri(entry) {
    if (!entry) return null;
    if (entry.kind === 'dataurl') return entry.data;
    if (entry.mime === 'image/svg+xml') {
      return `data:image/svg+xml;utf8,${encodeURIComponent(entry.data)}`;
    }
    return null;
  }

  function rewriteCssUrls(cssText, cssFileKey, files) {
    return String(cssText || '').replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (full, _q, rawUrl) => {
      const resolved = resolveRelPath(cssFileKey, rawUrl);
      if (!resolved) return full;
      const found = findBundleFile(files, resolved);
      const uri = found ? toDataUri(found.entry) : null;
      return uri ? `url("${uri}")` : full;
    });
  }

  function escapeInlineScriptEnd(jsText) {
    return String(jsText || '').replace(/<\/script/gi, '<\\/script');
  }

  /**
   * Compiles an HTML surface (popup, sidebar, options, newtab) from a virtual bundle:
   *   - cleanHtml + styles: CSP-safe markup & CSS array for jit-frame.html (zero inline scripts)
   *   - srcdoc: full inlined snapshot for inspection/testing
   */
  function compileJitHtmlDocument(bundle, requestedSurfaceOrPath = null) {
    if (!bundle || !bundle.files) {
      throw new Error('Virtual extension bundle has no UI files.');
    }
    const surfaces = bundle.surfaces || {};
    let htmlPath = requestedSurfaceOrPath;
    if (htmlPath && surfaces[htmlPath]) {
      htmlPath = surfaces[htmlPath];
    }
    if (!htmlPath) {
      htmlPath = surfaces.popup || surfaces.sidebar || surfaces.options || surfaces.newtab || null;
    }
    if (!htmlPath) {
      const anyHtml = Object.keys(bundle.files).find(k => /\.html?$/i.test(k));
      htmlPath = anyHtml || null;
    }
    if (!htmlPath) {
      throw new Error(`Extension "${bundle.name}" does not declare an HTML UI page.`);
    }

    const cleanHtmlPath = String(htmlPath).split(/[?#]/)[0].replace(/^(?:\.\/|\/)+/, '');
    const foundHtml = findBundleFile(bundle.files, cleanHtmlPath);
    if (!foundHtml || foundHtml.entry.kind !== 'text') {
      throw new Error(`HTML file "${cleanHtmlPath}" not found in virtual bundle.`);
    }

    let html = foundHtml.entry.data;
    const baseFile = foundHtml.key;
    const styles = [];

    // Strip any silverfox-shim.js script tag inserted for packaged .xpi mode
    html = html.replace(/<script\b[^>]*\bsrc=(['"])\/?silverfox-shim\.js\1[^>]*>\s*<\/script>/gi, '');

    // Collect & inline local <link rel="stylesheet" href="...">
    html = html.replace(/<link\b([^>]*?)>/gi, (full, attrs) => {
      if (!/\brel=(['"]?)stylesheet\1/i.test(attrs)) return full;
      const hrefMatch = attrs.match(/\bhref=(['"])([^'"]+)\1/i);
      if (!hrefMatch) return full;
      const resolved = resolveRelPath(baseFile, hrefMatch[2]);
      const cssFile = resolved ? findBundleFile(bundle.files, resolved) : null;
      if (!cssFile || cssFile.entry.kind !== 'text') return '';
      const inlinedCss = rewriteCssUrls(cssFile.entry.data, cssFile.key, bundle.files);
      styles.push(inlinedCss);
      return `<style data-sf-jit-href="${cssFile.key}">\n${inlinedCss}\n</style>`;
    });

    // Inline local <img src="..."> as data URIs
    html = html.replace(/(<img\b[^>]*?\bsrc=)(['"])([^'"]+)\2/gi, (full, prefix, quote, srcVal) => {
      const resolved = resolveRelPath(baseFile, srcVal);
      const imgFile = resolved ? findBundleFile(bundle.files, resolved) : null;
      const uri = imgFile ? toDataUri(imgFile.entry) : null;
      return uri ? `${prefix}${quote}${uri}${quote}` : full;
    });

    const cleanHtml = html.replace(/<script\b[\s\S]*?<\/script>/gi, '');

    // Also build full inlined srcdoc representation
    let srcdoc = html.replace(/<script\b([^>]*?)\bsrc=(['"])([^'"]+)\2([^>]*)>\s*<\/script>/gi, (full, pre, _q, srcVal, post) => {
      const resolved = resolveRelPath(baseFile, srcVal);
      const jsFile = resolved ? findBundleFile(bundle.files, resolved) : null;
      if (!jsFile || jsFile.entry.kind !== 'text') return '';
      const isModule = /\btype=(['"]?)module\1/i.test(`${pre} ${post}`);
      const typeAttr = isModule ? ' type="module"' : '';
      return `<script${typeAttr} data-sf-jit-src="${jsFile.key}">\n${escapeInlineScriptEnd(jsFile.entry.data)}\n</script>`;
    });

    const bridgeTag = `<script data-sf-jit-bridge="true">\n${buildJitBridgeScript(bundle)}\n</script>`;
    if (/<head(?:\s[^>]*)?>/i.test(srcdoc)) {
      srcdoc = srcdoc.replace(/<head(?:\s[^>]*)?>/i, (m) => `${m}\n${bridgeTag}`);
    } else {
      srcdoc = `${bridgeTag}\n${srcdoc}`;
    }

    return { htmlPath: baseFile, cleanHtml, styles, srcdoc };
  }

  const ALLOWED_STORAGE_AREAS = new Set(['local', 'sync', 'session', 'managed']);
  const FORBIDDEN_STORAGE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
  const MAX_JIT_STORAGE_BYTES = 512 * 1024; // 512 KB per virtual extension area

  /**
   * Executes a scoped RPC call on behalf of a sandboxed JIT extension UI or content script.
   */
  async function handleJitRpc(extId, bundle, method, args = {}, browserApi = global.browser, opts = {}) {
    const cleanId = String(extId || '').toLowerCase();
    const requestedArea = typeof args?.area === 'string' && ALLOWED_STORAGE_AREAS.has(args.area) ? args.area : 'local';
    const storageKey = `${STORAGE_KEY_DATA_PREFIX}${cleanId}:${requestedArea}`;
    const isUserScriptCaller = Boolean(opts && opts.fromUserScript);

    if (method === 'storage.get') {
      if (!browserApi?.storage?.local) return {};
      const raw = await browserApi.storage.local.get(storageKey);
      const bucket = (raw && raw[storageKey] && typeof raw[storageKey] === 'object') ? raw[storageKey] : {};
      const keys = args.keys;
      if (keys === null || keys === undefined) return { ...bucket };
      if (typeof keys === 'string') {
        return (!FORBIDDEN_STORAGE_KEYS.has(keys) && Object.prototype.hasOwnProperty.call(bucket, keys))
          ? { [keys]: bucket[keys] }
          : {};
      }
      if (Array.isArray(keys)) {
        const out = {};
        for (const k of keys) {
          if (typeof k === 'string' && !FORBIDDEN_STORAGE_KEYS.has(k) && Object.prototype.hasOwnProperty.call(bucket, k)) {
            out[k] = bucket[k];
          }
        }
        return out;
      }
      if (typeof keys === 'object') {
        const out = {};
        for (const [k, defVal] of Object.entries(keys)) {
          if (FORBIDDEN_STORAGE_KEYS.has(k)) continue;
          out[k] = Object.prototype.hasOwnProperty.call(bucket, k) ? bucket[k] : defVal;
        }
        return out;
      }
      return {};
    }

    if (method === 'storage.set') {
      if (!browserApi?.storage?.local) return null;
      const raw = await browserApi.storage.local.get(storageKey);
      const bucket = (raw && raw[storageKey] && typeof raw[storageKey] === 'object') ? { ...raw[storageKey] } : {};
      const items = (args && args.items && typeof args.items === 'object') ? args.items : {};
      for (const [k, v] of Object.entries(items)) {
        if (FORBIDDEN_STORAGE_KEYS.has(k)) continue;
        bucket[k] = v;
      }
      if (JSON.stringify(bucket).length > MAX_JIT_STORAGE_BYTES) {
        throw new Error('JIT extension storage quota exceeded (512 KB limit)');
      }
      await browserApi.storage.local.set({ [storageKey]: bucket });
      return null;
    }

    if (method === 'storage.remove') {
      if (!browserApi?.storage?.local) return null;
      const raw = await browserApi.storage.local.get(storageKey);
      const bucket = (raw && raw[storageKey] && typeof raw[storageKey] === 'object') ? { ...raw[storageKey] } : {};
      const list = Array.isArray(args.keys) ? args.keys : [args.keys];
      for (const k of list) {
        if (typeof k === 'string' && !FORBIDDEN_STORAGE_KEYS.has(k)) delete bucket[k];
      }
      await browserApi.storage.local.set({ [storageKey]: bucket });
      return null;
    }

    if (method === 'storage.clear') {
      if (browserApi?.storage?.local) {
        await browserApi.storage.local.remove(storageKey);
      }
      return null;
    }

    if (isUserScriptCaller) {
      // Content scripts in USER_SCRIPT world may only access scoped storage & runtime.sendMessage
      return null;
    }

    if (method === 'tabs.query') {
      const perms = Array.isArray(bundle?.manifest?.permissions) ? bundle.manifest.permissions : [];
      if (!perms.includes('tabs') || !browserApi?.tabs?.query) return [];
      const tabs = await browserApi.tabs.query({});
      return tabs
        .filter(t => t && t.url && !t.url.startsWith('moz-extension://'))
        .slice(0, 20)
        .map(t => ({ id: t.id, active: Boolean(t.active), title: t.title || '', url: t.url || '', windowId: t.windowId }));
    }

    if (method === 'tabs.create') {
      const rawUrl = String(args?.createProps?.url || '').trim();
      if (!rawUrl) return null;
      const isHttp = /^https?:\/\//i.test(rawUrl);
      let targetUrl = null;
      if (isHttp) {
        targetUrl = rawUrl;
      } else if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawUrl)) {
        const cleanRel = rawUrl.split(/[?#]/)[0].replace(/^(?:\.\/|\/)+/, '');
        if (!findBundleFile(bundle?.files, cleanRel)) {
          throw new Error('Blocked unknown relative path in JIT tabs.create');
        }
        targetUrl = browserApi.runtime.getURL(`jit/jit-runner.html?id=${encodeURIComponent(cleanId)}&path=${encodeURIComponent(cleanRel)}`);
      } else {
        throw new Error('Blocked unsafe URL scheme in JIT tabs.create');
      }
      if (browserApi?.tabs?.create) {
        const t = await browserApi.tabs.create({ url: targetUrl, active: true });
        return { id: t.id, url: targetUrl };
      }
      return null;
    }

    if (method === 'runtime.openOptionsPage' || method === 'runtime.openSidebar') {
      const surface = method === 'runtime.openSidebar' ? 'sidebar' : 'options';
      if (browserApi?.tabs?.create && browserApi?.runtime?.getURL) {
        const url = browserApi.runtime.getURL(`jit/jit-runner.html?id=${encodeURIComponent(cleanId)}&surface=${surface}`);
        await browserApi.tabs.create({ url, active: true });
      }
      return null;
    }

    if (method === 'runtime.getPlatformInfo') {
      if (browserApi?.runtime?.getPlatformInfo) {
        return browserApi.runtime.getPlatformInfo();
      }
      return { os: 'mac', arch: 'x86-64' };
    }

    return null;
  }

  /**
   * Synchronizes enabled JIT virtual extensions with browser.userScripts (if available/granted).
   */
  async function syncUserScripts(jitMap, browserApi = global.browser) {
    if (!browserApi?.userScripts || typeof browserApi.userScripts.register !== 'function') {
      return { registered: 0, supported: false };
    }
    try {
      if (typeof browserApi.userScripts.configureWorld === 'function') {
        await browserApi.userScripts.configureWorld({ messaging: true }).catch(() => {});
      }
      if (typeof browserApi.userScripts.unregister === 'function') {
        await browserApi.userScripts.unregister().catch(() => {});
      }
      const toRegister = [];
      for (const bundle of Object.values(jitMap || {})) {
        if (!bundle || !bundle.enabled || !Array.isArray(bundle.contentScripts)) continue;
        const userScriptShim = buildUserScriptChromeShim(bundle);
        bundle.contentScripts.forEach((cs, idx) => {
          if (!Array.isArray(cs.jsCodes) || cs.jsCodes.length === 0) return;
          if (!Array.isArray(cs.matches) || cs.matches.length === 0) return;
          const isMain = cs.world === 'MAIN';
          const jsList = isMain
            ? cs.jsCodes.map(code => ({ code }))
            : [{ code: userScriptShim }, ...cs.jsCodes.map(code => ({ code }))];
          const entry = {
            id: `sf_jit_${bundle.extensionId}_${idx}`,
            matches: cs.matches,
            runAt: cs.runAt || 'document_idle',
            allFrames: Boolean(cs.allFrames),
            world: isMain ? 'MAIN' : 'USER_SCRIPT',
            js: jsList
          };
          if (Array.isArray(cs.excludeMatches) && cs.excludeMatches.length > 0) {
            entry.excludeMatches = cs.excludeMatches;
          }
          toRegister.push(entry);
        });
      }
      if (toRegister.length > 0) {
        await browserApi.userScripts.register(toRegister);
      }
      return { registered: toRegister.length, supported: true };
    } catch (err) {
      return { registered: 0, supported: false, error: err.message };
    }
  }

  /**
   * Injects matching content stylesheets from enabled JIT extensions into a tab via browser.scripting.insertCSS.
   */
  async function injectMatchingTabCss(tabId, url, jitMap, browserApi = global.browser) {
    if (!browserApi?.scripting?.insertCSS || !url || !/^https?:\/\//i.test(url)) return 0;
    let count = 0;
    for (const bundle of Object.values(jitMap || {})) {
      if (!bundle || !bundle.enabled || !Array.isArray(bundle.contentScripts)) continue;
      for (const cs of bundle.contentScripts) {
        if (!Array.isArray(cs.cssCodes) || cs.cssCodes.length === 0) continue;
        if (!contentScriptMatchesUrl(cs, url)) continue;
        for (const css of cs.cssCodes) {
          try {
            await browserApi.scripting.insertCSS({
              target: { tabId, allFrames: Boolean(cs.allFrames) },
              css
            });
            count++;
          } catch (_) {}
        }
      }
    }
    return count;
  }

  const JitHost = {
    STORAGE_KEY_EXTENSIONS,
    STORAGE_KEY_DATA_PREFIX,
    matchesUrlPattern,
    contentScriptMatchesUrl,
    extractVirtualBundle,
    compileJitHtmlDocument,
    handleJitRpc,
    syncUserScripts,
    injectMatchingTabCss
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = JitHost;
  } else {
    global.JitHost = JitHost;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
