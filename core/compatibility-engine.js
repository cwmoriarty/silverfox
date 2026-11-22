/**
 * Silverfox Compatibility Engine
 * Analyzes Chrome Extension manifests and source code to determine compatibility
 * with Firefox WebExtensions, detecting fatal blockers vs fixable differences.
 */

(function (global) {
  'use strict';

  // Fatal API signatures that have no equivalent in Firefox and cannot be safely polyfilled
  const FATAL_APIS = {
    'chrome.offscreen': {
      title: 'Chrome Offscreen Documents API (chrome.offscreen)',
      reason: 'Chrome MV3 offscreen documents are not implemented in Firefox. Firefox background scripts already have DOM and Audio access, but extensions hardcoded to chrome.offscreen will fail.',
      recommendation: 'The extension must be refactored to use standard background DOM APIs available in Firefox WebExtensions.'
    },
    'chrome.sidePanel': {
      title: 'Chrome Side Panel API (chrome.sidePanel)',
      reason: 'Firefox uses manifest-defined "sidebar_action" and does not support the dynamic chrome.sidePanel runtime API (open, setOptions, etc.).',
      recommendation: 'The extension requires native Firefox sidebar_action adaptation.'
    },
    'chrome.tabGroups': {
      title: 'Chrome Tab Groups API (chrome.tabGroups)',
      reason: 'Firefox WebExtensions do not support the Chrome Tab Groups API.',
      recommendation: 'Tab group management features cannot function on Firefox.'
    },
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
    }
  };

  // Permissions in manifest that are fatal if declared
  const FATAL_PERMISSIONS = {
    'offscreen': FATAL_APIS['chrome.offscreen'],
    'sidePanel': FATAL_APIS['chrome.sidePanel'],
    'tabGroups': FATAL_APIS['chrome.tabGroups'],
    'debugger': FATAL_APIS['chrome.debugger'],
    'fileSystemProvider': FATAL_APIS['chrome.fileSystemProvider'],
    'vpnProvider': FATAL_APIS['chrome.vpnProvider'],
    'documentScan': FATAL_APIS['chrome.documentScan'],
    'enterprise.deviceAttributes': FATAL_APIS['chrome.enterprise'],
    'enterprise.hardwarePlatform': FATAL_APIS['chrome.enterprise'],
    'enterprise.networkingAttributes': FATAL_APIS['chrome.enterprise']
  };

  // Permissions that Firefox rejects during installation, but can be safely removed and polyfilled/shimmed
  const AUTO_STRIP_PERMISSIONS = {
    'declarativeContent': {
      title: 'Declarative Content API',
      reason: 'Firefox does not support rule-based page actions via declarativeContent; Silverfox provides a no-op shim.'
    },
    'fontSettings': {
      title: 'Font Settings API',
      reason: 'Chrome font configuration API not present in Firefox; stripped to prevent installation rejection.'
    },
    'processes': {
      title: 'Chrome Task Manager Processes API',
      reason: 'Browser process manager access is not permitted in Firefox WebExtensions.'
    },
    'system.cpu': {
      title: 'System CPU Info API',
      reason: 'Hardware CPU querying is Chrome-specific; stripped and shimmed with mock values.'
    },
    'system.memory': {
      title: 'System Memory Info API',
      reason: 'Hardware RAM querying is Chrome-specific; stripped and shimmed with mock values.'
    },
    'system.storage': {
      title: 'System Storage Devices API',
      reason: 'Removable storage querying is Chrome-specific; stripped and shimmed.'
    },
    'ttsEngine': {
      title: 'Text-to-Speech Engine Provider',
      reason: 'Firefox supports speech synthesis clients (tts) but not custom tts engine providers.'
    }
  };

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

    // Inspect manifest permissions
    const rawPermissions = [
      ...(Array.isArray(manifest.permissions) ? manifest.permissions : []),
      ...(Array.isArray(manifest.optional_permissions) ? manifest.optional_permissions : [])
    ];

    for (const perm of rawPermissions) {
      if (FATAL_PERMISSIONS[perm]) {
        const info = FATAL_PERMISSIONS[perm];
        blockers.push({
          id: `FATAL_PERMISSION_${perm.toUpperCase().replace(/\./g, '_')}`,
          title: info.title,
          reason: info.reason,
          recommendation: info.recommendation,
          category: 'permission'
        });
      } else if (AUTO_STRIP_PERMISSIONS[perm]) {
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
    if (Array.isArray(manifest.optional_permissions)) {
      const dnrOptional = manifest.optional_permissions.filter(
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

    // Inspect code scan results for hardcoded fatal API usage
    if (codeScanResults && typeof codeScanResults === 'object') {
      for (const [apiName, occurrences] of Object.entries(codeScanResults)) {
        if (occurrences && occurrences.length > 0) {
          scannedApis.push({ api: apiName, count: occurrences.length, locations: occurrences.slice(0, 5) });

          // Match against FATAL_APIS
          for (const [fatalKey, fatalInfo] of Object.entries(FATAL_APIS)) {
            if (apiName === fatalKey || apiName.startsWith(`${fatalKey}.`)) {
              // Check if not already added via permissions
              if (!blockers.some(b => b.title === fatalInfo.title)) {
                blockers.push({
                  id: `FATAL_CODE_USAGE_${fatalKey.toUpperCase().replace(/\./g, '_')}`,
                  title: fatalInfo.title,
                  reason: `${fatalInfo.reason} (Detected ${occurrences.length} call site(s) in extension code).`,
                  recommendation: fatalInfo.recommendation,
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
      scannedApis
    };
  }

  /**
   * Scans JavaScript files in a JSZip instance for specific Chrome API calls.
   *
   * @param {Object} zip - Loaded JSZip instance
   * @returns {Promise<Object>} Map of API names to list of file occurrences
   */
  async function scanZipForApis(zip) {
    const results = {};
    const apiPatterns = Object.keys(FATAL_APIS);

    for (const pattern of apiPatterns) {
      results[pattern] = [];
    }

    // Check for native binary files
    for (const filename of Object.keys(zip.files)) {
      if (filename.endsWith('.pexe') || filename.endsWith('.nexe') || filename.endsWith('.dll') || filename.endsWith('.so')) {
        results.__hasNativeBinaries = true;
      }
    }

    // Scan .js and .mjs files
    const jsFiles = Object.keys(zip.files).filter(f => !zip.files[f].dir && (f.endsWith('.js') || f.endsWith('.mjs')));

    for (const filename of jsFiles) {
      try {
        const content = await zip.files[filename].async('text');
        for (const pattern of apiPatterns) {
          if (content.includes(pattern)) {
            results[pattern].push({
              file: filename,
              count: content.split(pattern).length - 1
            });
          }
        }
      } catch (_) {
        // Skip unreadable binary/corrupted files gracefully
      }
    }

    return results;
  }

  const CompatibilityEngine = {
    FATAL_APIS,
    FATAL_PERMISSIONS,
    AUTO_STRIP_PERMISSIONS,
    evaluateCompatibility,
    scanZipForApis
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = CompatibilityEngine;
  } else {
    global.CompatibilityEngine = CompatibilityEngine;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
