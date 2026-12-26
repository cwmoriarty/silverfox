/**
 * Silverfox Compatibility Engine
 * Analyzes Chrome Extension manifests and source code to determine compatibility
 * with Firefox WebExtensions, detecting fatal blockers vs fixable differences.
 */

(function (global) {
  'use strict';

  // Fatal API signatures that have no equivalent in Firefox and cannot be safely polyfilled
  const FATAL_APIS = {
    'chrome.debugger': {
      title: 'Chrome Remote Debugger Protocol (chrome.debugger)',
      reason: 'Firefox restricts remote debugging protocol access from standard WebExtensions for security isolation.',
      recommendation: 'Developer tools extensions relying on low-level Chrome debugging protocol cannot run on Firefox.'
    },
    'chrome.enterprise': {
      title: 'Chrome Enterprise Policy APIs (chrome.enterprise.*)',
      reason: 'Enterprise device and hardware policy APIs are exclusive to Google Chrome and Chrome OS managed environments.',
      recommendation: 'Enterprise device management extensions are incompatible with consumer Firefox.'
    },
    'chrome.fileSystemProvider': {
      title: 'Chrome OS File System Provider',
      reason: 'The fileSystemProvider API is exclusive to Chrome OS.',
      recommendation: 'Chrome OS filesystem integrations are not supported.'
    },
    'chrome.input.ime': {
      title: 'Chrome OS Input Method Editor (IME)',
      reason: 'Custom IME APIs are exclusive to Chrome OS operating system environments.',
      recommendation: 'IME extensions are not supported on Firefox.'
    },
    'chrome.vpnProvider': {
      title: 'Chrome OS VPN Provider API',
      reason: 'Low-level VPN routing APIs are Chrome OS specific.',
      recommendation: 'VPN provider extensions require native desktop VPN clients on Firefox.'
    },
    'chrome.documentScan': {
      title: 'Chrome Document Scan API',
      reason: 'Hardware scanner access is a Chrome OS-specific API.',
      recommendation: 'Document scanning APIs are not implemented in Firefox.'
    },
    'chrome.tabCapture': {
      title: 'Chrome Tab Capture API (chrome.tabCapture)',
      reason: 'Firefox WebExtensions do not implement the Chrome tabCapture media stream API.',
      recommendation: 'Use standard Web APIs such as navigator.mediaDevices.getDisplayMedia instead.'
    },
    'chrome.desktopCapture': {
      title: 'Chrome Desktop Capture API (chrome.desktopCapture)',
      reason: 'Firefox WebExtensions do not implement the Chrome desktopCapture picker API.',
      recommendation: 'Use standard Web APIs such as navigator.mediaDevices.getDisplayMedia instead.'
    }
  };

  // Required manifest permission(s) corresponding to each fatal API namespace
  const API_REQUIRED_PERMISSIONS = {
    'chrome.debugger': ['debugger'],
    'chrome.enterprise': [
      'enterprise.deviceAttributes',
      'enterprise.hardwarePlatform',
      'enterprise.networkingAttributes',
      'enterprise.platformKeys'
    ],
    'chrome.fileSystemProvider': ['fileSystemProvider'],
    'chrome.input.ime': ['input'],
    'chrome.vpnProvider': ['vpnProvider'],
    'chrome.documentScan': ['documentScan'],
    'chrome.tabCapture': ['tabCapture'],
    'chrome.desktopCapture': ['desktopCapture']
  };

  // Permissions in manifest that are fatal if declared
  const FATAL_PERMISSIONS = {
    'debugger': FATAL_APIS['chrome.debugger'],
    'fileSystemProvider': FATAL_APIS['chrome.fileSystemProvider'],
    'vpnProvider': FATAL_APIS['chrome.vpnProvider'],
    'documentScan': FATAL_APIS['chrome.documentScan'],
    'tabCapture': FATAL_APIS['chrome.tabCapture'],
    'desktopCapture': FATAL_APIS['chrome.desktopCapture'],
    'enterprise.deviceAttributes': FATAL_APIS['chrome.enterprise'],
    'enterprise.hardwarePlatform': FATAL_APIS['chrome.enterprise'],
    'enterprise.networkingAttributes': FATAL_APIS['chrome.enterprise'],
    'enterprise.platformKeys': FATAL_APIS['chrome.enterprise']
  };

  // Permissions that Firefox rejects during installation, but can be safely removed and polyfilled/shimmed
  const AUTO_STRIP_PERMISSIONS = {
    'accessibilityFeatures.modify': {
      title: 'Chrome Accessibility Features Modify Permission',
      reason: 'Chrome OS accessibility toggle permission stripped for Firefox compatibility.'
    },
    'accessibilityFeatures.read': {
      title: 'Chrome Accessibility Features Read Permission',
      reason: 'Chrome OS accessibility state permission stripped for Firefox compatibility.'
    },
    'audio': {
      title: 'Chrome OS Audio Device API',
      reason: 'Chrome OS hardware audio routing permission stripped.'
    },
    'background': {
      title: 'Chrome Background Persistence Permission',
      reason: 'Chrome-only background lifetime permission is unsupported in Firefox; stripped cleanly.'
    },
    'certificateProvider': {
      title: 'Chrome Certificate Provider Permission',
      reason: 'Chrome OS smart-card certificateProvider permission stripped.'
    },
    'contentSettings': {
      title: 'Chrome Content Settings API (chrome.contentSettings)',
      reason: 'Per-site contentSettings permission stripped and shimmed with safe defaults.'
    },
    'declarativeContent': {
      title: 'Declarative Content API',
      reason: 'Firefox does not support rule-based page actions via declarativeContent; Silverfox provides a no-op shim.'
    },
    'enterprise.reportingPrivate': {
      title: 'Chrome Enterprise Reporting Private Permission',
      reason: 'Private Chrome telemetry permission stripped.'
    },
    'favicon': {
      title: 'Chrome Favicon Permission',
      reason: 'Chrome MV3 _favicon permission is unsupported in Firefox; stripped and shimmed.'
    },
    'fileSystem': {
      title: 'Legacy Chrome App FileSystem Permission',
      reason: 'Deprecated Chrome App fileSystem permission stripped to satisfy Firefox manifest validation.'
    },
    'fileSystem.directory': {
      title: 'Legacy Chrome App FileSystem Directory Permission',
      reason: 'Deprecated Chrome App fileSystem.directory sub-permission stripped.'
    },
    'fileSystem.retainEntries': {
      title: 'Legacy Chrome App FileSystem RetainEntries Permission',
      reason: 'Deprecated Chrome App fileSystem.retainEntries sub-permission stripped.'
    },
    'fileSystem.write': {
      title: 'Legacy Chrome App FileSystem Write Permission',
      reason: 'Deprecated Chrome App fileSystem.write sub-permission stripped.'
    },
    'fontSettings': {
      title: 'Font Settings API',
      reason: 'Chrome font configuration API not present in Firefox; stripped to prevent installation rejection.'
    },
    'gcm': {
      title: 'Google Cloud Messaging (chrome.gcm)',
      reason: 'Chrome-exclusive push messaging permission stripped and runtime API shimmed.'
    },
    'identity.email': {
      title: 'Chrome Identity Email Sub-Permission',
      reason: 'Firefox uses base "identity" permission without "identity.email"; stripped cleanly.'
    },
    'loginState': {
      title: 'Chrome OS Login State Permission',
      reason: 'Chrome OS session state permission stripped.'
    },
    'metricsPrivate': {
      title: 'Chrome Internal Metrics Permission',
      reason: 'Google internal metricsPrivate permission stripped cleanly.'
    },
    'networkingPrivate': {
      title: 'Chrome Internal Networking Permission',
      reason: 'Chrome OS networkingPrivate permission stripped.'
    },
    'offscreen': {
      title: 'Chrome Offscreen Documents Bridge (chrome.offscreen)',
      reason: 'Offscreen permission stripped and bridged via a hidden DOM iframe in Firefox MV3 background page.'
    },
    'pageCapture': {
      title: 'Chrome MHTML Page Capture API (chrome.pageCapture)',
      reason: 'MHTML pageCapture permission is unsupported in Firefox; stripped and shimmed.'
    },
    'passwordsPrivate': {
      title: 'Chrome Internal Passwords Permission',
      reason: 'Chrome internal passwordsPrivate permission stripped.'
    },
    'permissions': {
      title: 'Redundant Manifest Permissions Entry',
      reason: 'chrome.permissions is always available without declaring "permissions" in manifest; stripped to satisfy Firefox.'
    },
    'platformKeys': {
      title: 'Chrome OS Platform Keys Permission',
      reason: 'Chrome OS hardware key permission stripped.'
    },
    'power': {
      title: 'Chrome Power Keep-Awake API (chrome.power)',
      reason: 'Chrome power management permission stripped and shimmed with no-op handlers.'
    },
    'printerProvider': {
      title: 'Chrome Printer Provider API',
      reason: 'Chrome OS printerProvider permission stripped to satisfy Firefox schema validation.'
    },
    'processes': {
      title: 'Chrome Task Manager Processes API',
      reason: 'Browser process manager access is not permitted in Firefox WebExtensions.'
    },
    'readingList': {
      title: 'Chrome Reading List API (chrome.readingList)',
      reason: 'Chrome readingList permission stripped and shimmed.'
    },
    'resourcesPrivate': {
      title: 'Chrome Internal Resources Permission',
      reason: 'Chrome internal resourcesPrivate permission stripped.'
    },
    'runtime': {
      title: 'Redundant Manifest Runtime Entry',
      reason: 'chrome.runtime is always available without declaring "runtime" in manifest; stripped to satisfy Firefox.'
    },
    'settingsPrivate': {
      title: 'Chrome Internal Settings Permission',
      reason: 'Chrome internal settingsPrivate permission stripped.'
    },
    'sidePanel': {
      title: 'Chrome Side Panel Bridge (chrome.sidePanel)',
      reason: 'Chrome sidePanel permission stripped and mapped to Firefox native sidebar_action / browser.sidebarAction.'
    },
    'system.cpu': {
      title: 'System CPU Info API',
      reason: 'Hardware CPU querying is Chrome-specific; stripped and shimmed with mock values.'
    },
    'system.display': {
      title: 'System Display Info API',
      reason: 'Display geometry querying is Chrome-specific; stripped and shimmed with screen dimensions.'
    },
    'system.memory': {
      title: 'System Memory Info API',
      reason: 'Hardware RAM querying is Chrome-specific; stripped and shimmed with mock values.'
    },
    'system.network': {
      title: 'System Network Interfaces API',
      reason: 'Network interface enumeration permission stripped.'
    },
    'system.storage': {
      title: 'System Storage Devices API',
      reason: 'Removable storage querying is Chrome-specific; stripped and shimmed.'
    },
    'tts': {
      title: 'Chrome Text-to-Speech API Bridge (chrome.tts)',
      reason: 'Chrome tts permission stripped and bridged to standard Web Speech API (speechSynthesis).'
    },
    'ttsEngine': {
      title: 'Text-to-Speech Engine Provider',
      reason: 'Firefox supports speech synthesis clients via Web Speech API but not custom ttsEngine providers.'
    },
    'usersPrivate': {
      title: 'Chrome Internal Users Permission',
      reason: 'Chrome OS usersPrivate permission stripped.'
    },
    'webAuthenticationProxy': {
      title: 'Chrome WebAuthn Remote Desktop Proxy Permission',
      reason: 'Chrome webAuthenticationProxy permission stripped.'
    },
    'windows': {
      title: 'Redundant Manifest Windows Entry',
      reason: 'chrome.windows does not use a separate "windows" manifest permission in Firefox; stripped cleanly.'
    }
  };

  // Single compiled regex matching all fatal Chrome API namespaces in one pass
  const FATAL_API_REGEX = new RegExp(
    '\\b(' +
      Object.keys(FATAL_APIS)
        .sort((a, b) => b.length - a.length)
        .map(k => k.replace(/\./g, '\\.'))
        .join('|') +
    ')\\b',
    'g'
  );

  const NATIVE_BINARY_REGEX = /\.(?:pexe|nexe|dll|so|dylib)$/i;

  /**
   * Determines whether "debugger" is an optional auxiliary capability on a multi-feature extension
   * (e.g. sidebar/action/content-script assistants whose Firefox ports omit debugger) rather than
   * a dedicated DevTools debugger extension.
   */
  function isAuxiliaryDebugger(manifest) {
    if (!manifest || typeof manifest !== 'object') return false;
    if (manifest.devtools_page) return false;
    const hasUserSurface = Boolean(
      manifest.side_panel ||
      manifest.sidebar_action ||
      manifest.action ||
      manifest.browser_action ||
      manifest.page_action ||
      manifest.omnibox ||
      manifest.chrome_url_overrides ||
      manifest.chrome_settings_overrides ||
      (Array.isArray(manifest.content_scripts) && manifest.content_scripts.length > 0)
    );
    return hasUserSurface;
  }

  /**
   * Fast manifest-only precheck to detect fatal blockers before decompressing JS files.
   */
  function hasFatalManifestBlockers(manifest) {
    if (!manifest || typeof manifest !== 'object') return true;
    const mv = manifest.manifest_version || 2;
    if (mv !== 2 && mv !== 3) return true;
    if (manifest.app) return true;
    const requiredPerms = Array.isArray(manifest.permissions) ? manifest.permissions : [];
    const auxDebugger = isAuxiliaryDebugger(manifest);
    for (const perm of requiredPerms) {
      if (perm === 'debugger' && auxDebugger) continue;
      if (FATAL_PERMISSIONS[perm]) return true;
    }
    return false;
  }

  /**
   * Evaluates a Chrome extension's manifest and optional scanned code for Firefox compatibility.
   *
   * @param {Object} manifest - Parsed manifest.json object.
   * @param {Object} [codeScanResults] - Optional map of detected API calls in .js files.
   * @returns {Object} Comprehensive evaluation report.
   */
  function evaluateCompatibility(manifest, codeScanResults = {}, resolvedName = null) {
    const blockers = [];
    const warnings = [];
    const fixes = [];
    const scannedApis = [];

    const name = resolvedName || manifest.name || 'Unnamed Extension';
    const version = manifest.version || '1.0.0';
    const mv = manifest.manifest_version || 2;

    // Check manifest version
    if (mv !== 2 && mv !== 3) {
      blockers.push({
        id: 'UNSUPPORTED_MANIFEST_VERSION',
        title: `Unsupported Manifest Version (v${mv})`,
        reason: `Firefox supports Manifest V2 and Manifest V3. Found Manifest Version ${mv}.`,
        recommendation: 'Extension manifest must be upgraded to V2 or V3.'
      });
    }

    // Reject legacy Chrome Packaged Apps
    if (manifest.app) {
      blockers.push({
        id: 'LEGACY_CHROME_APP',
        title: 'Legacy Chrome Packaged App (manifest.app)',
        reason: 'Deprecated Chrome Packaged Apps are not standard WebExtensions and cannot run in Firefox.',
        recommendation: 'Only browser extensions (Manifest V2 and V3) are supported.'
      });
    }

    const requiredPerms = Array.isArray(manifest.permissions) ? manifest.permissions : [];
    const optionalPerms = Array.isArray(manifest.optional_permissions) ? manifest.optional_permissions : [];
    const rawPermissions = [...requiredPerms, ...optionalPerms];
    const requiredPermSet = new Set(requiredPerms);
    const auxDebugger = isAuxiliaryDebugger(manifest);

    for (const perm of requiredPerms) {
      if (perm === 'debugger' && auxDebugger) {
        warnings.push({
          id: 'STRIPPED_PERMISSION_DEBUGGER',
          title: FATAL_APIS['chrome.debugger'].title,
          reason: 'Optional debugger permission stripped for Firefox; standard extension surfaces remain active and chrome.debugger calls return safe errors.',
          actionTaken: 'Permission removed from manifest; safe error-returning stub injected.',
          category: 'permission'
        });
        continue;
      }
      if (FATAL_PERMISSIONS[perm]) {
        const info = FATAL_PERMISSIONS[perm];
        blockers.push({
          id: `FATAL_PERMISSION_${perm.toUpperCase().replace(/\./g, '_')}`,
          title: info.title,
          reason: info.reason,
          recommendation: info.recommendation,
          category: 'permission'
        });
      }
    }

    for (const perm of optionalPerms) {
      if (FATAL_PERMISSIONS[perm] && !requiredPermSet.has(perm)) {
        const info = FATAL_PERMISSIONS[perm];
        warnings.push({
          id: `OPTIONAL_UNSUPPORTED_PERMISSION_${perm.toUpperCase().replace(/\./g, '_')}`,
          title: info.title,
          reason: `${info.reason} (Declared only in optional_permissions).`,
          actionTaken: 'Unsupported optional permission removed during translation.',
          category: 'permission'
        });
      }
    }

    for (const perm of rawPermissions) {
      if (AUTO_STRIP_PERMISSIONS[perm]) {
        const info = AUTO_STRIP_PERMISSIONS[perm];
        warnings.push({
          id: `STRIPPED_PERMISSION_${perm.toUpperCase().replace(/\./g, '_')}`,
          title: info.title,
          reason: info.reason,
          actionTaken: 'Permission removed from manifest to satisfy Firefox installation rules; runtime calls shimmed.',
          category: 'permission'
        });
      }
    }

    // Inspect optional_permissions for Firefox schema incompatibilities
    if (optionalPerms.length > 0) {
      const dnrOptional = optionalPerms.filter(
        p => p === 'declarativeNetRequest' || p === 'declarativeNetRequestWithHostAccess'
      );
      if (dnrOptional.length > 0) {
        const desc = 'Promoted declarativeNetRequest to required permissions and stripped from optional_permissions to satisfy Firefox schema validator.';
        fixes.push({
          id: 'DNR_OPTIONAL_PERMISSIONS_PROMOTED',
          title: 'Declarative Net Request in optional_permissions',
          description: desc,
          action: desc
        });
      }
    }

    // Inspect code scan results for fatal API usage vs unpermitted feature-detected/dead references
    if (codeScanResults && typeof codeScanResults === 'object') {
      for (const [apiName, occurrences] of Object.entries(codeScanResults)) {
        if (apiName === '__hasNativeBinaries') continue;
        if (occurrences && occurrences.length > 0) {
          scannedApis.push({ api: apiName, count: occurrences.length, locations: occurrences.slice(0, 5) });

          for (const [fatalKey, fatalInfo] of Object.entries(FATAL_APIS)) {
            if (apiName === fatalKey || apiName.startsWith(`${fatalKey}.`)) {
              const reqPermsForApi = API_REQUIRED_PERMISSIONS[fatalKey] || [];
              const hasRequiredPerm = reqPermsForApi.some(p => requiredPermSet.has(p));

              if (fatalKey === 'chrome.debugger' && auxDebugger) {
                continue;
              }

              if (hasRequiredPerm) {
                if (!blockers.some(b => b.title === fatalInfo.title)) {
                  blockers.push({
                    id: `FATAL_CODE_USAGE_${fatalKey.toUpperCase().replace(/\./g, '_')}`,
                    title: fatalInfo.title,
                    reason: `${fatalInfo.reason} (Detected ${occurrences.length} file(s) referencing this API with active permission).`,
                    recommendation: fatalInfo.recommendation,
                    category: 'code'
                  });
                }
              } else if (!blockers.some(b => b.title === fatalInfo.title) && !warnings.some(w => w.title === fatalInfo.title)) {
                warnings.push({
                  id: `UNPERMITTED_CODE_REF_${fatalKey.toUpperCase().replace(/\./g, '_')}`,
                  title: fatalInfo.title,
                  reason: `Reference to ${fatalKey} found in ${occurrences.length} file(s), but its permission is not declared in manifest.json (likely feature-detected or unused bundle code).`,
                  actionTaken: 'Treated as non-fatal warning because required permission is absent from manifest.',
                  category: 'code'
                });
              }
            }
          }
        }
      }
    }

    // Inspect Service Worker (Chrome MV3 -> Firefox MV3)
    if (mv === 3 && manifest.background && manifest.background.service_worker) {
      fixes.push({
        id: 'CONVERT_SERVICE_WORKER',
        title: 'Service Worker to Background Script Conversion',
        description: `Chrome MV3 background.service_worker ("${manifest.background.service_worker}") converted to Firefox background script with full DOM access and runtime shims.`
      });
    }

    // Inspect Gecko ID
    const hasGeckoId = manifest.browser_specific_settings?.gecko?.id || manifest.applications?.gecko?.id;
    if (!hasGeckoId) {
      fixes.push({
        id: 'INJECT_GECKO_ID',
        title: 'Add-on Gecko Identifier Injection',
        description: 'Firefox strictly requires a Gecko ID in browser_specific_settings. Silverfox generates a deterministic ID for local installation.'
      });
    }

    // Check for native binaries / NaCl
    if (codeScanResults && codeScanResults.__hasNativeBinaries) {
      blockers.push({
        id: 'NATIVE_BINARY_NACL',
        title: 'Native Client / Binary Modules Detected',
        reason: 'This extension includes compiled Native Client (.pexe/.nexe) or platform-specific binaries that cannot execute in Firefox.',
        recommendation: 'Extensions requiring proprietary Chrome native binaries cannot be translated.'
      });
    }

    const isCompatible = blockers.length === 0;
    let score = 100;
    if (!isCompatible) {
      score = Math.max(0, 100 - blockers.length * 35);
    } else if (warnings.length > 0) {
      score = Math.max(70, 100 - warnings.length * 10);
    }

    return {
      compatible: isCompatible,
      score,
      status: isCompatible ? (warnings.length > 0 ? 'warning' : 'compatible') : 'incompatible',
      name,
      version,
      manifestVersion: mv,
      summary: isCompatible
        ? (warnings.length > 0
            ? 'Compatible with minor feature shims applied.'
            : 'Fully compatible standard WebExtension.')
        : 'Incompatible due to proprietary or unsupported Chrome APIs.',
      blockers,
      warnings,
      fixesApplied: fixes,
      scannedApis,
      jsScanCompleted: Boolean(codeScanResults && codeScanResults.__jsScanCompleted),
      chromeExtRefFiles: Array.isArray(codeScanResults && codeScanResults.__chromeExtRefFiles)
        ? codeScanResults.__chromeExtRefFiles
        : null
    };
  }

  /**
   * Scans JavaScript files in a JSZip instance for specific Chrome API calls.
   *
   * @param {Object} zip - Loaded JSZip instance
   * @param {Object} [options] - Scan options ({ skipJsScan?: boolean })
   * @returns {Promise<Object>} Map of API names to list of file occurrences
   */
  async function scanZipForApis(zip, options = {}) {
    const results = {};
    const apiPatterns = Object.keys(FATAL_APIS);

    for (const pattern of apiPatterns) {
      results[pattern] = [];
    }

    const fileKeys = Object.keys(zip.files);
    const jsFiles = [];

    const MAX_SCAN_JS_BYTES = 5 * 1024 * 1024;
    for (const filename of fileKeys) {
      if (NATIVE_BINARY_REGEX.test(filename)) {
        results.__hasNativeBinaries = true;
      }
      const entry = zip.files[filename];
      if (!options.skipJsScan && !entry.dir && (filename.endsWith('.js') || filename.endsWith('.mjs'))) {
        if (entry._data && entry._data.uncompressedSize > MAX_SCAN_JS_BYTES) continue;
        jsFiles.push(filename);
      }
    }

    if (options.skipJsScan || jsFiles.length === 0) {
      results.__jsScanCompleted = !options.skipJsScan;
      results.__chromeExtRefFiles = [];
      return results;
    }

    const chromeExtRefFiles = [];
    // Bounded-concurrency decompression + single-pass compiled regex scan
    const CONCURRENCY = zip.__isFastZip ? 16 : 8;
    for (let i = 0; i < jsFiles.length; i += CONCURRENCY) {
      const batch = jsFiles.slice(i, i + CONCURRENCY);
      await Promise.all(batch.map(async (filename) => {
        try {
          const content = await zip.files[filename].async('text');
          if (content.includes('chrome-extension://')) {
            chromeExtRefFiles.push(filename);
          }
          if (!content.includes('chrome.')) return;

          const counts = new Map();
          for (const match of content.matchAll(FATAL_API_REGEX)) {
            const key = match[1];
            counts.set(key, (counts.get(key) || 0) + 1);
          }
          for (const [pattern, count] of counts.entries()) {
            results[pattern].push({ file: filename, count });
          }
        } catch (_) {
          // Skip unreadable binary/corrupted files gracefully
        }
      }));
    }

    results.__jsScanCompleted = true;
    results.__chromeExtRefFiles = chromeExtRefFiles;
    return results;
  }

  const CompatibilityEngine = {
    FATAL_APIS,
    FATAL_PERMISSIONS,
    AUTO_STRIP_PERMISSIONS,
    isAuxiliaryDebugger,
    hasFatalManifestBlockers,
    evaluateCompatibility,
    scanZipForApis
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = CompatibilityEngine;
  } else {
    global.CompatibilityEngine = CompatibilityEngine;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
