/**
 * Silverfox Extension Translator & Repackager
 * Converts extracted Chrome extensions into standard Firefox WebExtensions (.xpi/.zip).
 */

(function (global) {
  'use strict';

  const SHIM_SOURCE = (typeof global !== 'undefined' && global.SILVERFOX_SHIM_SOURCE)
    || (typeof require !== 'undefined' ? require('./silverfox-shim') : '');

  // Per-ZIP cache of parsed _locales/*/messages.json files
  const zipLocaleCache = new WeakMap();

  /**
   * Builds the runtime shim script tailored with optional manifest metadata (OAuth2, classic SW preloads).
   */
  function buildShimSource(meta = {}) {
    const preamble = [];
    if (meta.oauth2 && typeof meta.oauth2 === 'object') {
      preamble.push(`globalThis.__SILVERFOX_OAUTH2__ = ${JSON.stringify(meta.oauth2)};`);
    }
    if (meta.swBaseDir) {
      preamble.push(`globalThis.__SILVERFOX_SW_BASE__ = ${JSON.stringify(meta.swBaseDir)};`);
    }
    if (Array.isArray(meta.preloadedScripts) && meta.preloadedScripts.length > 0) {
      preamble.push(`globalThis.__SILVERFOX_PRELOADED_SCRIPTS__ = ${JSON.stringify(meta.preloadedScripts)};`);
    }
    if (typeof meta.chromeExtId === 'string' && meta.chromeExtId) {
      preamble.push(`globalThis.__SILVERFOX_CHROME_EXT_ID__ = ${JSON.stringify(meta.chromeExtId)};`);
    }
    return preamble.length > 0 ? `${preamble.join('\n')}\n${SHIM_SOURCE}` : SHIM_SOURCE;
  }

  /**
   * Simplifies Chrome version strings into Firefox's strict 1..4 non-leading-zero integer format.
   */
  function sanitizeFirefoxVersion(ver) {
    const raw = String(ver || '1.0').trim();
    const parts = raw
      .split('.')
      .slice(0, 4)
      .map(seg => {
        const m = seg.match(/\d+/);
        return m ? String(parseInt(m[0], 10)) : '0';
      });
    while (parts.length < 2) parts.push('0');
    if (parts.every(p => p === '0')) parts[parts.length - 1] = '1';
    return parts.join('.');
  }

  /**
   * Linear scan checking whether a JSON string has a UTF-8 BOM or duplicate object keys.
   * When caseInsensitiveRoot is true (for _locales/<lang>/messages.json), root-level keys are
   * compared case-insensitively to match Mozilla addons-linter i18n validation rules.
   */
  function hasDuplicateJsonKeysOrBom(text, options = {}) {
    if (!text || typeof text !== 'string') return false;
    if (text.charCodeAt(0) === 0xFEFF) return true;
    const caseInsensitiveRoot = Boolean(options.caseInsensitiveRoot);
    const keyStack = [];
    let i = 0;
    const len = text.length;
    while (i < len) {
      const ch = text.charCodeAt(i);
      if (ch === 123) { // '{'
        keyStack.push(new Set());
        i++;
      } else if (ch === 125) { // '}'
        keyStack.pop();
        i++;
      } else if (ch === 34) { // '"'
        const start = i + 1;
        i++;
        let hasEscape = false;
        while (i < len) {
          const c = text.charCodeAt(i);
          if (c === 92) { hasEscape = true; i += 2; continue; }
          if (c === 34) break;
          i++;
        }
        const rawKey = text.slice(start, i);
        i++; // skip closing '"'
        while (i < len) {
          const ws = text.charCodeAt(i);
          if (ws === 32 || ws === 9 || ws === 10 || ws === 13) i++;
          else break;
        }
        if (i < len && text.charCodeAt(i) === 58 && keyStack.length > 0) { // ':'
          let unescaped = rawKey;
          if (hasEscape) {
            try { unescaped = JSON.parse(`"${rawKey}"`); } catch (_) { unescaped = rawKey; }
          }
          const cmpKey = (caseInsensitiveRoot && keyStack.length === 1)
            ? unescaped.toLowerCase()
            : unescaped;
          const currentSet = keyStack[keyStack.length - 1];
          if (currentSet.has(cmpKey)) return true;
          currentSet.add(cmpKey);
          i++;
        }
      } else {
        i++;
      }
    }
    return false;
  }

  /**
   * Sanitizes a Content Security Policy string for Firefox extension pages, stripping remote code
   * origins while preserving local/hash directives and injecting 'wasm-unsafe-eval' when needed.
   */
  function sanitizeFirefoxCsp(cspStr, hasWasm) {
    const raw = (typeof cspStr === 'string' && cspStr.trim()) ? cspStr.trim() : '';
    if (!raw && !hasWasm) return '';
    const base = raw || "script-src 'self'; object-src 'self';";
    const directives = base.split(';').map(d => d.trim()).filter(Boolean);
    const RESTRICTED_DIRS = new Set(['script-src', 'script-src-elem', 'worker-src', 'object-src']);
    const isAllowedLocalSource = (tok) => {
      if (tok === "'self'" || tok === "'none'" || tok === "'wasm-unsafe-eval'") return true;
      if (tok === 'blob:' || tok === 'filesystem:' || tok.startsWith('moz-extension:')) return true;
      if (/^'sha(?:256|384|512)-[A-Za-z0-9+/=_-]+'$/.test(tok)) return true;
      return false;
    };

    const out = [];
    let sawScriptSrc = false;
    let sawObjectSrc = false;
    let sawDefaultSrc = false;

    for (const dir of directives) {
      const tokens = dir.split(/\s+/).filter(Boolean);
      if (tokens.length === 0) continue;
      const name = tokens[0].toLowerCase();
      if (name === 'sandbox') continue;
      if (name === 'default-src') sawDefaultSrc = true;

      if (RESTRICTED_DIRS.has(name)) {
        if (name === 'script-src') sawScriptSrc = true;
        if (name === 'object-src') sawObjectSrc = true;
        const kept = tokens.slice(1).filter(isAllowedLocalSource);
        if (kept.length === 0 || (!kept.includes("'self'") && !kept.includes("'none'"))) {
          kept.unshift("'self'");
        }
        if (hasWasm && name === 'script-src' && !kept.includes("'wasm-unsafe-eval'")) {
          const noneIdx = kept.indexOf("'none'");
          if (noneIdx !== -1) kept.splice(noneIdx, 1, "'self'");
          kept.push("'wasm-unsafe-eval'");
        }
        out.push(`${name} ${kept.join(' ')}`);
      } else {
        out.push(tokens.join(' '));
      }
    }

    if (!sawScriptSrc && (hasWasm || sawDefaultSrc)) {
      out.push(hasWasm ? "script-src 'self' 'wasm-unsafe-eval'" : "script-src 'self'");
    }
    if (!sawObjectSrc && sawDefaultSrc) {
      out.push("object-src 'self'");
    }

    return out.length > 0 ? `${out.join('; ')};` : '';
  }

  /**
   * Resolves a path relative to a directory inside a POSIX-style ZIP archive.
   */
  function resolveZipRelativePath(baseDir, relPath) {
    if (!relPath || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(relPath)) return null;
    const combined = relPath.startsWith('/') ? relPath.slice(1) : `${baseDir || ''}${relPath}`;
    const parts = [];
    for (const seg of combined.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') parts.pop();
      else parts.push(seg);
    }
    return parts.join('/');
  }

  function skipLeadingTrivia(src, startPos = 0) {
    let pos = startPos;
    const len = src.length;
    while (pos < len) {
      const ch = src.charCodeAt(pos);
      if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 0xFEFF) {
        pos++;
        continue;
      }
      if (ch === 47 && src.charCodeAt(pos + 1) === 47) {
        pos += 2;
        while (pos < len && src.charCodeAt(pos) !== 10 && src.charCodeAt(pos) !== 13) pos++;
        continue;
      }
      if (ch === 47 && src.charCodeAt(pos + 1) === 42) {
        const end = src.indexOf('*/', pos + 2);
        pos = end >= 0 ? end + 2 : len;
        continue;
      }
      if ((ch === 39 || ch === 34) && src.slice(pos + 1, pos + 12) === `use strict${String.fromCharCode(ch)}`) {
        pos += 12;
        while (pos < len && (src.charCodeAt(pos) === 32 || src.charCodeAt(pos) === 9)) pos++;
        if (src.charCodeAt(pos) === 59) pos++;
        continue;
      }
      break;
    }
    return pos;
  }

  /**
   * Extracts unconditional top-level importScripts(...) paths from a classic MV3 service worker
   * so Firefox can load them synchronously via background.scripts without violating extension CSP.
   */
  async function extractStaticImportScripts(zip, swPath, swBaseDir) {
    const swFile = zip.file(swPath);
    if (!swFile) return [];
    let code;
    try {
      code = await swFile.async('text');
    } catch (_) {
      return [];
    }

    const preloaded = [];
    let pos = 0;
    while (pos < code.length) {
      pos = skipLeadingTrivia(code, pos);
      if (!code.startsWith('importScripts', pos)) break;
      const sub = code.slice(pos, pos + 4096);
      const callMatch = sub.match(/^importScripts\s*\(([^)]*)\)\s*;?/);
      if (!callMatch) break;
      const argsRaw = callMatch[1];
      const strRegex = /(['"])((?:\\.|(?!\1)[^\\])*)\1/g;
      let strMatch;
      while ((strMatch = strRegex.exec(argsRaw)) !== null) {
        const resolved = resolveZipRelativePath(swBaseDir, strMatch[2]);
        if (resolved && zip.file(resolved) && !preloaded.includes(resolved)) {
          preloaded.push(resolved);
        }
      }
      pos += callMatch[0].length;
    }
    return preloaded;
  }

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

  function getZipLocaleState(zip) {
    let state = zipLocaleCache.get(zip);
    if (!state) {
      const fileMap = new Map();
      const localeDirs = [];
      for (const p of Object.keys(zip.files)) {
        const m = p.match(/^_locales\/([^/]+)\/messages\.json$/i);
        if (m) {
          const loc = m[1];
          const lower = loc.toLowerCase();
          if (!fileMap.has(lower)) {
            fileMap.set(lower, zip.files[p]);
            localeDirs.push(loc);
          }
        }
      }
      state = { fileMap, localeDirs, parsedMap: new Map() };
      zipLocaleCache.set(zip, state);
    }
    return state;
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

    const { localeDirs } = getZipLocaleState(zip);

    async function lookupKey(key) {
      const tried = new Set();
      for (const loc of candidateLocales) {
        const lower = loc.toLowerCase();
        if (tried.has(lower)) continue;
        tried.add(lower);
        const val = await readMessageKey(zip, loc, key);
        if (val) return val;
      }
      for (const actualLoc of localeDirs) {
        const lower = actualLoc.toLowerCase();
        if (tried.has(lower)) continue;
        tried.add(lower);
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
        resolved = resolved.replace(m[0], () => replacement);
      }
    }
    return resolved;
  }

  function applyI18nPlaceholders(entry) {
    if (!entry || typeof entry.message !== 'string') return null;
    let msg = entry.message;
    if (entry.placeholders && typeof entry.placeholders === 'object' && msg.includes('$')) {
      const phMap = new Map();
      for (const [phKey, phVal] of Object.entries(entry.placeholders)) {
        if (phVal && typeof phVal.content === 'string') {
          phMap.set(phKey.toLowerCase(), phVal.content);
        }
      }
      msg = msg.replace(/\$([A-Za-z0-9_@]*)\$/g, (full, name) => {
        if (name === '') return '$';
        const lower = name.toLowerCase();
        return phMap.has(lower) ? phMap.get(lower) : full;
      });
    }
    return msg;
  }

  async function readMessageKey(zip, locale, key) {
    const state = getZipLocaleState(zip);
    const lowerLocale = locale.toLowerCase();
    const file = state.fileMap.get(lowerLocale);
    if (!file) return null;

    let parsed = state.parsedMap.get(lowerLocale);
    if (parsed === undefined) {
      try {
        const rawJson = JSON.parse(await file.async('text'));
        const lowerIndex = new Map();
        for (const [k, v] of Object.entries(rawJson)) {
          lowerIndex.set(k.toLowerCase(), v);
        }
        parsed = { rawJson, lowerIndex };
      } catch (_) {
        parsed = null;
      }
      state.parsedMap.set(lowerLocale, parsed);
    }
    if (!parsed) return null;

    const direct = parsed.rawJson[key] || parsed.lowerIndex.get(key.toLowerCase());
    return applyI18nPlaceholders(direct);
  }

  const VALID_RESOURCE_TYPES = new Set([
    'main_frame', 'sub_frame', 'stylesheet', 'script', 'image', 'font',
    'object', 'xmlhttprequest', 'ping', 'csp_report', 'media', 'websocket', 'other'
  ]);

  const VALID_ACTION_TYPES = new Set([
    'block', 'allow', 'redirect', 'upgradeScheme', 'modifyHeaders', 'allowAllRequests'
  ]);

  function normalizeMatchPattern(p) {
    if (typeof p !== 'string') return '';
    const s = p.trim();
    if (!s || s === '<all_urls>') return s;
    if (s === 'file://*') return 'file:///*';
    const fileTwoSlash = s.match(/^file:\/\/([^/].*)$/i);
    if (fileTwoSlash) return `file:///${fileTwoSlash[1]}`;
    if (/^(https?|wss?|ftp|\*):\/\/(\*|\*\.[^*/]+|[^*/]+)$/i.test(s)) {
      return `${s}/*`;
    }
    return s;
  }

  function isHostMatchPattern(p) {
    return p === '<all_urls>' ||
      /^(https?|wss?|ftp|\*):\/\/(\*|\*\.[^*/]+|[^*/]+)\/.*$/.test(p) ||
      /^file:\/\/\/.*$/.test(p);
  }

  function cleanManifestRelPath(p) {
    if (typeof p !== 'string') return p;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(p)) return p;
    return p.replace(/^(?:\.\/|\/)+/, '');
  }

  function buildZipLowerFileMap(zip) {
    const map = new Map();
    for (const [name, entry] of Object.entries(zip.files)) {
      if (!entry || entry.dir) continue;
      const lower = name.toLowerCase();
      if (!map.has(lower)) map.set(lower, name);
    }
    return map;
  }

  function resolveZipAssetPath(zip, lowerMap, rawPath, { allowQuery = false } = {}) {
    if (typeof rawPath !== 'string' || !rawPath) return null;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawPath)) return null;
    const cleaned = cleanManifestRelPath(rawPath.trim());
    if (!cleaned) return null;
    let basePath = cleaned;
    let suffix = '';
    if (allowQuery) {
      const qIdx = cleaned.search(/[?#]/);
      if (qIdx !== -1) {
        basePath = cleaned.slice(0, qIdx);
        suffix = cleaned.slice(qIdx);
      }
    }
    if (!basePath) return null;
    if (zip.file(basePath)) return `${basePath}${suffix}`;
    const matched = lowerMap.get(basePath.toLowerCase());
    return matched ? `${matched}${suffix}` : null;
  }

  /**
   * Validates and sanitizes DeclarativeNetRequest rule JSON files for Firefox Gecko compatibility.
   * Only re-serializes and re-compresses rulesets that actually required modification.
   */
  async function sanitizeDnrRulesets(zip, translated, lowerMap = null) {
    if (!translated.declarative_net_request) return;
    const resources = translated.declarative_net_request.rule_resources;
    if (!Array.isArray(resources) || resources.length === 0) {
      delete translated.declarative_net_request;
      return;
    }

    const fileMap = lowerMap || buildZipLowerFileMap(zip);
    const validResources = [];

    for (const res of resources) {
      if (!res || typeof res !== 'object' || !res.path) continue;
      const resolvedPath = resolveZipAssetPath(zip, fileMap, res.path);
      if (!resolvedPath) continue;
      const file = zip.file(resolvedPath);
      if (!file) continue;
      res.path = file.name;

      try {
        const raw = JSON.parse(await file.async('text'));
        if (!Array.isArray(raw)) continue;
        validResources.push(res);

        let modified = false;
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
          if (!rule || typeof rule !== 'object') {
            modified = true;
            continue;
          }
          const r = { ...rule };

          // 1. Validate action first before reserving an ID
          if (!r.action || !VALID_ACTION_TYPES.has(r.action.type)) {
            modified = true;
            continue;
          }

          // 2. Validate condition before reserving an ID
          if (r.condition && typeof r.condition === 'object') {
            const cond = { ...r.condition };

            // Sanitize RE2 regexFilter (e.g. inline (?i)) and drop unparseable regex rules
            if (typeof cond.regexFilter === 'string') {
              let rf = cond.regexFilter;
              if (rf.includes('(?i)')) {
                rf = rf.replace(/\(\?i\)/g, '');
                cond.isUrlFilterCaseSensitive = false;
                modified = true;
              }
              if (!rf) {
                modified = true;
                continue;
              }
              try {
                new RegExp(rf);
                cond.regexFilter = rf;
              } catch (_) {
                modified = true;
                continue;
              }
            }

            if (r.action.type === 'redirect' && r.action.redirect?.regexSubstitution && !cond.regexFilter) {
              modified = true;
              continue;
            }

            // Sanitize resourceTypes
            if (Array.isArray(cond.resourceTypes)) {
              const prevLen = cond.resourceTypes.length;
              cond.resourceTypes = cond.resourceTypes.filter(rt => VALID_RESOURCE_TYPES.has(rt));
              if (cond.resourceTypes.length !== prevLen) modified = true;
              if (cond.resourceTypes.length === 0) delete cond.resourceTypes;
            }
            if (Array.isArray(cond.excludedResourceTypes)) {
              const prevLen = cond.excludedResourceTypes.length;
              cond.excludedResourceTypes = cond.excludedResourceTypes.filter(rt => VALID_RESOURCE_TYPES.has(rt));
              if (cond.excludedResourceTypes.length !== prevLen) modified = true;
              if (cond.excludedResourceTypes.length === 0) delete cond.excludedResourceTypes;
            }

            r.condition = cond;
          } else if (r.action.type === 'redirect' && r.action.redirect?.regexSubstitution) {
            modified = true;
            continue;
          }

          // 3. Ensure unique positive integer ID across the ruleset
          if (typeof r.id !== 'number' || r.id < 1 || !Number.isInteger(r.id) || assignedIds.has(r.id)) {
            while (usedIds.has(idCounter) || assignedIds.has(idCounter)) {
              idCounter++;
            }
            r.id = idCounter++;
            modified = true;
          }
          assignedIds.add(r.id);

          sanitized.push(r);
          // Firefox Gecko limit: 30,000 rules per ruleset
          if (sanitized.length >= 30000) {
            if (raw.length > 30000) modified = true;
            break;
          }
        }

        if (modified) {
          zip.file(file.name, JSON.stringify(sanitized), {
            compression: 'DEFLATE',
            compressionOptions: { level: 6 }
          });
        }
      } catch (err) {
        console.warn(`[Silverfox] Could not sanitize DNR ruleset "${res.path}":`, err.message);
      }
    }

    if (validResources.length > 0) {
      translated.declarative_net_request.rule_resources = validResources;
    } else {
      delete translated.declarative_net_request;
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

    // 2. Resolve human-readable extension name from pre-evaluated cache, i18n locales, or options
    let humanName = options.resolvedName && !options.resolvedName.startsWith('__MSG_')
      ? options.resolvedName
      : await resolveManifestString(manifest.name, zip, manifest);
    if ((!humanName || humanName.startsWith('__MSG_')) && options.name) {
      humanName = options.name;
    }
    if (!humanName || humanName.startsWith('__MSG_')) {
      humanName = 'Extension';
    }

    // 3. Evaluate compatibility (reuse cached evaluation when available, or short-circuit fatal manifests)
    let report = options.cachedReport || null;
    if (!report) {
      const fastFatal = CompatibilityEngine.hasFatalManifestBlockers
        ? CompatibilityEngine.hasFatalManifestBlockers(manifest)
        : false;
      const scanResults = (fastFatal && !options.force)
        ? await CompatibilityEngine.scanZipForApis(zip, { skipJsScan: true })
        : await CompatibilityEngine.scanZipForApis(zip);
      report = CompatibilityEngine.evaluateCompatibility(manifest, scanResults, humanName);
    }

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
    const rawOauth2 = (manifest.oauth2 && typeof manifest.oauth2 === 'object') ? manifest.oauth2 : null;
    const rawExternallyConnectable = (manifest.externally_connectable && typeof manifest.externally_connectable === 'object')
      ? manifest.externally_connectable
      : null;
    const hadOffscreenPerm = Array.isArray(manifest.permissions) && manifest.permissions.includes('offscreen');
    const zipLowerMap = buildZipLowerFileMap(zip);
    const translated = JSON.parse(JSON.stringify(manifest));
    translated.version = sanitizeFirefoxVersion(translated.version);
    if (typeof humanName === 'string') {
      humanName = humanName.trim() || 'Extension';
    }
    const safeName = sanitizeIdentifier(humanName);
    const idSlug = safeName.slice(0, 32).replace(/-+$/g, '') || 'addon';
    const shortId = extensionId ? extensionId.substring(0, 12) : 'addon';

    // A. Inject Gecko ID (clamped <= 80 chars), Firefox 140+ MV3 baseline, and data_collection_permissions
    const legacyGeckoId = translated.applications?.gecko?.id || null;
    delete translated.applications;
    translated.browser_specific_settings = translated.browser_specific_settings || {};
    translated.browser_specific_settings.gecko = translated.browser_specific_settings.gecko || {};
    if (!translated.browser_specific_settings.gecko.id) {
      translated.browser_specific_settings.gecko.id = options.geckoId || legacyGeckoId || `${idSlug}-${shortId}@silverfox.local`;
    }
    const existingMinVer = translated.browser_specific_settings.gecko.strict_min_version;
    const existingMinMajor = existingMinVer ? parseInt(String(existingMinVer).split('.')[0], 10) : 0;
    if (!existingMinMajor || existingMinMajor < 140) {
      translated.browser_specific_settings.gecko.strict_min_version = '140.0';
    }
    if (translated.browser_specific_settings.gecko_android?.strict_min_version) {
      const androidMajor = parseInt(String(translated.browser_specific_settings.gecko_android.strict_min_version).split('.')[0], 10) || 0;
      if (androidMajor < 140) {
        translated.browser_specific_settings.gecko_android.strict_min_version = '140.0';
      }
    }
    if (!translated.browser_specific_settings.gecko.data_collection_permissions) {
      translated.browser_specific_settings.gecko.data_collection_permissions = { required: ['none'] };
    }

    // A2. Coerce Chrome MV3 object-valued "author" ({"email": "..."}), trim whitespace, & clamp >45-char names
    if (translated.author !== undefined && typeof translated.author !== 'string') {
      if (translated.author && typeof translated.author === 'object') {
        translated.author = String(translated.author.email || translated.author.name || '').trim();
      } else {
        translated.author = '';
      }
      if (!translated.author) delete translated.author;
    }
    if (typeof translated.name === 'string') {
      translated.name = translated.name.trim();
    }
    if (humanName && humanName.length > 45) {
      translated.name = humanName.slice(0, 45).trim();
    } else if (typeof translated.name === 'string' && !translated.name.startsWith('__MSG_') && translated.name.length > 45) {
      translated.name = translated.name.slice(0, 45).trim();
    }
    if (typeof translated.short_name === 'string') {
      translated.short_name = translated.short_name.trim();
      if (!translated.short_name) delete translated.short_name;
    }

    // A3. Translate Chrome side_panel -> Firefox sidebar_action (resolving case-mismatched paths)
    if (translated.side_panel && typeof translated.side_panel === 'object') {
      if (translated.side_panel.default_path && !translated.sidebar_action) {
        const resolvedPanel = resolveZipAssetPath(zip, zipLowerMap, translated.side_panel.default_path, { allowQuery: true });
        if (resolvedPanel) {
          translated.sidebar_action = {
            default_panel: resolvedPanel,
            default_title: (humanName || 'Sidebar').slice(0, 45)
          };
          if (translated.icons && typeof translated.icons === 'object') {
            translated.sidebar_action.default_icon = translated.icons;
          }
        }
      }
      delete translated.side_panel;
    }
    if (translated.sidebar_action && typeof translated.sidebar_action === 'object' && typeof translated.sidebar_action.default_panel === 'string') {
      const resolvedPanel = resolveZipAssetPath(zip, zipLowerMap, translated.sidebar_action.default_panel, { allowQuery: true });
      if (resolvedPanel) {
        translated.sidebar_action.default_panel = resolvedPanel;
      } else {
        delete translated.sidebar_action;
      }
    }

    // A4. Convert legacy Chrome options_page -> Firefox options_ui & resolve case-sensitive archive paths
    if (translated.options_page && !translated.options_ui) {
      translated.options_ui = { page: cleanManifestRelPath(translated.options_page) };
    }
    delete translated.options_page;
    if (translated.options_ui && typeof translated.options_ui.page === 'string') {
      const resolvedOpt = resolveZipAssetPath(zip, zipLowerMap, translated.options_ui.page, { allowQuery: true });
      if (resolvedOpt) {
        translated.options_ui.page = resolvedOpt;
      } else {
        delete translated.options_ui;
      }
    }
    if (typeof translated.devtools_page === 'string') {
      const resolvedDev = resolveZipAssetPath(zip, zipLowerMap, translated.devtools_page, { allowQuery: true });
      if (resolvedDev) {
        translated.devtools_page = resolvedDev;
      } else {
        delete translated.devtools_page;
      }
    }
    if (translated.icons && typeof translated.icons === 'object') {
      for (const k of Object.keys(translated.icons)) {
        if (typeof translated.icons[k] === 'string') {
          translated.icons[k] = resolveZipAssetPath(zip, zipLowerMap, translated.icons[k]) || cleanManifestRelPath(translated.icons[k]);
        }
      }
    }
    if (translated.chrome_url_overrides && typeof translated.chrome_url_overrides === 'object') {
      for (const k of Object.keys(translated.chrome_url_overrides)) {
        if (typeof translated.chrome_url_overrides[k] === 'string') {
          const resolvedOv = resolveZipAssetPath(zip, zipLowerMap, translated.chrome_url_overrides[k], { allowQuery: true });
          if (resolvedOv) {
            translated.chrome_url_overrides[k] = resolvedOv;
          } else {
            delete translated.chrome_url_overrides[k];
          }
        }
      }
      if (Object.keys(translated.chrome_url_overrides).length === 0) {
        delete translated.chrome_url_overrides;
      }
    }
    if (translated.chrome_settings_overrides && typeof translated.chrome_settings_overrides === 'object') {
      delete translated.chrome_settings_overrides.startup_pages;
      const sp = translated.chrome_settings_overrides.search_provider;
      if (sp && typeof sp === 'object' && typeof sp.favicon_url === 'string') {
        if (/^(?:https?|data):/i.test(sp.favicon_url)) {
          const iconVals = translated.icons && typeof translated.icons === 'object'
            ? [translated.icons['32'], translated.icons['48'], translated.icons['16'], ...Object.values(translated.icons)].filter(Boolean)
            : [];
          const localIcon = iconVals.find(ic => typeof ic === 'string' && resolveZipAssetPath(zip, zipLowerMap, ic));
          if (localIcon) {
            sp.favicon_url = resolveZipAssetPath(zip, zipLowerMap, localIcon);
          } else {
            delete sp.favicon_url;
          }
        } else {
          sp.favicon_url = resolveZipAssetPath(zip, zipLowerMap, sp.favicon_url) || cleanManifestRelPath(sp.favicon_url);
        }
      }
    }

    // B. Transform background scripts (preserve classic vs module semantics, lift importScripts, & prune empty background:{})
    let swBaseDir = '';
    let preloadedScripts = [];
    if (translated.background && typeof translated.background === 'object') {
      if (translated.manifest_version === 3 && translated.background.service_worker) {
        const swPath = resolveZipAssetPath(zip, zipLowerMap, translated.background.service_worker)
          || cleanManifestRelPath(translated.background.service_worker);
        const isModule = translated.background.type === 'module';
        const slashIdx = swPath.lastIndexOf('/');
        swBaseDir = slashIdx >= 0 ? swPath.slice(0, slashIdx + 1) : '';

        if (!isModule) {
          preloadedScripts = await extractStaticImportScripts(zip, swPath, swBaseDir);
        }

        const bgScripts = [...new Set(['silverfox-shim.js', ...preloadedScripts, swPath])];
        translated.background = { scripts: bgScripts };
        if (isModule) {
          translated.background.type = 'module';
        }
      } else if (Array.isArray(translated.background.scripts) && translated.background.scripts.length > 0) {
        translated.background.scripts = translated.background.scripts.map(
          s => resolveZipAssetPath(zip, zipLowerMap, s) || cleanManifestRelPath(s)
        );
        if (!translated.background.scripts.includes('silverfox-shim.js')) {
          translated.background.scripts.unshift('silverfox-shim.js');
        }
      } else if (typeof translated.background.page === 'string' && translated.background.page.trim()) {
        translated.background.page = resolveZipAssetPath(zip, zipLowerMap, translated.background.page, { allowQuery: true })
          || cleanManifestRelPath(translated.background.page);
      } else {
        delete translated.background;
      }
    } else if (translated.background !== undefined) {
      delete translated.background;
    }

    // C. Normalize incognito mode, commands.suggested_key, action popups, & strip Chrome-exclusive manifest keys
    if (translated.incognito === 'split') {
      translated.incognito = 'spanning';
    }
    const chromeExclusiveRootKeys = [
      'sandbox', 'minimum_chrome_version', 'key', 'update_url', 'offline_enabled',
      'oauth2', 'version_name', 'externally_connectable', 'tts_engine', 'trial_tokens',
      'requirements', 'cross_origin_opener_policy', 'cross_origin_embedder_policy',
      'file_browser_handlers', 'file_system_provider_capabilities', 'input_components',
      'import', 'export', 'platforms', 'nacl_modules', 'converted_from_user_script',
      'differential_fingerprint'
    ];
    for (const k of chromeExclusiveRootKeys) {
      delete translated[k];
    }
    for (const actKey of ['action', 'browser_action', 'page_action']) {
      const actObj = translated[actKey];
      if (actObj && typeof actObj === 'object') {
        if (translated.manifest_version === 3) delete actObj.browser_style;
        if (typeof actObj.default_popup === 'string') {
          const resolvedPopup = resolveZipAssetPath(zip, zipLowerMap, actObj.default_popup, { allowQuery: true });
          if (resolvedPopup) {
            actObj.default_popup = resolvedPopup;
          } else {
            delete actObj.default_popup;
          }
        }
        if (typeof actObj.default_icon === 'string') {
          actObj.default_icon = resolveZipAssetPath(zip, zipLowerMap, actObj.default_icon) || cleanManifestRelPath(actObj.default_icon);
        } else if (actObj.default_icon && typeof actObj.default_icon === 'object') {
          for (const sz of Object.keys(actObj.default_icon)) {
            if (typeof actObj.default_icon[sz] === 'string') {
              actObj.default_icon[sz] = resolveZipAssetPath(zip, zipLowerMap, actObj.default_icon[sz]) || cleanManifestRelPath(actObj.default_icon[sz]);
            }
          }
        }
      }
    }
    if (translated.manifest_version === 3 && translated.options_ui && typeof translated.options_ui === 'object') {
      delete translated.options_ui.browser_style;
    }
    if (translated.commands && typeof translated.commands === 'object') {
      const allowedCmdPlatforms = new Set(['default', 'mac', 'linux', 'windows', 'chromeos', 'android', 'ios']);
      for (const [cmdName, cmdVal] of Object.entries(translated.commands)) {
        if (!cmdVal || typeof cmdVal !== 'object') {
          delete translated.commands[cmdName];
          continue;
        }
        if (typeof cmdVal.suggested_key === 'string') {
          const trimmedKey = cmdVal.suggested_key.trim();
          if (trimmedKey) {
            cmdVal.suggested_key = { default: trimmedKey };
          } else {
            delete cmdVal.suggested_key;
          }
        } else if (cmdVal.suggested_key !== undefined) {
          if (!cmdVal.suggested_key || typeof cmdVal.suggested_key !== 'object' || Array.isArray(cmdVal.suggested_key)) {
            delete cmdVal.suggested_key;
          } else {
            const cleanSk = {};
            for (const [plat, shortcut] of Object.entries(cmdVal.suggested_key)) {
              if (allowedCmdPlatforms.has(plat) && typeof shortcut === 'string' && shortcut.trim()) {
                cleanSk[plat] = shortcut.trim();
              }
            }
            if (Object.keys(cleanSk).length > 0) {
              cmdVal.suggested_key = cleanSk;
            } else {
              delete cmdVal.suggested_key;
            }
          }
        }
      }
      if (Object.keys(translated.commands).length === 0) {
        delete translated.commands;
      }
    }

    // D. Filter incompatible permissions, demote userScripts to optional_permissions, & normalize MV3 host patterns
    const stripSet = new Set(Object.keys(CompatibilityEngine.AUTO_STRIP_PERMISSIONS));
    if (CompatibilityEngine.isAuxiliaryDebugger && CompatibilityEngine.isAuxiliaryDebugger(manifest)) {
      stripSet.add('debugger');
    }
    if (options.force) {
      for (const fatalPerm of Object.keys(CompatibilityEngine.FATAL_PERMISSIONS || {})) {
        stripSet.add(fatalPerm);
      }
      stripSet.add('debugger');
    }
    const isChromeInternalUrl = (s) => typeof s === 'string' && /^(?:chrome|chrome-extension):\/\//i.test(s);
    const isChromePrivatePerm = (s) => typeof s === 'string' && /Private$/.test(s);

    if (Array.isArray(translated.permissions)) {
      const keptPerms = [];
      for (const p of translated.permissions) {
        if (stripSet.has(p) || isChromeInternalUrl(p) || isChromePrivatePerm(p)) continue;
        if (translated.manifest_version === 3 && p === 'userScripts') {
          translated.optional_permissions = translated.optional_permissions || [];
          if (!translated.optional_permissions.includes('userScripts')) {
            translated.optional_permissions.push('userScripts');
          }
          continue;
        }
        const normPerm = normalizeMatchPattern(p);
        if (translated.manifest_version === 3 && isHostMatchPattern(normPerm)) {
          translated.host_permissions = translated.host_permissions || [];
          if (!translated.host_permissions.includes(normPerm)) {
            translated.host_permissions.push(normPerm);
          }
          continue;
        }
        const finalPerm = isHostMatchPattern(normPerm) ? normPerm : p;
        if (!keptPerms.includes(finalPerm)) {
          keptPerms.push(finalPerm);
        }
      }
      translated.permissions = keptPerms;
      if (translated.permissions.includes('declarativeNetRequestWithHostAccess') && !translated.permissions.includes('declarativeNetRequest')) {
        translated.permissions.push('declarativeNetRequest');
      }
    }

    if (hadOffscreenPerm) {
      translated.permissions = translated.permissions || [];
      if (!translated.permissions.includes('clipboardWrite')) {
        translated.permissions.push('clipboardWrite');
      }
    }

    // Pair webRequestAuthProvider with webRequestBlocking so Firefox onAuthRequired blocking responses succeed
    if (
      Array.isArray(translated.permissions) &&
      translated.permissions.includes('webRequestAuthProvider') &&
      !translated.permissions.includes('webRequestBlocking')
    ) {
      translated.permissions.push('webRequestBlocking');
    }

    // Apply per-extension recipe overrides when registered
    const ExtensionRecipes = global.ExtensionRecipes || (typeof require !== 'undefined' ? (() => {
      try { return require('./extension-recipes'); } catch (_) { return null; }
    })() : null);
    if (ExtensionRecipes && typeof ExtensionRecipes.applyManifestRecipe === 'function') {
      ExtensionRecipes.applyManifestRecipe(translated, extensionId);
    }

    if (Array.isArray(translated.host_permissions)) {
      translated.host_permissions = [...new Set(
        translated.host_permissions
          .filter(p => !isChromeInternalUrl(p))
          .map(normalizeMatchPattern)
          .filter(isHostMatchPattern)
      )];
      if (translated.host_permissions.length === 0) delete translated.host_permissions;
    }

    if (Array.isArray(translated.optional_permissions)) {
      translated.optional_permissions = translated.optional_permissions.filter(
        p => !stripSet.has(p) && !isChromeInternalUrl(p) && !isChromePrivatePerm(p)
      );

      // Promote Firefox PermissionNoPrompt keys that Chrome allows in optional_permissions
      // but Firefox schema restricts to required permissions (causes zero extra install prompts)
      const promoteToRequired = new Set([
        'activeTab', 'alarms', 'contextualIdentities', 'declarativeNetRequest',
        'declarativeNetRequestWithHostAccess', 'dns', 'identity',
        'menus.overrideContext', 'storage', 'theme', 'unlimitedStorage'
      ]);
      const validFirefoxOptional = new Set([
        'bookmarks', 'browserSettings', 'browsingData', 'clipboardRead', 'clipboardWrite',
        'contextMenus', 'cookies', 'declarativeNetRequestFeedback', 'devtools', 'downloads',
        'downloads.open', 'find', 'geolocation', 'history', 'idle', 'management', 'menus',
        'nativeMessaging', 'notifications', 'pkcs11', 'privacy', 'proxy', 'publicSuffix',
        'scripting', 'search', 'sessions', 'tabGroups', 'tabHide', 'tabs', 'topSites',
        'trialML', 'userScripts', 'webNavigation', 'webRequest', 'webRequestAuthProvider',
        'webRequestBlocking', 'webRequestFilterResponse', 'webRequestFilterResponse.serviceWorkerScript'
      ]);

      const nextOptionalPerms = [];
      for (const p of translated.optional_permissions) {
        const normOpt = normalizeMatchPattern(p);
        if (promoteToRequired.has(p)) {
          const targetPerm = p === 'declarativeNetRequestWithHostAccess' ? 'declarativeNetRequest' : p;
          translated.permissions = translated.permissions || [];
          if (!translated.permissions.includes(targetPerm)) {
            translated.permissions.push(targetPerm);
          }
        } else if (validFirefoxOptional.has(p)) {
          if (!nextOptionalPerms.includes(p)) {
            nextOptionalPerms.push(p);
          }
        } else if (isHostMatchPattern(normOpt)) {
          if (translated.manifest_version === 3) {
            translated.optional_host_permissions = translated.optional_host_permissions || [];
            if (!translated.optional_host_permissions.includes(normOpt)) {
              translated.optional_host_permissions.push(normOpt);
            }
          } else if (!nextOptionalPerms.includes(normOpt)) {
            nextOptionalPerms.push(normOpt);
          }
        }
      }
      translated.optional_permissions = nextOptionalPerms;

      if (translated.optional_permissions.length === 0) {
        delete translated.optional_permissions;
      }
    }

    if (Array.isArray(translated.optional_host_permissions)) {
      translated.optional_host_permissions = [...new Set(
        translated.optional_host_permissions
          .filter(p => !isChromeInternalUrl(p))
          .map(normalizeMatchPattern)
          .filter(isHostMatchPattern)
      )];
      if (translated.optional_host_permissions.length === 0) delete translated.optional_host_permissions;
    }

    // E. Normalize content_scripts match patterns, resolve case-sensitive paths, & prepend shim to isolated world
    if (Array.isArray(translated.content_scripts)) {
      const validContentScripts = [];
      for (const cs of translated.content_scripts) {
        if (!cs || typeof cs !== 'object' || !Array.isArray(cs.matches)) continue;
        cs.matches = [...new Set(
          cs.matches
            .filter(m => !isChromeInternalUrl(m))
            .map(normalizeMatchPattern)
            .filter(isHostMatchPattern)
        )];
        if (cs.matches.length === 0) continue;

        if (Array.isArray(cs.exclude_matches)) {
          cs.exclude_matches = [...new Set(
            cs.exclude_matches
              .filter(m => !isChromeInternalUrl(m))
              .map(normalizeMatchPattern)
              .filter(isHostMatchPattern)
          )];
          if (cs.exclude_matches.length === 0) delete cs.exclude_matches;
        }

        if (Array.isArray(cs.js)) {
          cs.js = cs.js
            .map(s => s === 'silverfox-shim.js' ? s : resolveZipAssetPath(zip, zipLowerMap, s))
            .filter(Boolean);
          if (cs.js.length > 0 && cs.world !== 'MAIN' && !cs.js.includes('silverfox-shim.js')) {
            cs.js.unshift('silverfox-shim.js');
          }
          if (cs.js.length === 0) delete cs.js;
        }
        if (Array.isArray(cs.css)) {
          cs.css = cs.css
            .map(c => resolveZipAssetPath(zip, zipLowerMap, c))
            .filter(Boolean);
          if (cs.css.length === 0) delete cs.css;
        }

        if ((cs.js && cs.js.length > 0) || (cs.css && cs.css.length > 0)) {
          validContentScripts.push(cs);
        }
      }
      if (validContentScripts.length > 0) {
        translated.content_scripts = validContentScripts;
      } else {
        delete translated.content_scripts;
      }
    }

    // E1b. Auto-bridge externally_connectable web-app <-> extension RPC on matching origins
    if (rawExternallyConnectable && Array.isArray(rawExternallyConnectable.matches) && extensionId) {
      const extMatches = [...new Set(
        rawExternallyConnectable.matches
          .filter(m => !isChromeInternalUrl(m))
          .map(normalizeMatchPattern)
          .filter(isHostMatchPattern)
      )];
      if (extMatches.length > 0) {
        const mainBridgeSrc = `(function () {
  'use strict';
  const EXT_ID = ${JSON.stringify(extensionId)};
  window.chrome = window.chrome || {};
  window.chrome.runtime = window.chrome.runtime || {};
  const origSend = typeof window.chrome.runtime.sendMessage === 'function'
    ? window.chrome.runtime.sendMessage.bind(window.chrome.runtime)
    : null;
  window.chrome.runtime.sendMessage = function (targetId, message, options, callback) {
    const cb = typeof options === 'function' ? options : callback;
    if (typeof targetId !== 'string' || targetId.toLowerCase() !== EXT_ID.toLowerCase()) {
      return origSend ? origSend(targetId, message, options, callback) : undefined;
    }
    const reqId = 'sf_ext_' + Math.random().toString(36).slice(2) + '_' + Date.now();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        window.removeEventListener('message', onReply);
        if (typeof cb === 'function') cb(undefined);
        resolve(undefined);
      }, 10000);
      function onReply(ev) {
        if (ev.source !== window || ev.origin !== window.location.origin || !ev.data || ev.data.__sfExtReply !== reqId) return;
        clearTimeout(timer);
        window.removeEventListener('message', onReply);
        if (typeof cb === 'function') cb(ev.data.response);
        resolve(ev.data.response);
      }
      if (!window.location.origin || window.location.origin === 'null') {
        clearTimeout(timer);
        if (typeof cb === 'function') cb(undefined);
        resolve(undefined);
        return;
      }
      window.addEventListener('message', onReply);
      window.postMessage({ __sfExtReq: reqId, payload: message }, window.location.origin);
    });
  };
})();\n`;
        const relayBridgeSrc = `(function () {
  'use strict';
  const rt = (typeof browser !== 'undefined' && browser.runtime) ? browser.runtime : (typeof chrome !== 'undefined' && chrome.runtime);
  if (!rt || typeof rt.sendMessage !== 'function') return;
  window.addEventListener('message', (ev) => {
    if (ev.source !== window || !window.location.origin || window.location.origin === 'null' || ev.origin !== window.location.origin || !ev.data || !ev.data.__sfExtReq) return;
    const reqId = ev.data.__sfExtReq;
    const targetOrigin = window.location.origin;
    Promise.resolve(rt.sendMessage({
      __silverfoxExternalBridge: true,
      payload: ev.data.payload,
      origin: targetOrigin,
      url: location.href
    })).then(
      (response) => window.postMessage({ __sfExtReply: reqId, response }, targetOrigin),
      () => window.postMessage({ __sfExtReply: reqId, response: undefined }, targetOrigin)
    );
  });
})();\n`;
        zip.file('silverfox-external-main.js', mainBridgeSrc, { compression: 'DEFLATE', compressionOptions: { level: 6 } });
        zip.file('silverfox-external-relay.js', relayBridgeSrc, { compression: 'DEFLATE', compressionOptions: { level: 6 } });
        translated.content_scripts = translated.content_scripts || [];
        if (translated.manifest_version === 3) {
          translated.content_scripts.push({
            matches: extMatches,
            js: ['silverfox-external-main.js'],
            run_at: 'document_start',
            world: 'MAIN'
          });
        }
        translated.content_scripts.push({
          matches: extMatches,
          js: ['silverfox-external-relay.js'],
          run_at: 'document_start'
        });
      }
    }

    // E2. Sanitize MV3 web_accessible_resources (strip use_dynamic_url, Chrome extension_ids, and chrome-extension:// matches)
    if (translated.manifest_version === 3 && Array.isArray(translated.web_accessible_resources)) {
      const cleanedWar = [];
      for (const entry of translated.web_accessible_resources) {
        if (!entry || typeof entry !== 'object') continue;
        const copy = { ...entry };
        delete copy.use_dynamic_url;
        if (Array.isArray(copy.resources)) {
          copy.resources = copy.resources
            .filter(r => typeof r === 'string' && r.trim().length > 0)
            .map(cleanManifestRelPath)
            .filter(Boolean);
        }
        if (Array.isArray(copy.matches)) {
          const hadChromeExt = copy.matches.some(isChromeInternalUrl);
          copy.matches = [...new Set(
            copy.matches
              .filter(m => !isChromeInternalUrl(m))
              .map(normalizeMatchPattern)
              .filter(isHostMatchPattern)
          )];
          if (copy.matches.length === 0 && hadChromeExt) {
            copy.matches = ['<all_urls>'];
          }
          if (copy.matches.length === 0) delete copy.matches;
        }
        if (Array.isArray(copy.extension_ids)) {
          copy.extension_ids = copy.extension_ids.filter(id => typeof id === 'string' && !/^[a-p]{32}$/i.test(id));
          if (copy.extension_ids.length === 0) delete copy.extension_ids;
        }
        if ((Array.isArray(copy.matches) && copy.matches.length > 0) || (Array.isArray(copy.extension_ids) && copy.extension_ids.length > 0)) {
          cleanedWar.push(copy);
        }
      }
      if (cleanedWar.length > 0) {
        translated.web_accessible_resources = cleanedWar;
      } else {
        delete translated.web_accessible_resources;
      }
    }

    // F. Prune junk files, nested/orphan _locales/ subdirectories, & case-insensitive duplicate locale keys
    const junkFileRegex = /(?:^|\/)(?:\.DS_Store|Thumbs\.db|__MACOSX(?:\/.*)?|[^/]+\.(?:orig|rej))$/i;
    for (const fileKey of Object.keys(zip.files)) {
      if (junkFileRegex.test(fileKey)) {
        zip.remove(fileKey);
      }
    }

    // Hoist accidental _locales/_locales/<lang>/messages.json if top-level locale is missing, then prune
    // any _locales/<subdir>/ lacking messages.json (prevents Gecko NS_ERROR_FILE_NOT_FOUND install failure)
    for (const fileKey of Object.keys(zip.files)) {
      const nestedMatch = fileKey.match(/^_locales\/_locales\/([^/]+)\/messages\.json$/i);
      if (nestedMatch && !zip.files[fileKey].dir) {
        const targetLocalePath = `_locales/${nestedMatch[1]}/messages.json`;
        if (!zip.file(targetLocalePath)) {
          zip.file(targetLocalePath, await zip.files[fileKey].async('uint8array'));
        }
      }
    }
    const validLocaleDirs = new Map(); // lowerDir -> canonicalDir
    for (const fileKey of Object.keys(zip.files)) {
      if (zip.files[fileKey].dir) continue;
      const locMatch = fileKey.match(/^_locales\/([^/]+)\/messages\.json$/i);
      if (locMatch && locMatch[1].toLowerCase() !== '_locales') {
        validLocaleDirs.set(locMatch[1].toLowerCase(), locMatch[1]);
      }
    }
    for (const fileKey of Object.keys(zip.files)) {
      if (!/^_locales(?:\/|$)/i.test(fileKey)) continue;
      if (validLocaleDirs.size === 0) {
        zip.remove(fileKey);
        continue;
      }
      if (/^_locales\/?$/i.test(fileKey)) continue;
      const dirOnlyMatch = fileKey.match(/^_locales\/([^/]+)\/$/i);
      if (dirOnlyMatch && validLocaleDirs.has(dirOnlyMatch[1].toLowerCase())) continue;
      const msgMatch = fileKey.match(/^_locales\/([^/]+)\/messages\.json$/i);
      if (msgMatch && validLocaleDirs.has(msgMatch[1].toLowerCase())) continue;
      zip.remove(fileKey);
    }
    if (validLocaleDirs.size === 0) {
      delete translated.default_locale;
    } else if (typeof translated.default_locale === 'string') {
      const matchedDef = validLocaleDirs.get(translated.default_locale.toLowerCase());
      if (matchedDef) {
        translated.default_locale = matchedDef;
      } else {
        translated.default_locale = validLocaleDirs.get('en') || [...validLocaleDirs.values()][0];
      }
    }

    // Deduplicate _locales/*/messages.json keys (exact & case-insensitive root keys) and strip UTF-8 BOMs
    for (const fileKey of Object.keys(zip.files)) {
      if (!zip.files[fileKey].dir && /^_locales\/[^/]+\/messages\.json$/i.test(fileKey)) {
        try {
          const rawLocaleText = await zip.files[fileKey].async('text');
          if (hasDuplicateJsonKeysOrBom(rawLocaleText, { caseInsensitiveRoot: true })) {
            const parsedLocale = JSON.parse(rawLocaleText.replace(/^\uFEFF/, ''));
            const dedupedLocale = {};
            const seenLowerToKey = new Map();
            for (const [k, v] of Object.entries(parsedLocale)) {
              const lk = k.toLowerCase();
              if (seenLowerToKey.has(lk)) {
                delete dedupedLocale[seenLowerToKey.get(lk)];
              }
              seenLowerToKey.set(lk, k);
              dedupedLocale[k] = v;
            }
            zip.file(fileKey, JSON.stringify(dedupedLocale), {
              compression: 'DEFLATE',
              compressionOptions: { level: 6 }
            });
          }
        } catch (_) {}
      }
    }

    const hasWasm = Object.keys(zip.files).some(
      f => !zip.files[f].dir && /\.wasm$/i.test(f)
    );

    if (translated.manifest_version === 2) {
      if (hasWasm || typeof translated.content_security_policy === 'string') {
        const rawCsp = typeof translated.content_security_policy === 'string'
          ? translated.content_security_policy
          : (translated.content_security_policy && translated.content_security_policy.extension_pages);
        const cleanedCsp = sanitizeFirefoxCsp(rawCsp, hasWasm);
        if (cleanedCsp) {
          translated.content_security_policy = cleanedCsp;
        } else {
          delete translated.content_security_policy;
        }
      }
    } else if (hasWasm || translated.content_security_policy) {
      const cspObj = (translated.content_security_policy && typeof translated.content_security_policy === 'object')
        ? { ...translated.content_security_policy }
        : {};
      delete cspObj.sandbox;
      if (hasWasm || typeof cspObj.extension_pages === 'string') {
        const cleanedEp = sanitizeFirefoxCsp(cspObj.extension_pages, hasWasm);
        if (cleanedEp) {
          cspObj.extension_pages = cleanedEp;
        } else {
          delete cspObj.extension_pages;
        }
      }
      if (Object.keys(cspObj).length > 0) {
        translated.content_security_policy = cspObj;
      } else {
        delete translated.content_security_policy;
      }
    }

    // G. DeclarativeNetRequest ruleset validation & sanitization
    await sanitizeDnrRulesets(zip, translated, zipLowerMap);

    // H. Inject silverfox-shim.js into extension HTML entrypoints (popup, options, sidebar, overrides, offscreen)
    const htmlEntrypoints = new Set();
    const addHtmlEntry = (p) => {
      if (typeof p !== 'string' || !p) return;
      const clean = cleanManifestRelPath(p.split(/[?#]/)[0]);
      if (clean && /\.html?$/i.test(clean) && zip.file(clean)) {
        htmlEntrypoints.add(clean);
      }
    };
    addHtmlEntry(translated.action?.default_popup);
    addHtmlEntry(translated.browser_action?.default_popup);
    addHtmlEntry(translated.page_action?.default_popup);
    addHtmlEntry(translated.options_ui?.page);
    addHtmlEntry(translated.sidebar_action?.default_panel);
    addHtmlEntry(translated.devtools_page);
    if (translated.chrome_url_overrides && typeof translated.chrome_url_overrides === 'object') {
      for (const p of Object.values(translated.chrome_url_overrides)) addHtmlEntry(p);
    }
    for (const fileKey of Object.keys(zip.files)) {
      if (!zip.files[fileKey].dir && /offscreen/i.test(fileKey) && /\.html?$/i.test(fileKey)) {
        htmlEntrypoints.add(fileKey);
      }
    }
    for (const htmlPath of htmlEntrypoints) {
      try {
        const htmlRaw = await zip.files[htmlPath].async('text');
        if (!htmlRaw.includes('silverfox-shim.js')) {
          const scriptTag = '<script src="/silverfox-shim.js"></script>';
          let patchedHtml;
          if (/<head(?:\s[^>]*)?>/i.test(htmlRaw)) {
            patchedHtml = htmlRaw.replace(/<head(?:\s[^>]*)?>/i, (m) => `${m}${scriptTag}`);
          } else {
            patchedHtml = `${scriptTag}${htmlRaw}`;
          }
          zip.file(htmlPath, patchedHtml, { compression: 'DEFLATE', compressionOptions: { level: 6 } });
        }
      } catch (_) {}
    }

    // I. Safe JS literal & CSS protocol normalization for chrome-extension:// references
    // Reuses single-pass scan results when available so untouched JS files are never decompressed twice
    const cleanOrigExtId = /^[a-p]{32}$/i.test(extensionId || '') ? extensionId.toLowerCase() : '';
    const jsOriginConcatRegex = /(['"])chrome-extension:\/\/\1\s*\+\s*(?:chrome|browser)\.runtime\.id\b/g;
    const usePreindexedJs = Boolean(report && report.jsScanCompleted && Array.isArray(report.chromeExtRefFiles));
    const jsCandidates = usePreindexedJs
      ? report.chromeExtRefFiles
      : Object.keys(zip.files).filter(fk => /\.(?:js|mjs)$/i.test(fk));
    const cssCandidates = cleanOrigExtId
      ? Object.keys(zip.files).filter(fk => /\.css$/i.test(fk))
      : [];

    const patchTargets = [...jsCandidates, ...cssCandidates];
    const PATCH_CONCURRENCY = zip.__isFastZip ? 16 : 8;
    for (let i = 0; i < patchTargets.length; i += PATCH_CONCURRENCY) {
      const batch = patchTargets.slice(i, i + PATCH_CONCURRENCY);
      await Promise.all(batch.map(async (fileKey) => {
        const entry = zip.files[fileKey];
        if (!entry || entry.dir) return;
        if (fileKey.startsWith('silverfox-')) return;
        if (entry._data && entry._data.uncompressedSize > 2 * 1024 * 1024) return;

        if (/\.(?:js|mjs)$/i.test(fileKey)) {
          try {
            const rawJs = await entry.async('text');
            if (!rawJs.includes('chrome-extension://')) return;
            const nextJs = rawJs.replace(jsOriginConcatRegex, "chrome.runtime.getURL('').slice(0, -1)");
            if (nextJs !== rawJs) {
              zip.file(fileKey, nextJs, { compression: 'DEFLATE', compressionOptions: { level: 6 } });
            }
          } catch (_) {}
        } else if (/\.css$/i.test(fileKey) && cleanOrigExtId) {
          try {
            const rawCss = await entry.async('text');
            if (!rawCss.toLowerCase().includes(`chrome-extension://${cleanOrigExtId}/`)) return;
            const idCssRegex = new RegExp(`chrome-extension://${cleanOrigExtId}/`, 'gi');
            const nextCss = rawCss.replace(idCssRegex, '/');
            if (nextCss !== rawCss) {
              zip.file(fileKey, nextCss, { compression: 'DEFLATE', compressionOptions: { level: 6 } });
            }
          } catch (_) {}
        }
      }));
    }

    // 5. Preserve native compression on untouched archive entries (FastZip handles this natively via zero-copy)
    if (!zip.__isFastZip) {
      const precompressedExt = /\.(?:png|jpe?g|gif|webp|avif|woff2?|mp[34]|ogg|webm|zip|gz|br)$/i;
      for (const entry of Object.values(zip.files)) {
        if (entry.dir) continue;
        if (entry._data && entry._data.compression) {
          entry.options.compression = entry._data.compression.magic === '\x08\x00' ? 'DEFLATE' : 'STORE';
        } else if (!entry.options.compression) {
          entry.options.compression = precompressedExt.test(entry.name) ? 'STORE' : 'DEFLATE';
        }
      }
    }

    // 6. Inject runtime shim and write transformed manifest into ZIP
    const shimContent = buildShimSource({
      oauth2: rawOauth2,
      swBaseDir,
      preloadedScripts,
      chromeExtId: /^[a-p]{32}$/i.test(extensionId || '') ? extensionId.toLowerCase() : ''
    });
    zip.file('silverfox-shim.js', shimContent, { compression: 'DEFLATE', compressionOptions: { level: 6 } });
    zip.file('manifest.json', JSON.stringify(translated, null, 2), { compression: 'DEFLATE', compressionOptions: { level: 6 } });

    // 7. Repackage into .xpi (or return in-memory JSZip directly for JIT host)
    const exportFormat = options.format || 'xpi';
    const filename = `${safeName}-${translated.version || '1.0'}-firefox.${exportFormat}`;
    const geckoId = translated.browser_specific_settings.gecko.id;
    if (options.returnZipOnly) {
      return {
        success: true,
        compatible: report.compatible,
        forced: !!(options.force && !report.compatible),
        report,
        filename,
        format: exportFormat,
        output: null,
        outputZip: zip,
        translatedManifest: translated,
        name: humanName,
        version: translated.version,
        id: geckoId,
        geckoId
      };
    }

    const output = await zip.generateAsync({
      type: typeof window !== 'undefined' ? 'blob' : 'uint8array'
    });

    return {
      success: true,
      compatible: report.compatible,
      forced: !!(options.force && !report.compatible),
      report,
      filename,
      format: exportFormat,
      output,
      translatedManifest: translated,
      name: humanName,
      version: translated.version,
      id: geckoId,
      geckoId
    };
  }

  const Translator = {
    EMBEDDED_SHIM_SOURCE: SHIM_SOURCE,
    SHIM_SOURCE,
    buildShimSource,
    sanitizeIdentifier,
    sanitizeFirefoxVersion,
    resolveManifestString,
    translateExtension
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = Translator;
  } else {
    global.Translator = Translator;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
