/**
 * Silverfox Extension Translator & Repackager
 * Converts extracted Chrome extensions into standard Firefox WebExtensions (.xpi/.zip).
 */

(function (global) {
  'use strict';

  const SHIM_SOURCE = (typeof global !== 'undefined' && global.SILVERFOX_SHIM_SOURCE)
    || (typeof require !== 'undefined' ? require('./silverfox-shim') : '');

  /**
   * Sanitizes a string for safe use in file names and Gecko IDs.
   */
  function sanitizeIdentifier(str) {
    return (str || 'addon')
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '') || 'addon';
  }

  /**
   * Resolves WebExtension i18n placeholders like "__MSG_appName__" from _locales in ZIP.
   * Supports both full-string and embedded placeholders.
   */
  async function resolveManifestString(str, zip, manifest = {}) {
    if (!str || typeof str !== 'string') return '';
    if (!/__MSG_[A-Za-z0-9_@]+__/.test(str)) return str;

    const candidateLocales = [];
    if (manifest.default_locale) candidateLocales.push(manifest.default_locale);
    candidateLocales.push('en', 'en_US', 'en_GB');

    const localeDirs = new Set();
    for (const path of Object.keys(zip.files)) {
      const m = path.match(/^_locales\/([^\/]+)\/messages\.json$/i);
      if (m) localeDirs.add(m[1]);
    }

    async function lookupKey(key) {
      for (const loc of candidateLocales) {
        for (const actualLoc of localeDirs) {
          if (actualLoc.toLowerCase() === loc.toLowerCase()) {
            const val = await readMessageKey(zip, actualLoc, key);
            if (val) return val;
          }
        }
      }
      for (const actualLoc of localeDirs) {
        const val = await readMessageKey(zip, actualLoc, key);
        if (val) return val;
      }
      return null;
    }

    const tokenRegex = /__MSG_([A-Za-z0-9_@]+)__/g;
    const matches = [...str.matchAll(tokenRegex)];
    let resolved = str;
    for (const m of matches) {
      const replacement = await lookupKey(m[1]);
      if (replacement) {
        resolved = resolved.replace(m[0], replacement);
      }
    }
    return resolved;
  }

  async function readMessageKey(zip, locale, key) {
    const file = zip.file(`_locales/${locale}/messages.json`) ||
      Object.keys(zip.files).find(p => p.toLowerCase() === `_locales/${locale.toLowerCase()}/messages.json`) &&
      zip.file(Object.keys(zip.files).find(p => p.toLowerCase() === `_locales/${locale.toLowerCase()}/messages.json`));

    if (!file) return null;

    try {
      const json = JSON.parse(await file.async('text'));
      if (json[key]?.message) return json[key].message;

      const lowerKey = key.toLowerCase();
      for (const k of Object.keys(json)) {
        if (k.toLowerCase() === lowerKey && json[k]?.message) {
          return json[k].message;
        }
      }
    } catch (_) {}
    return null;
  }

  const VALID_RESOURCE_TYPES = new Set([
    'main_frame', 'sub_frame', 'stylesheet', 'script', 'image', 'font',
    'object', 'xmlhttprequest', 'ping', 'csp_report', 'media', 'websocket', 'other'
  ]);

  const VALID_ACTION_TYPES = new Set([
    'block', 'allow', 'redirect', 'upgradeScheme', 'modifyHeaders', 'allowAllRequests'
  ]);

  /**
   * Validates and sanitizes DeclarativeNetRequest rule JSON files for Firefox Gecko compatibility.
   */
  async function sanitizeDnrRulesets(zip, translated) {
    if (!translated.declarative_net_request?.rule_resources) return;
    const resources = translated.declarative_net_request.rule_resources;
    if (!Array.isArray(resources)) return;

    for (const res of resources) {
      if (!res.path) continue;
      const file = zip.file(res.path);
      if (!file) continue;

      try {
        const raw = JSON.parse(await file.async('text'));
        if (!Array.isArray(raw)) continue;

        const sanitized = [];
        const usedIds = new Set();
        for (const rule of raw) {
          if (rule && typeof rule === 'object' && typeof rule.id === 'number' && rule.id >= 1 && Number.isInteger(rule.id)) {
            usedIds.add(rule.id);
          }
        }
        const assignedIds = new Set();
        let idCounter = 1;

        for (const rule of raw) {
          if (!rule || typeof rule !== 'object') continue;
          const r = { ...rule };

          // 1. Validate action first before reserving an ID
          if (!r.action || !VALID_ACTION_TYPES.has(r.action.type)) {
            continue;
          }

          // 2. Ensure unique positive integer ID across the ruleset
          if (typeof r.id !== 'number' || r.id < 1 || !Number.isInteger(r.id) || assignedIds.has(r.id)) {
            while (usedIds.has(idCounter) || assignedIds.has(idCounter)) {
              idCounter++;
            }
            r.id = idCounter++;
          }
          assignedIds.add(r.id);

          // 3. Validate condition
          if (r.condition && typeof r.condition === 'object') {
            const cond = { ...r.condition };

            // Sanitize regex filter if present
            if (cond.regexFilter) {
              try {
                new RegExp(cond.regexFilter);
              } catch (_) {
                delete cond.regexFilter;
                cond.urlFilter = '*';
              }
            }

            // Sanitize resourceTypes
            if (Array.isArray(cond.resourceTypes)) {
              cond.resourceTypes = cond.resourceTypes.filter(rt => VALID_RESOURCE_TYPES.has(rt));
              if (cond.resourceTypes.length === 0) delete cond.resourceTypes;
            }
            if (Array.isArray(cond.excludedResourceTypes)) {
              cond.excludedResourceTypes = cond.excludedResourceTypes.filter(rt => VALID_RESOURCE_TYPES.has(rt));
              if (cond.excludedResourceTypes.length === 0) delete cond.excludedResourceTypes;
            }

            r.condition = cond;
          }

          sanitized.push(r);
          // Firefox Gecko limit: 30,000 rules per ruleset
          if (sanitized.length >= 30000) break;
        }

        zip.file(res.path, JSON.stringify(sanitized, null, 2));
      } catch (err) {
        console.warn(`[Silverfox] Could not sanitize DNR ruleset "${res.path}":`, err.message);
      }
    }
  }

  /**
   * Translates a parsed Chrome extension into a Firefox WebExtension package.
   */
  async function translateExtension(zip, extensionId, options = {}) {
    const CompatibilityEngine = global.CompatibilityEngine || (typeof require !== 'undefined' ? require('./compatibility-engine') : null);
    if (!CompatibilityEngine) {
      throw new Error('CompatibilityEngine module not loaded.');
    }

    // 1. Read manifest.json
    const manifestFile = zip.file('manifest.json');
    if (!manifestFile) {
      throw new Error('Corrupted package: manifest.json not found in archive root.');
    }

    let manifest;
    try {
      manifest = JSON.parse(await manifestFile.async('text'));
    } catch (e) {
      throw new Error(`Failed to parse manifest.json: ${e.message}`);
    }

    // 2. Resolve human-readable extension name from i18n locales or options
    let humanName = await resolveManifestString(manifest.name, zip, manifest);
    if ((!humanName || humanName.startsWith('__MSG_')) && options.name) {
      humanName = options.name;
    }
    if (!humanName || humanName.startsWith('__MSG_')) {
      humanName = 'Extension';
    }

    // 3. Scan code files and evaluate compatibility
    const scanResults = await CompatibilityEngine.scanZipForApis(zip);
    const report = CompatibilityEngine.evaluateCompatibility(manifest, scanResults, humanName);

    if (!report.compatible && !options.force) {
      return {
        success: false,
        compatible: false,
        report,
        name: humanName,
        version: manifest.version,
        error: 'Extension contains fatal incompatibilities with Firefox.'
      };
    }

    // 4. Transform manifest for Firefox WebExtensions
    const translated = JSON.parse(JSON.stringify(manifest));
    const safeName = sanitizeIdentifier(humanName);
    const shortId = extensionId ? extensionId.substring(0, 12) : 'addon';

    // A. Inject Gecko ID in browser_specific_settings
    translated.browser_specific_settings = translated.browser_specific_settings || {};
    translated.browser_specific_settings.gecko = translated.browser_specific_settings.gecko || {};
    if (!translated.browser_specific_settings.gecko.id) {
      translated.browser_specific_settings.gecko.id = options.geckoId || `${safeName}-${shortId}@silverfox.local`;
    }
    if (!translated.browser_specific_settings.gecko.strict_min_version) {
      translated.browser_specific_settings.gecko.strict_min_version = '109.0';
    }

    // B. Transform background scripts
    if (translated.background) {
      if (translated.manifest_version === 3 && translated.background.service_worker) {
        translated.background = {
          scripts: ['silverfox-shim.js', translated.background.service_worker],
          type: translated.background.type || 'module'
        };
      } else if (Array.isArray(translated.background.scripts)) {
        if (!translated.background.scripts.includes('silverfox-shim.js')) {
          translated.background.scripts.unshift('silverfox-shim.js');
        }
      }
    }

    // C. Strip Chrome-exclusive manifest keys (prevents Firefox schema validation warnings)
    delete translated.sandbox;
    delete translated.minimum_chrome_version;
    delete translated.key;
    delete translated.update_url;
    delete translated.offline_enabled;

    // D. Filter incompatible permissions
    const stripList = Object.keys(CompatibilityEngine.AUTO_STRIP_PERMISSIONS);
    if (Array.isArray(translated.permissions)) {
      translated.permissions = translated.permissions.filter(p => !stripList.includes(p));
      // Normalize declarativeNetRequestWithHostAccess to declarativeNetRequest in permissions
      if (translated.permissions.includes('declarativeNetRequestWithHostAccess') && !translated.permissions.includes('declarativeNetRequest')) {
        translated.permissions.push('declarativeNetRequest');
      }
    }
    if (Array.isArray(translated.optional_permissions)) {
      translated.optional_permissions = translated.optional_permissions.filter(p => !stripList.includes(p));

      // Firefox schema strictly restricts optional_permissions.
      // In particular, declarativeNetRequest and declarativeNetRequestWithHostAccess
      // are rejected by Firefox in optional_permissions.
      // If requested as optional, promote declarativeNetRequest to required permissions
      // and strip unsupported entries from optional_permissions.
      const dnrOptionalKeys = ['declarativeNetRequest', 'declarativeNetRequestWithHostAccess'];
      const hasDnrOptional = translated.optional_permissions.some(p => dnrOptionalKeys.includes(p));
      if (hasDnrOptional) {
        translated.permissions = translated.permissions || [];
        if (!translated.permissions.includes('declarativeNetRequest')) {
          translated.permissions.push('declarativeNetRequest');
        }
        translated.optional_permissions = translated.optional_permissions.filter(p => !dnrOptionalKeys.includes(p));
      }

      // Filter any other non-permitted optional permission strings (Firefox only allows specific APIs or match patterns)
      const validFirefoxOptional = new Set([
        'idle', 'menus.overrideContext', 'search', 'tabGroups', 'activeTab',
        'cookies', 'publicSuffix', 'scripting', 'webRequest', 'webRequestAuthProvider',
        'webRequestBlocking', 'webRequestFilterResponse', 'webRequestFilterResponse.serviceWorkerScript',
        'clipboardRead', 'clipboardWrite', 'geolocation', 'notifications',
        'bookmarks', 'browsingData', 'devtools', 'find', 'history', 'pkcs11',
        'sessions', 'tabs', 'tabHide', 'topSites', 'browserSettings',
        'declarativeNetRequestFeedback', 'downloads', 'downloads.open',
        'management', 'privacy', 'proxy', 'nativeMessaging', 'webNavigation',
        'trialML', 'userScripts'
      ]);

      translated.optional_permissions = translated.optional_permissions.filter(p => {
        if (validFirefoxOptional.has(p)) return true;
        if (p === '<all_urls>' || /^(https?|wss?|file|ftp|\*):\/\/(\*|\*\.[^*/]+|[^*/]+)\/.*$/.test(p) || /^file:\/\/\/.*$/.test(p)) {
          return true;
        }
        return false;
      });

      if (translated.optional_permissions.length === 0) {
        delete translated.optional_permissions;
      }
    }

    // E. Prepend shim to content_scripts
    if (Array.isArray(translated.content_scripts)) {
      for (const cs of translated.content_scripts) {
        if (Array.isArray(cs.js) && !cs.js.includes('silverfox-shim.js')) {
          cs.js.unshift('silverfox-shim.js');
        }
      }
    }

    // F. WebAssembly CSP & Sandbox Support
    // Firefox requires 'wasm-unsafe-eval' in script-src to permit WebAssembly.instantiate() / compile().
    const hasWasm = Object.keys(zip.files).some(f => f.toLowerCase().endsWith('.wasm') || f.toLowerCase().includes('wasm'));
    if (hasWasm || translated.content_security_policy) {
      const injectWasmDirective = (cspStr) => {
        let ep = (typeof cspStr === 'string' && cspStr.trim()) ? cspStr.trim() : "script-src 'self'; object-src 'self';";
        if (!ep.includes("'wasm-unsafe-eval'")) {
          if (ep.includes('script-src')) {
            ep = ep.replace(/script-src\s+([^;]+)/, "script-src $1 'wasm-unsafe-eval'");
          } else {
            if (!ep.endsWith(';')) ep += ';';
            ep += " script-src 'self' 'wasm-unsafe-eval';";
          }
        }
        return ep;
      };

      if (translated.manifest_version === 2) {
        const rawCsp = typeof translated.content_security_policy === 'string'
          ? translated.content_security_policy
          : (translated.content_security_policy && translated.content_security_policy.extension_pages);
        translated.content_security_policy = injectWasmDirective(rawCsp);
      } else {
        const cspObj = (translated.content_security_policy && typeof translated.content_security_policy === 'object')
          ? { ...translated.content_security_policy }
          : {};
        // Strip Chrome-only sandbox CSP directive to avoid Firefox manifest validation warning
        delete cspObj.sandbox;
        cspObj.extension_pages = injectWasmDirective(cspObj.extension_pages);
        translated.content_security_policy = cspObj;
      }
    }

    // G. DeclarativeNetRequest ruleset validation & sanitization
    await sanitizeDnrRulesets(zip, translated);

    // Strip OS metadata and merge backup files (.DS_Store, Thumbs.db, __MACOSX, .orig/.rej)
    const junkFileRegex = /(?:^|\/)(?:\.DS_Store|Thumbs\.db|__MACOSX(?:\/.*)?|[^/]+\.(?:orig|rej))$/i;
    for (const fileKey of Object.keys(zip.files)) {
      if (junkFileRegex.test(fileKey)) {
        zip.remove(fileKey);
      }
    }

    // 5. Preserve native compression on untouched archive entries (avoids re-deflating STOREd media)
    const precompressedExt = /\.(?:png|jpe?g|gif|webp|avif|woff2?|mp[34]|ogg|webm|zip|gz|br)$/i;
    for (const entry of Object.values(zip.files)) {
      if (entry.dir) continue;
      if (entry._data && entry._data.compression) {
        entry.options.compression = entry._data.compression.magic === '\x08\x00' ? 'DEFLATE' : 'STORE';
      } else if (!entry.options.compression) {
        entry.options.compression = precompressedExt.test(entry.name) ? 'STORE' : 'DEFLATE';
      }
    }

    // 6. Inject runtime shim and write transformed manifest into ZIP
    zip.file('silverfox-shim.js', SHIM_SOURCE, { compression: 'DEFLATE', compressionOptions: { level: 6 } });
    zip.file('manifest.json', JSON.stringify(translated, null, 2), { compression: 'DEFLATE', compressionOptions: { level: 6 } });

    // 7. Repackage into .xpi
    const exportFormat = options.format || 'xpi';
    const filename = `${safeName}-${manifest.version || '1.0'}-firefox.${exportFormat}`;
    const output = await zip.generateAsync({
      type: typeof window !== 'undefined' ? 'blob' : 'uint8array'
    });

    const geckoId = translated.browser_specific_settings.gecko.id;
    return {
      success: true,
      compatible: true,
      report,
      filename,
      format: exportFormat,
      output,
      translatedManifest: translated,
      name: humanName,
      version: manifest.version,
      id: geckoId,
      geckoId
    };
  }

  const Translator = {
    EMBEDDED_SHIM_SOURCE: SHIM_SOURCE,
    SHIM_SOURCE,
    sanitizeIdentifier,
    resolveManifestString,
    translateExtension
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = Translator;
  } else {
    global.Translator = Translator;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
