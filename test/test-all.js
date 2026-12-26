/**
 * Silverfox Automated Test Suite
 * Tests CRX extraction, compatibility rules engine, and translation output.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const JSZip = require('../lib/jszip.min.js');
const CrxParser = require('../core/crx-parser.js');
const CompatibilityEngine = require('../core/compatibility-engine.js');
const Translator = require('../core/translator.js');

async function runTests() {
  console.log('[INFO] Starting Silverfox Test Suite...\n');
  let passed = 0;

  // 1. Test CRX Download URL Construction
  console.log('Test 1: CRX Download URL Builder');
  const testId = 'eimadpbcbfnmbkopoojfekhnkhdbieeh';
  const url = CrxParser.buildCrxDownloadUrl(testId);
  assert(url.includes(testId), 'URL should include extension ID');
  assert(url.includes('acceptformat=crx2,crx3,puff'), 'URL should request crx2, crx3, and puff format');
  assert(url.includes('nacl_arch=x86-64'), 'URL should include nacl_arch parameter');
  assert(url.includes('prod=chromecrx'), 'URL should have prod=chromecrx');
  console.log('  [PASS] Download URL correctly formatted');
  passed++;

  // 2. Test Invalid Extension ID handling
  console.log('Test 2: Invalid Extension ID validation');
  assert.throws(() => {
    CrxParser.buildCrxDownloadUrl('short-id');
  }, /Invalid Chrome extension ID/, 'Should reject invalid IDs');
  console.log('  [PASS] Rejected invalid extension ID properly');
  passed++;

  // 3. Test CRX3 Buffer Header Parsing & ZIP Extraction
  console.log('Test 3: CRX3 Header Parsing');
  // Construct a synthetic CRX3 binary buffer
  const sampleZip = new JSZip();
  sampleZip.file('manifest.json', JSON.stringify({
    manifest_version: 3,
    name: 'Sample Dark Reader',
    version: '4.9.0',
    background: { service_worker: 'background.js' },
    permissions: ['storage', 'tabs']
  }));
  const sampleZipBytes = await sampleZip.generateAsync({ type: 'uint8array' });

  // Synthesize CRX3 header: Cr24 (4B) + Version 3 (4B) + Header Length (4B) + Dummy Header + ZipBytes
  const dummyHeaderLen = 64;
  const dummyCrx3 = new Uint8Array(12 + dummyHeaderLen + sampleZipBytes.length);
  // Magic 'Cr24'
  dummyCrx3[0] = 0x43; dummyCrx3[1] = 0x72; dummyCrx3[2] = 0x32; dummyCrx3[3] = 0x34;
  // Version = 3
  new DataView(dummyCrx3.buffer).setUint32(4, 3, true);
  // Header len
  new DataView(dummyCrx3.buffer).setUint32(8, dummyHeaderLen, true);
  // Copy zip bytes starting at 12 + dummyHeaderLen
  dummyCrx3.set(sampleZipBytes, 12 + dummyHeaderLen);

  const extractedZipBytes = CrxParser.extractZipFromCrx(dummyCrx3);
  assert(extractedZipBytes[0] === 0x50 && extractedZipBytes[1] === 0x4B, 'Extracted bytes should start with PK zip header');
  const loadedExtractedZip = await JSZip.loadAsync(extractedZipBytes);
  assert(loadedExtractedZip.file('manifest.json'), 'Extracted archive must contain manifest.json');
  console.log('  [PASS] Extracted valid ZIP payload from simulated CRX3 header');
  passed++;

  // 4. Test Compatibility Engine: Compatible MV3 extension
  console.log('Test 4: Compatibility Engine - Compatible Extension');
  const compatibleManifest = {
    manifest_version: 3,
    name: 'Clean Web Extension',
    version: '1.2.0',
    background: { service_worker: 'sw.js' },
    permissions: ['storage', 'alarms', 'tabs'],
    host_permissions: ['https://*/*']
  };
  const eval1 = CompatibilityEngine.evaluateCompatibility(compatibleManifest);
  assert.strictEqual(eval1.compatible, true, 'Clean extension must be marked compatible');
  assert.strictEqual(eval1.status, 'compatible', 'Status should be compatible');
  assert.strictEqual(eval1.blockers.length, 0, 'Clean extension should have 0 blockers');
  console.log('  [PASS] Clean extension evaluated as compatible');
  passed++;

  // 5. Test Compatibility Engine: Incompatible Extensions (Blockers) & Native tabGroups Support
  console.log('Test 5: Compatibility Engine - Blocked APIs Detection & Native tabGroups');
  const blockerManifest = {
    manifest_version: 3,
    name: 'Blocked Low-Level Ext',
    version: '1.0',
    permissions: ['tabGroups', 'debugger', 'tabCapture']
  };
  const eval2 = CompatibilityEngine.evaluateCompatibility(blockerManifest);
  assert.strictEqual(eval2.compatible, false, 'Must be marked incompatible');
  assert.strictEqual(eval2.status, 'incompatible', 'Status must be incompatible');
  assert(!eval2.blockers.some(b => b.id.includes('TABGROUPS')), 'Firefox 139+ natively supports tabGroups without blocking');
  assert(eval2.blockers.some(b => b.id.includes('DEBUGGER')), 'Must detect debugger blocker on pure non-UI debugger extension');
  assert(eval2.blockers.some(b => b.id.includes('TABCAPTURE')), 'Must detect tabCapture blocker');
  console.log(`  [PASS] Detected ${eval2.blockers.length} fatal blockers and allowed native tabGroups`);
  passed++;

  // 6. Test Compatibility Engine: Auto-stripped non-fatal permissions
  console.log('Test 6: Compatibility Engine - Stripped non-fatal permissions');
  const warnManifest = {
    manifest_version: 3,
    name: 'System Info Reader',
    version: '1.0',
    permissions: ['storage', 'system.cpu', 'system.memory', 'declarativeContent']
  };
  const eval3 = CompatibilityEngine.evaluateCompatibility(warnManifest);
  assert.strictEqual(eval3.compatible, true, 'Non-fatal permissions should still allow compatibility with warnings');
  assert.strictEqual(eval3.status, 'warning', 'Status should be warning');
  assert(eval3.warnings.some(w => w.id.includes('SYSTEM_CPU')), 'Must record stripped CPU warning');
  console.log('  [PASS] Auto-strip permissions handled as warnings properly');
  passed++;

  // 7. Test Translation Engine & Repackaging
  console.log('Test 7: Extension Translation & Manifest Transformation');
  const testZip = new JSZip();
  testZip.file('manifest.json', JSON.stringify(compatibleManifest));
  testZip.file('sw.js', 'console.log("Service worker alive");');

  const translation = await Translator.translateExtension(testZip, testId);
  assert.strictEqual(translation.success, true, 'Translation should succeed');
  assert(translation.filename.endsWith('.xpi'), 'Output filename must end with .xpi');

  // Verify transformed manifest properties
  const tm = translation.translatedManifest;
  assert(tm.browser_specific_settings && tm.browser_specific_settings.gecko && tm.browser_specific_settings.gecko.id, 'Must inject Gecko ID');
  assert.strictEqual(tm.browser_specific_settings.gecko.strict_min_version, '140.0', 'Gecko min version must be set to Firefox 140.0 MV3 baseline');
  assert.deepStrictEqual(tm.browser_specific_settings.gecko.data_collection_permissions, { required: ['none'] }, 'Must set data_collection_permissions');
  assert(tm.background.scripts.includes('silverfox-shim.js'), 'Must prepend silverfox-shim.js to background scripts');
  assert(tm.background.scripts.includes('sw.js'), 'Must preserve converted service worker script');

  // Verify that repackaged ZIP contains silverfox-shim.js
  const reloadedZip = await JSZip.loadAsync(translation.output);
  assert(reloadedZip.file('silverfox-shim.js'), 'Repackaged ZIP must include silverfox-shim.js');
  console.log('  [PASS] Translation produced fully valid Firefox WebExtension with Gecko ID and runtime shims');
  passed++;

  // 8. Test Translation Engine: Incompatible extension rejection
  console.log('Test 8: Incompatible Extension Translation Rejection');
  const badZip = new JSZip();
  badZip.file('manifest.json', JSON.stringify(blockerManifest));
  const badTranslation = await Translator.translateExtension(badZip, testId);
  assert.strictEqual(badTranslation.success, false, 'Translation must fail when incompatible');
  assert.strictEqual(badTranslation.compatible, false, 'Report must be incompatible');
  assert(badTranslation.report.blockers.length > 0, 'Blockers list must be populated');
  console.log('  [PASS] Incompatible translation correctly refused with full diagnostic report');
  passed++;

  // 9. Test i18n __MSG_appName__ Localization Resolution
  console.log('Test 9: WebExtension i18n __MSG_...__ Localization Resolution');
  const i18nZip = new JSZip();
  i18nZip.file('manifest.json', JSON.stringify({
    manifest_version: 3,
    name: '__MSG_appName__',
    version: '3.2',
    default_locale: 'en',
    background: { service_worker: 'sw.js' }
  }));
  i18nZip.file('_locales/en/messages.json', JSON.stringify({
    appName: {
      message: 'Super Ad Blocker',
      description: 'The extension title'
    }
  }));
  i18nZip.file('sw.js', 'console.log("ready");');

  const i18nTranslation = await Translator.translateExtension(i18nZip, testId);
  assert.strictEqual(i18nTranslation.success, true, 'i18n translation should succeed');
  assert.strictEqual(i18nTranslation.name, 'Super Ad Blocker', 'Must resolve __MSG_appName__ to human-readable title');
  assert(i18nTranslation.filename.startsWith('super-ad-blocker-3.2'), `Filename must use resolved name, got: ${i18nTranslation.filename}`);
  assert(!i18nTranslation.filename.includes('__msg_'), 'Filename must not contain raw __msg_ placeholder');
  console.log('  [PASS] Successfully resolved __MSG_appName__ to "Super Ad Blocker" and clean filename');
  passed++;

  // 10. Test WebAssembly CSP Injection
  console.log('Test 10: WebAssembly CSP Injection');
  const wasmZip = new JSZip();
  wasmZip.file('manifest.json', JSON.stringify({
    manifest_version: 3,
    name: 'Unity Game',
    version: '1.0',
    content_security_policy: {
      extension_pages: "script-src 'self'; object-src 'self';"
    },
    sandbox: {
      pages: ['game.html']
    }
  }));
  wasmZip.file('game.wasm', 'wasm-binary-data');
  wasmZip.file('game.html', '<html></html>');

  const wasmTranslation = await Translator.translateExtension(wasmZip, testId);
  assert.strictEqual(wasmTranslation.success, true, 'Wasm translation should succeed');
  const csp = wasmTranslation.translatedManifest.content_security_policy;
  assert(csp.extension_pages.includes("'wasm-unsafe-eval'"), 'extension_pages CSP must contain wasm-unsafe-eval');
  assert.strictEqual(wasmTranslation.translatedManifest.sandbox, undefined, 'sandbox key must be stripped from translated manifest');
  console.log('  [PASS] Injected wasm-unsafe-eval into extension_pages CSP and stripped sandbox key');
  passed++;

  // 11. Test DeclarativeNetRequest Ruleset Sanitization
  console.log('Test 11: DeclarativeNetRequest Ruleset Sanitization');
  const dnrZip = new JSZip();
  dnrZip.file('manifest.json', JSON.stringify({
    manifest_version: 3,
    name: 'DNR Blocker',
    version: '1.0',
    declarative_net_request: {
      rule_resources: [{ id: 'ruleset_1', enabled: true, path: '/rules.json' }]
    }
  }));
  const mockRules = [
    { id: -1, priority: 1, action: { type: 'block' }, condition: { urlFilter: '||tracker.com' } },
    { id: 2, priority: 1, action: { type: 'invalid_action' }, condition: { urlFilter: '||bad.com' } },
    { id: 3, priority: 1, action: { type: 'block' }, condition: { regexFilter: '(?i)^https://ads\\.example\\.com/' } },
    { id: 4, priority: 1, action: { type: 'block' }, condition: { regexFilter: '[invalid-regex(' } }
  ];
  dnrZip.file('rules.json', JSON.stringify(mockRules));

  const dnrTranslation = await Translator.translateExtension(dnrZip, testId);
  assert.strictEqual(dnrTranslation.success, true, 'DNR translation should succeed');
  assert.strictEqual(dnrTranslation.translatedManifest.declarative_net_request.rule_resources[0].path, 'rules.json', 'Leading slash in ruleset path must be normalized');
  const sanitizedRules = JSON.parse(await dnrZip.file('rules.json').async('text'));
  assert.strictEqual(sanitizedRules.length, 2, 'Invalid action and unparseable regex rules must be dropped');
  assert(sanitizedRules[0].id >= 1, 'Negative rule ID must be corrected to positive integer');
  assert.strictEqual(sanitizedRules[1].condition.regexFilter, '^https://ads\\.example\\.com/', 'RE2 (?i) flag must be stripped cleanly');
  assert.strictEqual(sanitizedRules[1].condition.isUrlFilterCaseSensitive, false, 'RE2 (?i) must set isUrlFilterCaseSensitive: false');
  assert(!sanitizedRules.some(r => r.condition && r.condition.urlFilter === '*'), 'Broken regex must never fall back to universal urlFilter "*"');
  console.log('  [PASS] Sanitized DNR rules: normalized path, translated RE2 (?i), dropped broken regex without "*" wildcard');
  passed++;

  // 12. Test Chrome Identity API Shim
  console.log('Test 12: Chrome Identity API Shim Bridge');
  const shimSrc = Translator.SHIM_SOURCE;
  assert(shimSrc.includes('c.identity.getAuthToken'), 'Shim must define chrome.identity.getAuthToken');
  assert(shimSrc.includes('browser.identity.launchWebAuthFlow'), 'Shim must route through browser.identity.launchWebAuthFlow');
  assert(shimSrc.includes('c.identity.removeCachedAuthToken'), 'Shim must define removeCachedAuthToken');
  console.log('  [PASS] chrome.identity shims present and route through launchWebAuthFlow');
  passed++;

  // 13. Test Update Checker Version Comparison
  console.log('Test 13: Background Update Checker Version Logic');
  function isNewerVersion(remote, local) {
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
  assert.strictEqual(isNewerVersion('4.9.135', '4.9.134'), true, '4.9.135 > 4.9.134');
  assert.strictEqual(isNewerVersion('5.0.0', '4.9.135'), true, '5.0.0 > 4.9.135');
  assert.strictEqual(isNewerVersion('4.9.135', '4.9.135'), false, 'Same version is not newer');
  assert.strictEqual(isNewerVersion('4.8.0', '4.9.0'), false, 'Older version is not newer');
  console.log('  [PASS] Correctly evaluated version precedence across major, minor, and patch revisions');
  passed++;

  // 14. Test Chrome Sandbox Property Stripping (Prevents Firefox Schema Warnings)
  console.log('Test 14: Chrome Sandbox Property Stripping');
  const sandboxZip = new JSZip();
  sandboxZip.file('manifest.json', JSON.stringify({
    manifest_version: 3,
    name: 'Sandbox Game',
    version: '1.0',
    sandbox: {
      pages: ['game.html']
    }
  }));
  const sandboxTranslation = await Translator.translateExtension(sandboxZip, testId);
  assert.strictEqual(sandboxTranslation.success, true, 'Translation should succeed');
  assert.strictEqual(sandboxTranslation.translatedManifest.sandbox, undefined, 'sandbox key must be stripped from translated manifest');
  console.log('  [PASS] Successfully stripped sandbox manifest property to eliminate Firefox schema warning');
  passed++;

  console.log('Test 15: Optional Permissions Sanitization & DNR Promotion');
  const dnrOptZip = new JSZip();
  dnrOptZip.file('manifest.json', JSON.stringify({
    manifest_version: 3,
    name: 'DNR Optional Extension',
    version: '1.0',
    optional_permissions: [
      'tabs',
      'declarativeNetRequestWithHostAccess'
    ]
  }));
  const dnrOptTranslation = await Translator.translateExtension(dnrOptZip, testId);
  assert.strictEqual(dnrOptTranslation.success, true, 'Translation should succeed');
  assert.ok(Array.isArray(dnrOptTranslation.translatedManifest.optional_permissions), 'optional_permissions should remain array');
  assert.strictEqual(
    dnrOptTranslation.translatedManifest.optional_permissions.includes('declarativeNetRequestWithHostAccess'),
    false,
    'declarativeNetRequestWithHostAccess must be stripped from optional_permissions'
  );
  assert.ok(
    dnrOptTranslation.translatedManifest.optional_permissions.includes('tabs'),
    'Valid optional permission "tabs" must be preserved'
  );
  assert.ok(
    Array.isArray(dnrOptTranslation.translatedManifest.permissions) &&
    dnrOptTranslation.translatedManifest.permissions.includes('declarativeNetRequest'),
    'declarativeNetRequest must be promoted into required permissions'
  );

  // Test single DNR optional permission cleanup
  const dnrOnlyZip = new JSZip();
  dnrOnlyZip.file('manifest.json', JSON.stringify({
    manifest_version: 3,
    name: 'DNR Only Extension',
    version: '1.0',
    optional_permissions: ['declarativeNetRequestWithHostAccess']
  }));
  const dnrOnlyTranslation = await Translator.translateExtension(dnrOnlyZip, testId);
  assert.strictEqual(dnrOnlyTranslation.success, true, 'Translation should succeed');
  assert.strictEqual(dnrOnlyTranslation.translatedManifest.optional_permissions, undefined, 'Empty optional_permissions should be removed');
  assert.ok(
    dnrOnlyTranslation.translatedManifest.permissions.includes('declarativeNetRequest'),
    'declarativeNetRequest should be present in permissions'
  );
  console.log('  [PASS] Successfully sanitized optional_permissions and promoted declarativeNetRequest to required permissions');
  passed++;

  console.log('Test 16: Add-on Loader Files Integrity');
  const fs = require('fs');
  const loaderHtmlPath = path.join(__dirname, '..', 'loader', 'loader.html');
  const loaderCssPath = path.join(__dirname, '..', 'loader', 'loader.css');
  const loaderJsPath = path.join(__dirname, '..', 'loader', 'loader.js');

  assert.ok(fs.existsSync(loaderHtmlPath), 'loader.html must exist');
  assert.ok(fs.existsSync(loaderCssPath), 'loader.css must exist');
  assert.ok(fs.existsSync(loaderJsPath), 'loader.js must exist');

  const htmlContent = fs.readFileSync(loaderHtmlPath, 'utf8');
  assert.ok(htmlContent.includes('id="btn-copy-debugger-url"'), 'loader.html must include copy debugger url button');
  assert.ok(htmlContent.includes('id="package-card"'), 'loader.html must include package card');
  assert.ok(htmlContent.includes('about:debugging#/runtime/this-firefox'), 'loader.html must reference debugger URL');

  console.log('  [PASS] Add-on loader interface files verified with required elements');
  passed++;

  console.log('Test 17: Context Menu Extension ID Extraction & Manifest Permissions');
  const manifestRaw = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'manifest.json'), 'utf8'));
  assert.ok(manifestRaw.permissions.includes('menus'), 'Manifest permissions must include "menus"');

  const extractId = (url) => {
    const match = url.match(/(?:detail\/)(?:[^\/\?\#]+\/)?([a-p]{32})/i);
    return match ? match[1].toLowerCase() : null;
  };

  assert.strictEqual(
    extractId('https://chromewebstore.google.com/detail/dark-reader/eimadpbcbfnmbkopoojfekhnkhdbieeh'),
    'eimadpbcbfnmbkopoojfekhnkhdbieeh',
    'Extracts ID from new Chrome Web Store URL format'
  );
  assert.strictEqual(
    extractId('https://chrome.google.com/webstore/detail/adblocker/aomkpefnllinimbhddlfhelelngakbbn?hl=en'),
    'aomkpefnllinimbhddlfhelelngakbbn',
    'Extracts ID from legacy Chrome Web Store URL format'
  );
  assert.strictEqual(
    extractId('https://chromewebstore.google.com/category/extensions'),
    null,
    'Non-item link returns null'
  );
  console.log('  [PASS] Context menu link matcher accurately parses 32-character extension IDs');
  passed++;

  console.log('Test 18: Local Package Converter Drop Zone Integrity');
  assert.ok(htmlContent.includes('id="drop-zone"'), 'loader.html must include drop-zone');
  assert.ok(htmlContent.includes('id="local-file-input"'), 'loader.html must include file input');
  assert.ok(htmlContent.includes('id="local-convert-status"'), 'loader.html must include conversion status');
  assert.ok(htmlContent.includes('core/translator.js'), 'loader.html must import core translator');
  assert.ok(htmlContent.includes('core/crx-parser.js'), 'loader.html must import CRX parser');

  const cssContent = fs.readFileSync(loaderCssPath, 'utf8');
  assert.ok(cssContent.includes('.drop-zone'), 'loader.css must contain drop-zone rules');
  assert.ok(cssContent.includes('.drop-zone.dragover'), 'loader.css must contain dragover styles');

  const jsContent = fs.readFileSync(loaderJsPath, 'utf8');
  assert.ok(jsContent.includes('handleLocalFile'), 'loader.js must define handleLocalFile');
  console.log('  [PASS] Local package converter drop zone and scripts verified');
  passed++;

  console.log('Test 19: Mozilla AMO Signing Helper Configuration');
  const signScriptPath = path.join(__dirname, '..', 'scripts', 'sign-addon.js');
  assert.ok(fs.existsSync(signScriptPath), 'scripts/sign-addon.js must exist');

  const pkgJson = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  assert.ok(pkgJson.scripts && pkgJson.scripts.sign, 'package.json must contain sign script');

  // Verify signing script exits with code 1 and outputs guidance when credentials are unset
  const { spawnSync } = require('child_process');
  const signProc = spawnSync('node', [signScriptPath], {
    env: { ...process.env, AMO_JWT_ISSUER: '', AMO_JWT_SECRET: '', WEB_EXT_API_KEY: '', WEB_EXT_API_SECRET: '' },
    encoding: 'utf8'
  });
  assert.strictEqual(signProc.status, 1, 'Script must exit with code 1 when credentials missing');
  assert.ok(signProc.stdout.includes('https://addons.mozilla.org/developers/addon/api/key/'), 'Script must print credential instructions');
  console.log('  [PASS] Mozilla AMO signing script verified with credential guards');
  passed++;

  console.log('Test 20: Manifest V2 String CSP & MV3 Sandbox CSP Directive Stripping');
  const mv2WasmZip = new JSZip();
  mv2WasmZip.file('manifest.json', JSON.stringify({
    manifest_version: 2,
    name: '__MSG_appName__ Pro',
    default_locale: 'en',
    version: '2.1',
    content_security_policy: "script-src 'self'; object-src 'self'"
  }));
  mv2WasmZip.file('_locales/en/messages.json', JSON.stringify({
    appName: { message: 'Retro Emulator' }
  }));
  mv2WasmZip.file('core.wasm', 'wasm-bytes');
  const mv2Result = await Translator.translateExtension(mv2WasmZip, testId);
  assert.strictEqual(mv2Result.success, true, 'MV2 Wasm translation must succeed without string property TypeError');
  assert.strictEqual(typeof mv2Result.translatedManifest.content_security_policy, 'string', 'MV2 CSP must remain a string');
  assert.ok(mv2Result.translatedManifest.content_security_policy.includes("'wasm-unsafe-eval'"), 'MV2 CSP must include wasm-unsafe-eval');
  assert.strictEqual(mv2Result.name, 'Retro Emulator Pro', 'Must resolve embedded __MSG_appName__ placeholder');
  assert.strictEqual(mv2Result.geckoId, mv2Result.id, 'Must expose both id and geckoId properties');

  const mv3SandboxCspZip = new JSZip();
  mv3SandboxCspZip.file('manifest.json', JSON.stringify({
    manifest_version: 3,
    name: 'MV3 Sandbox CSP Test',
    version: '1.0',
    content_security_policy: {
      extension_pages: "object-src 'self'",
      sandbox: "sandbox allow-scripts"
    }
  }));
  mv3SandboxCspZip.file('engine.wasm', 'wasm-bytes');
  const mv3SandboxCspRes = await Translator.translateExtension(mv3SandboxCspZip, testId);
  assert.strictEqual(mv3SandboxCspRes.success, true, 'MV3 Sandbox CSP translation should succeed');
  assert.strictEqual(mv3SandboxCspRes.translatedManifest.content_security_policy.sandbox, undefined, 'content_security_policy.sandbox must be stripped');
  assert.ok(
    mv3SandboxCspRes.translatedManifest.content_security_policy.extension_pages.includes("object-src 'self'; script-src 'self' 'wasm-unsafe-eval';"),
    'Must append semicolon before injecting script-src when missing'
  );

  // Verify script-src-elem does not prevent script-src 'wasm-unsafe-eval' injection
  const elemCspZip = new JSZip();
  elemCspZip.file('manifest.json', JSON.stringify({
    manifest_version: 3,
    name: 'ScriptSrcElem Wasm',
    version: '1.0',
    content_security_policy: {
      extension_pages: "script-src-elem 'self'; object-src 'self';"
    }
  }));
  elemCspZip.file('mod.wasm', 'wasm');
  const elemCspRes = await Translator.translateExtension(elemCspZip, testId);
  assert.ok(
    elemCspRes.translatedManifest.content_security_policy.extension_pages.includes("'wasm-unsafe-eval'"),
    'script-src-elem must not block wasm-unsafe-eval injection'
  );

  // Verify non-WASM extension strips sandbox CSP without injecting unnecessary wasm-unsafe-eval
  const noWasmCspZip = new JSZip();
  noWasmCspZip.file('manifest.json', JSON.stringify({
    manifest_version: 3,
    name: 'Pure JS CSP',
    version: '1.0',
    content_security_policy: {
      extension_pages: "script-src 'self';",
      sandbox: "sandbox allow-scripts"
    }
  }));
  const noWasmCspRes = await Translator.translateExtension(noWasmCspZip, testId);
  assert.strictEqual(noWasmCspRes.translatedManifest.content_security_policy.sandbox, undefined, 'sandbox directive stripped');
  assert.ok(
    !noWasmCspRes.translatedManifest.content_security_policy.extension_pages.includes("'wasm-unsafe-eval'"),
    'Non-WASM extension should not receive wasm-unsafe-eval'
  );
  console.log('  [PASS] Manifest V2 string CSP, script-src-elem, and MV3 sandbox CSP directives handled cleanly');
  passed++;

  console.log('Test 21: DeclarativeNetRequest Rule ID Collision Prevention');
  const collisionZip = new JSZip();
  collisionZip.file('manifest.json', JSON.stringify({
    manifest_version: 3,
    name: 'DNR Collision Test',
    version: '1.0',
    declarative_net_request: {
      rule_resources: [{ id: 'ruleset_1', enabled: true, path: 'rules.json' }]
    }
  }));
  collisionZip.file('rules.json', JSON.stringify([
    { id: -1, priority: 1, action: { type: 'block' }, condition: { urlFilter: '||a.com' } },
    { id: 1, priority: 1, action: { type: 'block' }, condition: { urlFilter: '||b.com' } },
    { id: 1, priority: 1, action: { type: 'block' }, condition: { urlFilter: '||c.com' } }
  ]));
  await Translator.translateExtension(collisionZip, testId);
  const dedupedRules = JSON.parse(await collisionZip.file('rules.json').async('text'));
  const ruleIds = dedupedRules.map(r => r.id);
  const uniqueRuleIds = new Set(ruleIds);
  assert.strictEqual(dedupedRules.length, 3, 'All 3 valid-action rules should be retained');
  assert.strictEqual(uniqueRuleIds.size, 3, `All rule IDs must be unique positive integers, got: ${JSON.stringify(ruleIds)}`);
  console.log('  [PASS] Prevented duplicate DNR rule IDs when reassigning invalid or colliding IDs');
  passed++;

  console.log('Test 22: Content Script & Loader Regression Verification');
  const contentJsPath = path.join(__dirname, '..', 'content.js');
  const contentJsText = fs.readFileSync(contentJsPath, 'utf8');
  assert.ok(!contentJsText.includes('id: extId'), 'content.js must not reference undeclared extId in handleInstallClick');
  assert.ok(contentJsText.includes("dataset.silverfoxState === 'converted'"), 'content.js must dispatch converted state inside capture listener');
  assert.ok(!contentJsText.includes('div[jscontroller], div[jsaction]'), 'suppressSwitchToChromeBanners must not target root jscontroller wrapper divs');
  assert.ok(!jsContent.includes('translation.zip.generateAsync'), 'loader.js must use translation.output rather than undefined translation.zip');
  console.log('  [PASS] Verified content.js and loader.js runtime regression guards');
  passed++;

  console.log('Test 23: Classic vs Module MV3 Service Worker & Static importScripts Lifting');
  const classicSwZip = new JSZip();
  classicSwZip.file('manifest.json', JSON.stringify({
    manifest_version: 3,
    name: 'Classic Worker Ext',
    version: '1.0',
    background: { service_worker: 'bg/sw.js' }
  }));
  classicSwZip.file('bg/sw.js', '// header\nimportScripts("./vendor.js", "/shared/util.js");\nconsole.log("boot");');
  classicSwZip.file('bg/vendor.js', 'self.VENDOR = 1;');
  classicSwZip.file('shared/util.js', 'self.UTIL = 1;');

  const classicSwRes = await Translator.translateExtension(classicSwZip, testId);
  assert.strictEqual(classicSwRes.success, true, 'Classic SW translation must succeed');
  assert.strictEqual(classicSwRes.translatedManifest.background.type, undefined, 'Classic SW must not force ES module mode');
  assert.deepStrictEqual(
    classicSwRes.translatedManifest.background.scripts,
    ['silverfox-shim.js', 'bg/vendor.js', 'shared/util.js', 'bg/sw.js'],
    'Must lift leading importScripts into background.scripts in order'
  );

  const moduleSwZip = new JSZip();
  moduleSwZip.file('manifest.json', JSON.stringify({
    manifest_version: 3,
    name: 'Module Worker Ext',
    version: '1.0',
    background: { service_worker: 'sw.mjs', type: 'module' }
  }));
  moduleSwZip.file('sw.mjs', 'export const ok = true;');
  const moduleSwRes = await Translator.translateExtension(moduleSwZip, testId);
  assert.strictEqual(moduleSwRes.translatedManifest.background.type, 'module', 'Explicit module SW must retain type: module');
  console.log('  [PASS] Classic vs module MV3 service worker semantics and importScripts lifting verified');
  passed++;

  console.log('Test 24: Incognito Split, MV3 Host Permissions, Stripped Permissions, & MAIN World Scripts');
  const edgeManifestZip = new JSZip();
  edgeManifestZip.file('manifest.json', JSON.stringify({
    manifest_version: 3,
    name: 'Edge Manifest Ext',
    version: '1.0',
    incognito: 'split',
    permissions: ['storage', 'gcm', 'background', 'favicon', 'power', 'system.display', 'windows', 'runtime', 'https://api.example.com/*'],
    optional_permissions: ['alarms', 'identity', 'bookmarks', 'cookies', 'https://*.example.org/*'],
    content_scripts: [
      { matches: ['https://*/*'], world: 'MAIN', js: ['page-hook.js'] },
      { matches: ['https://*/*'], js: ['isolated.js'] }
    ]
  }));
  edgeManifestZip.file('page-hook.js', 'window.__hook = true;');
  edgeManifestZip.file('isolated.js', 'console.log("isolated");');
  const edgeRes = await Translator.translateExtension(edgeManifestZip, testId);
  const em = edgeRes.translatedManifest;
  assert.strictEqual(em.incognito, 'spanning', 'incognito "split" must convert to "spanning"');
  assert.ok(!em.permissions.includes('gcm') && !em.permissions.includes('favicon') && !em.permissions.includes('windows') && !em.permissions.includes('runtime'), 'Chrome-only and redundant permissions must be stripped');
  assert.ok(em.permissions.includes('alarms') && em.permissions.includes('identity'), 'Firefox PermissionNoPrompt keys in optional_permissions must promote to required permissions');
  assert.ok(em.host_permissions.includes('https://api.example.com/*'), 'Host pattern in MV3 permissions must move to host_permissions');
  assert.ok(em.optional_host_permissions.includes('https://*.example.org/*'), 'Host pattern in MV3 optional_permissions must move to optional_host_permissions');
  assert.deepStrictEqual(em.optional_permissions, ['bookmarks', 'cookies'], 'Valid Firefox OptionalPermission keys must be preserved in optional_permissions');
  assert.deepStrictEqual(em.content_scripts[0].js, ['page-hook.js'], 'MAIN world content script must not receive silverfox-shim.js');
  assert.deepStrictEqual(em.content_scripts[1].js, ['silverfox-shim.js', 'isolated.js'], 'Isolated content script must receive silverfox-shim.js');
  console.log('  [PASS] Incognito split, MV3 host permissions, optional-permission promotion, and MAIN world isolation verified');
  passed++;

  console.log('Test 25: Code-Scanner Permission-Aware Severity & Expanded Blockers');
  const featureDetectZip = new JSZip();
  featureDetectZip.file('manifest.json', JSON.stringify({
    manifest_version: 3,
    name: 'Cross Browser Ext',
    version: '1.0',
    permissions: ['storage']
  }));
  featureDetectZip.file('bg.js', 'if (chrome.tabCapture) { chrome.tabCapture.getCapturedTabs(() => {}); }');
  const fdScan = await CompatibilityEngine.scanZipForApis(featureDetectZip);
  const fdReport = CompatibilityEngine.evaluateCompatibility({ manifest_version: 3, name: 'Cross Browser Ext', permissions: ['storage'] }, fdScan);
  assert.strictEqual(fdReport.compatible, true, 'Unpermitted chrome.tabCapture feature check must not block conversion');
  assert.strictEqual(fdReport.status, 'warning', 'Unpermitted fatal API mention must surface as warning');

  const appReport = CompatibilityEngine.evaluateCompatibility({ manifest_version: 2, name: 'ChromeOS App', app: { background: { scripts: ['main.js'] } } });
  assert.strictEqual(appReport.compatible, false, 'Legacy Chrome Packaged App must be blocked');

  const capReport = CompatibilityEngine.evaluateCompatibility({ manifest_version: 3, name: 'Tab Recorder', permissions: ['tabCapture', 'desktopCapture'] });
  assert.strictEqual(capReport.compatible, false, 'tabCapture and desktopCapture must be flagged as fatal blockers');
  assert.strictEqual(CompatibilityEngine.hasFatalManifestBlockers({ manifest_version: 3, permissions: ['debugger'] }), true, 'Fast precheck must detect fatal manifest');
  console.log('  [PASS] Permission-aware code-scan warnings and expanded fatal checks verified');
  passed++;

  console.log('Test 26: Chrome Identity Shim Overloads, Embedded OAuth2, & Zero Unhandled Rejections');
  const vm = require('vm');
  const oauthShim = Translator.buildShimSource({
    oauth2: { client_id: 'test-client.apps.googleusercontent.com', scopes: ['email', 'profile'] }
  });

  let launchedUrl = null;
  const mockSandbox = {
    URL,
    URLSearchParams,
    setTimeout,
    browser: {
      runtime: {
        // Simulate Firefox stripping oauth2 from manifest
        getManifest: () => ({ manifest_version: 3, name: 'Auth Ext' })
      },
      identity: {
        getRedirectURL: () => 'https://example.extensions.allizom.org/',
        launchWebAuthFlow: async ({ url }) => {
          launchedUrl = url;
          return 'https://example.extensions.allizom.org/#access_token=mock_tok_123&token_type=Bearer';
        }
      }
    }
  };
  mockSandbox.globalThis = mockSandbox;
  vm.runInNewContext(oauthShim, mockSandbox);

  // 1-arg callback overload
  const oneArgToken = await new Promise(resolve => mockSandbox.chrome.identity.getAuthToken(resolve));
  assert.strictEqual(oneArgToken, 'mock_tok_123', '1-arg getAuthToken(cb) must invoke callback with token');
  assert.ok(launchedUrl.includes('test-client.apps.googleusercontent.com'), 'Must read embedded __SILVERFOX_OAUTH2__');

  // Promise MV3 return shape ({ token })
  const promiseAuth = await mockSandbox.chrome.identity.getAuthToken({ interactive: true });
  assert.strictEqual(promiseAuth && promiseAuth.token, 'mock_tok_123', 'Promise getAuthToken must resolve { token }');

  // 2-arg getProfileUserInfo(details, cb)
  const userInfo = await new Promise(resolve => mockSandbox.chrome.identity.getProfileUserInfo({ accountStatus: 'ANY' }, resolve));
  assert.strictEqual(userInfo && userInfo.email, '', '2-arg getProfileUserInfo(details, cb) must invoke callback with email');
  assert.strictEqual(userInfo && userInfo.id, '', '2-arg getProfileUserInfo(details, cb) must invoke callback with id');

  // Error callback path must NOT emit unhandledRejection
  mockSandbox.browser.identity.launchWebAuthFlow = async () => { throw new Error('User cancelled'); };
  let unhandled = false;
  const onUnhandled = () => { unhandled = true; };
  process.once('unhandledRejection', onUnhandled);
  const failedCbVal = await new Promise(resolve => {
    const ret = mockSandbox.chrome.identity.getAuthToken({ interactive: false }, resolve);
    assert.strictEqual(ret, undefined, 'Callback invocation should return undefined');
  });
  await new Promise(r => setTimeout(r, 20));
  process.removeListener('unhandledRejection', onUnhandled);
  assert.strictEqual(failedCbVal, undefined, 'Error callback must receive undefined');
  assert.strictEqual(unhandled, false, 'Failed callback auth must not trigger unhandledRejection');
  console.log('  [PASS] chrome.identity overloads, embedded OAuth2, and rejection handling verified');
  passed++;

  console.log('Test 27: i18n Dollar-Sign Replacement Integrity & Placeholders');
  const dollarZip = new JSZip();
  dollarZip.file('manifest.json', JSON.stringify({
    manifest_version: 3,
    name: '__MSG_brand__',
    default_locale: 'en',
    version: '1.0'
  }));
  dollarZip.file('_locales/en/messages.json', JSON.stringify({
    brand: {
      message: '$DEAL$ $$ Saver $& Pro',
      placeholders: {
        deal: { content: '$50' }
      }
    }
  }));
  const resolvedDollar = await Translator.resolveManifestString('__MSG_brand__', dollarZip, { default_locale: 'en' });
  assert.strictEqual(resolvedDollar, '$50 $ Saver $& Pro', 'Must resolve placeholders and preserve literal $& / $ tokens');
  console.log('  [PASS] i18n placeholder substitution and literal dollar replacement verified');
  passed++;

  console.log('Test 28: Native ZIP Entry Compression Preservation (STOREd Media)');
  const mediaSrcZip = new JSZip();
  mediaSrcZip.file('manifest.json', JSON.stringify({ manifest_version: 3, name: 'Media Ext', version: '1.0' }), { compression: 'DEFLATE' });
  mediaSrcZip.file('icons/banner.png', Buffer.alloc(4096, 0xAB), { compression: 'STORE' });
  const rawMediaZipBytes = await mediaSrcZip.generateAsync({ type: 'uint8array' });

  const loadedMediaZip = await JSZip.loadAsync(rawMediaZipBytes);
  const mediaTrans = await Translator.translateExtension(loadedMediaZip, testId);
  assert.strictEqual(mediaTrans.success, true, 'Media extension translation must succeed');
  const reparsedMediaZip = await JSZip.loadAsync(mediaTrans.output);
  assert.strictEqual(
    reparsedMediaZip.files['icons/banner.png']._data.compression.magic,
    '\x00\x00',
    'Untouched STOREd PNG asset must remain STORE without re-deflation'
  );
  assert.strictEqual(
    reparsedMediaZip.files['manifest.json']._data.compression.magic,
    '\x08\x00',
    'Modified manifest.json must be compressed with DEFLATE'
  );
  console.log('  [PASS] Preserved native STORE compression on untouched binary assets');
  passed++;

  console.log('Test 29: Port Lifecycle, DOM Selector Performance, & Process Signing Guards');
  const bgJsText = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');
  const popupJsText = fs.readFileSync(path.join(__dirname, '..', 'popup', 'popup.js'), 'utf8');
  const signJsText = fs.readFileSync(signScriptPath, 'utf8');

  assert.ok(bgJsText.includes('port.disconnect()'), 'background.js must disconnect conversion port on completion');
  assert.ok(contentJsText.includes('port.disconnect()'), 'content.js must disconnect conversion port on result');
  assert.ok(popupJsText.includes('port.disconnect()'), 'popup.js must disconnect conversion port on result');
  assert.ok(!contentJsText.includes('c-wiz div'), 'content.js must not query full-DOM c-wiz div');
  assert.ok(signJsText.includes('execFileSync'), 'sign-addon.js must use execFileSync without shell interpolation');
  assert.ok(!signJsText.includes('--api-secret'), 'sign-addon.js must pass API secret via env rather than CLI args');
  console.log('  [PASS] Port disconnects, selector bounds, and signing script security verified');
  passed++;

  console.log('Test 30: Firefox profiles.ini Active Profile Resolution');
  const os = require('os');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-prof-test-'));
  try {
    const stubDir = path.join(tmpRoot, 'Profiles', '0000aaaa.default');
    const activeDir = path.join(tmpRoot, 'Profiles', '9999zzzz.default-release');
    fs.mkdirSync(stubDir, { recursive: true });
    fs.mkdirSync(activeDir, { recursive: true });
    fs.writeFileSync(
      path.join(tmpRoot, 'profiles.ini'),
      [
        '[Install4F96D1932A9F858E]',
        'Default=Profiles/9999zzzz.default-release',
        'Locked=1',
        '',
        '[Profile0]',
        'Name=default',
        'IsRelative=1',
        'Path=Profiles/0000aaaa.default',
        'Default=1',
        '',
        '[Profile1]',
        'Name=default-release',
        'IsRelative=1',
        'Path=Profiles/9999zzzz.default-release'
      ].join('\n')
    );

    const pyCheck = spawnSync('python3', [
      '-B',
      '-c',
      `import sys; sys.path.insert(0, ${JSON.stringify(path.join(__dirname, '..', 'scripts'))}); import importlib.util; spec = importlib.util.spec_from_file_location("inst", ${JSON.stringify(path.join(__dirname, '..', 'scripts', 'install-to-profile.py'))}); mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod); print(mod.resolve_profile_from_ini(${JSON.stringify(tmpRoot)}))`
    ], { encoding: 'utf8' });
    assert.strictEqual(pyCheck.status, 0, 'Python profile resolver should exit 0');
    assert.strictEqual(pyCheck.stdout.trim(), path.normalize(activeDir), 'Must prefer [Install*] Default profile over legacy stub');
    console.log('  [PASS] profiles.ini [Install*] active profile resolution verified');
    passed++;
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  console.log('Test 31: Top-50 Corpus Mitigations (Offscreen, SidePanel, Author Object, Gecko ID Clamp, userScripts, WAR)');
  const corpusZip = new JSZip();
  const veryLongTitle = 'Grammarly: AI Writing Assistant and Grammar Checker Super Extension With Extra Characters';
  corpusZip.file('manifest.json', JSON.stringify({
    manifest_version: 3,
    name: veryLongTitle,
    version: '14.0.0',
    author: { email: 'owners@example.com' },
    options_page: '/options/index.html',
    side_panel: { default_path: './panel/sidebar.html' },
    version_name: '14.0.0-beta',
    externally_connectable: { matches: ['https://*.example.com/*'] },
    permissions: ['storage', 'offscreen', 'sidePanel', 'tts', 'userScripts', 'contentSettings', 'pageCapture', 'identity.email', 'chrome://favicon/'],
    content_scripts: [
      { matches: ['https://*/*'], js: ['/js/content.js'], css: ['./css/style.css'] }
    ],
    web_accessible_resources: [
      {
        resources: ['/assets/font.woff2'],
        matches: ['chrome-extension://ocpdpnakdghopjcifldjidbdmfobmmoi/*'],
        extension_ids: ['eimadpbcbfnmbkopoojfekhnkhdbieeh'],
        use_dynamic_url: true
      }
    ]
  }));
  corpusZip.file('js/content.js', 'console.log("ok");');
  corpusZip.file('css/style.css', 'body {}');
  corpusZip.file('panel/sidebar.html', '<html></html>');
  corpusZip.file('options/index.html', '<html></html>');

  const corpusRes = await Translator.translateExtension(corpusZip, testId);
  assert.strictEqual(corpusRes.success, true, 'Extension using offscreen + sidePanel must translate cleanly');
  const cm = corpusRes.translatedManifest;
  assert.ok(cm.browser_specific_settings.gecko.id.length <= 80, 'Gecko ID must never exceed 80 chars');
  assert.ok(cm.name.length <= 45, 'Clamped manifest name must not exceed 45 chars');
  assert.strictEqual(cm.author, 'owners@example.com', 'Object author must be coerced to email string');
  assert.strictEqual(cm.side_panel, undefined, 'Chrome side_panel key must be removed');
  assert.strictEqual(cm.sidebar_action.default_panel, 'panel/sidebar.html', 'side_panel must map to sidebar_action.default_panel');
  assert.strictEqual(cm.options_page, undefined, 'Legacy options_page must be removed');
  assert.strictEqual(cm.options_ui.page, 'options/index.html', 'options_page must map to normalized options_ui.page');
  assert.ok(!cm.permissions.includes('offscreen') && !cm.permissions.includes('sidePanel') && !cm.permissions.includes('userScripts'), 'offscreen, sidePanel, and userScripts must be stripped from required permissions');
  assert.ok(cm.optional_permissions.includes('userScripts'), 'userScripts must be demoted to optional_permissions for Firefox MV3');
  assert.deepStrictEqual(cm.content_scripts[0].js, ['silverfox-shim.js', 'js/content.js'], 'Leading slash in content_scripts.js must be normalized');
  assert.deepStrictEqual(cm.content_scripts[0].css, ['css/style.css'], 'Leading ./ in content_scripts.css must be normalized');
  assert.strictEqual(cm.web_accessible_resources[0].use_dynamic_url, undefined, 'use_dynamic_url must be stripped');
  assert.strictEqual(cm.web_accessible_resources[0].extension_ids, undefined, '32-char Chrome extension_ids must be stripped');
  assert.deepStrictEqual(cm.web_accessible_resources[0].matches, ['<all_urls>'], 'chrome-extension:// WAR match must normalize to <all_urls>');

  // Verify offscreen, sidePanel, tts, and runtime.getContexts exist in runtime shim
  assert.ok(Translator.SHIM_SOURCE.includes("def('offscreen'"), 'Shim must define chrome.offscreen');
  assert.ok(Translator.SHIM_SOURCE.includes("def('sidePanel'"), 'Shim must define chrome.sidePanel');
  assert.ok(Translator.SHIM_SOURCE.includes("def('tts'"), 'Shim must define chrome.tts');
  assert.ok(Translator.SHIM_SOURCE.includes('c.runtime.getContexts'), 'Shim must define chrome.runtime.getContexts');
  assert.ok(cm.permissions.includes('clipboardWrite'), 'offscreen translation must auto-grant clipboardWrite');
  console.log('  [PASS] All Top-50 corpus mitigations and shims verified');
  passed++;

  console.log('Test 32: Cohort A & B Sanitizers (Version Leading Zeros, Duplicate Locale Keys, Remote CSP, Min Version, Search Favicon, Junk Files)');
  assert.strictEqual(Translator.sanitizeFirefoxVersion('1.07'), '1.7', 'Leading zero in minor version must simplify');
  assert.strictEqual(Translator.sanitizeFirefoxVersion('6.00'), '6.0', 'Double zero segment must simplify to 0');
  assert.strictEqual(Translator.sanitizeFirefoxVersion('01.02.03-beta.4.5'), '1.2.3.4', 'Prerelease suffix and >4 segments must normalize');
  assert.strictEqual(Translator.sanitizeFirefoxVersion('0.0.0'), '0.0.1', 'All-zero version must become non-zero');

  const cohortSanitizeZip = new JSZip();
  cohortSanitizeZip.file('manifest.json', JSON.stringify({
    manifest_version: 3,
    name: 'Cohort Sanitizer Test',
    version: '1.07',
    default_locale: 'en',
    applications: { gecko: { id: 'legacy@example.org', strict_min_version: '91.0' } },
    browser_specific_settings: { gecko: { strict_min_version: '109.0' } },
    icons: { '32': '/img/icon32.png' },
    chrome_settings_overrides: {
      startup_pages: ['https://example.com/start'],
      search_provider: {
        name: 'Duck',
        search_url: 'https://example.com/?q={searchTerms}',
        favicon_url: 'https://example.com/favicon.ico'
      }
    },
    content_security_policy: {
      extension_pages: "default-src 'self' https://api.example.com; script-src 'self' https://cdn.example.com 'unsafe-eval';"
    },
    permissions: ['storage', 'fileSystem', 'fileSystem.write', 'metricsPrivate', 'customInternalPrivate']
  }));
  cohortSanitizeZip.file('img/icon32.png', 'png');
  cohortSanitizeZip.file('.DS_Store', 'junk');
  cohortSanitizeZip.file('__MACOSX/._manifest.json', 'junk');
  cohortSanitizeZip.file('wasm/ink.wasm.orig', 'junk');
  // Raw JSON with duplicate key "appDesc"
  cohortSanitizeZip.file(
    '_locales/en/messages.json',
    '\uFEFF{"appDesc":{"message":"First"},"appDesc":{"message":"Second"}}'
  );

  const cohortSanRes = await Translator.translateExtension(cohortSanitizeZip, testId);
  assert.strictEqual(cohortSanRes.success, true, 'Cohort sanitizer translation must succeed');
  const csm = cohortSanRes.translatedManifest;
  assert.strictEqual(csm.version, '1.7', 'Manifest version must be simplified');
  assert.strictEqual(csm.applications, undefined, 'Deprecated applications block must be removed');
  assert.strictEqual(csm.browser_specific_settings.gecko.id, 'legacy@example.org', 'Legacy applications.gecko.id must migrate');
  assert.strictEqual(csm.browser_specific_settings.gecko.strict_min_version, '140.0', 'Low strict_min_version (<140) must upgrade to 140.0');
  assert.strictEqual(csm.chrome_settings_overrides.startup_pages, undefined, 'Chrome-only startup_pages must be removed');
  assert.strictEqual(csm.chrome_settings_overrides.search_provider.favicon_url, 'img/icon32.png', 'Remote search_provider.favicon_url must fall back to local icon');
  assert.ok(!csm.content_security_policy.extension_pages.includes('cdn.example.com'), 'Remote script-src origin must be stripped');
  assert.ok(!csm.content_security_policy.extension_pages.includes('unsafe-eval'), 'unsafe-eval must be stripped');
  assert.ok(csm.content_security_policy.extension_pages.includes("object-src 'self'"), 'Explicit object-src must be added when default-src is present');
  assert.deepStrictEqual(csm.permissions, ['storage'], 'fileSystem.* and *Private permissions must be stripped');

  const outSanZip = await JSZip.loadAsync(cohortSanRes.output);
  assert.strictEqual(outSanZip.file('.DS_Store'), null, '.DS_Store must be stripped');
  assert.strictEqual(outSanZip.file('wasm/ink.wasm.orig'), null, '.orig backup file must be stripped');
  const dedupedLocaleText = await outSanZip.file('_locales/en/messages.json').async('text');
  assert.strictEqual(dedupedLocaleText.indexOf('appDesc'), dedupedLocaleText.lastIndexOf('appDesc'), 'Duplicate JSON keys in _locales must be deduplicated');
  console.log('  [PASS] Cohort A & B version, locale, CSP, min-version, search_provider, and junk-file sanitizers verified');
  passed++;

  console.log('Test 33: Auxiliary debugger Stripping & Force-Convert Fatal Permission Stripping');
  const aiAssistantZip = new JSZip();
  aiAssistantZip.file('manifest.json', JSON.stringify({
    manifest_version: 3,
    name: 'AI Sidebar Assistant',
    version: '1.2.0',
    action: { default_popup: 'popup.html' },
    side_panel: { default_path: 'panel.html' },
    permissions: ['storage', 'tabGroups', 'debugger']
  }));
  aiAssistantZip.file('popup.html', '<html></html>');
  aiAssistantZip.file('panel.html', '<html></html>');
  const aiRes = await Translator.translateExtension(aiAssistantZip, testId);
  assert.strictEqual(aiRes.success, true, 'Multi-surface extension with auxiliary debugger must convert cleanly');
  assert.ok(!aiRes.translatedManifest.permissions.includes('debugger'), 'Auxiliary debugger permission must be stripped');
  assert.ok(aiRes.translatedManifest.permissions.includes('tabGroups'), 'Native tabGroups permission must be preserved');
  assert.ok(aiRes.report.warnings.some(w => w.id === 'STRIPPED_PERMISSION_DEBUGGER'), 'Must emit STRIPPED_PERMISSION_DEBUGGER warning');

  const forceCaptureZip = new JSZip();
  forceCaptureZip.file('manifest.json', JSON.stringify({
    manifest_version: 3,
    name: 'Screen Recorder',
    version: '2.0.0',
    permissions: ['storage', 'tabCapture', 'desktopCapture', 'debugger']
  }));
  const defaultCapRes = await Translator.translateExtension(forceCaptureZip, testId);
  assert.strictEqual(defaultCapRes.success, false, 'tabCapture/desktopCapture must still block by default');
  const forcedCapRes = await Translator.translateExtension(forceCaptureZip, testId, { force: true });
  assert.strictEqual(forcedCapRes.success, true, 'options.force must build .xpi');
  assert.strictEqual(forcedCapRes.forced, true, 'forced flag must be true');
  assert.deepStrictEqual(forcedCapRes.translatedManifest.permissions, ['storage'], 'options.force must strip fatal permissions so Firefox accepts the manifest');
  console.log('  [PASS] Auxiliary debugger stripping and force-convert fatal permission stripping verified');
  passed++;

  console.log('Test 34: externally_connectable RPC Relay & Runtime Tolerance Shims');
  const extConnZip = new JSZip();
  extConnZip.file('manifest.json', JSON.stringify({
    manifest_version: 3,
    name: 'SaaS Bridge Ext',
    version: '1.0.0',
    externally_connectable: { matches: ['https://app.example.com/*'] },
    background: { service_worker: 'sw.js' }
  }));
  extConnZip.file('sw.js', 'console.log("sw");');
  const extConnRes = await Translator.translateExtension(extConnZip, testId);
  const extOutZip = await JSZip.loadAsync(extConnRes.output);
  assert.ok(extOutZip.file('silverfox-external-main.js'), 'Must emit silverfox-external-main.js');
  assert.ok(extOutZip.file('silverfox-external-relay.js'), 'Must emit silverfox-external-relay.js');
  assert.strictEqual(extConnRes.translatedManifest.content_scripts.length, 2, 'Must inject MAIN + ISOLATED external relay content scripts');

  // Execute runtime shim in VM to verify onMessageExternal bridge, notifications, cookies, permissions, and fetch URL rewrite
  let capturedNotifOpts = null;
  let capturedFetchUrl = null;
  let bgMsgHandler = null;
  const tolSandbox = {
    URL,
    setTimeout,
    clearTimeout,
    fetch: async (u) => { capturedFetchUrl = u; return { ok: true }; },
    browser: {
      runtime: {
        getURL: (p) => `moz-extension://uuid-1234/${p}`,
        onMessage: { addListener: (fn) => { bgMsgHandler = fn; } }
      },
      notifications: {
        create: (id, opts) => { capturedNotifOpts = opts; return Promise.resolve(id); }
      },
      cookies: {
        getAll: (details) => {
          if ('partitionKey' in details) throw new TypeError('Unexpected property partitionKey');
          return Promise.resolve([{ name: 'sid', value: '1' }]);
        }
      },
      permissions: {
        request: (p) => {
          if (p.permissions && p.permissions.includes('identity')) throw new TypeError('Invalid optional permission identity');
          return Promise.resolve(true);
        }
      }
    }
  };
  tolSandbox.chrome = {
    runtime: tolSandbox.browser.runtime,
    notifications: { ...tolSandbox.browser.notifications },
    cookies: { ...tolSandbox.browser.cookies },
    permissions: { ...tolSandbox.browser.permissions }
  };
  tolSandbox.globalThis = tolSandbox;
  vm.runInNewContext(Translator.buildShimSource({ chromeExtId: testId }), tolSandbox);

  await tolSandbox.chrome.notifications.create('n1', {
    type: 'basic',
    title: 'Alert',
    message: 'Hello',
    buttons: [{ title: 'Click' }],
    requireInteraction: true,
    silent: true
  });
  assert.strictEqual(capturedNotifOpts.buttons, undefined, 'notifications.create must strip Chrome-only buttons');
  assert.strictEqual(capturedNotifOpts.requireInteraction, undefined, 'notifications.create must strip requireInteraction');

  const cookiesList = await tolSandbox.chrome.cookies.getAll({ domain: 'example.com', partitionKey: {} });
  assert.strictEqual(cookiesList.length, 1, 'cookies.getAll must retry cleanly without unsupported partitionKey');

  const permGranted = await tolSandbox.chrome.permissions.request({ permissions: ['identity', 'alarms'] });
  assert.strictEqual(permGranted, true, 'permissions.request on promoted no-prompt permissions must resolve true without throwing');

  await tolSandbox.fetch(`chrome-extension://${testId}/assets/config.json`);
  assert.strictEqual(capturedFetchUrl, 'moz-extension://uuid-1234/assets/config.json', 'fetch must rewrite chrome-extension://<origId>/ to moz-extension://');

  await tolSandbox.fetch(`chrome-extension://${testId}/_favicon/?pageUrl=https://example.com`);
  assert.ok(capturedFetchUrl.startsWith('data:image/svg+xml'), 'fetch to /_favicon/ must resolve to inline SVG data URI');

  // Test externally_connectable message dispatch into chrome.runtime.onMessageExternal
  tolSandbox.chrome.runtime.onMessageExternal.addListener((payload, sender, sendResponse) => {
    sendResponse({ pong: payload.ping, from: sender.origin });
    return true;
  });
  let relayedReply = null;
  bgMsgHandler(
    { __silverfoxExternalBridge: true, payload: { ping: 42 }, origin: 'https://app.example.com', url: 'https://app.example.com/ home' },
    {},
    (val) => { relayedReply = val; }
  );
  assert.strictEqual(relayedReply && relayedReply.pong, 42, 'onMessageExternal bridge must deliver payload and return response');
  assert.strictEqual(relayedReply && relayedReply.from, 'https://app.example.com', 'onMessageExternal bridge must populate sender.origin');
  console.log('  [PASS] externally_connectable relay and runtime tolerance wrappers verified');
  passed++;

  console.log('Test 35: Web Crypto AMO JWT Signing & UI Craft Invariants');
  const bgFullSrc = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');
  const jwtMatch = bgFullSrc.match(/function toBase64Url[\s\S]*?async function createAmoJwt[\s\S]*?\n\}/);
  assert.ok(jwtMatch, 'background.js must define createAmoJwt');
  const jwtSandbox = { crypto: require('crypto').webcrypto, TextEncoder, Buffer, Math, Date };
  jwtSandbox.globalThis = jwtSandbox;
  vm.runInNewContext(`${jwtMatch[0]}; globalThis.createAmoJwt = createAmoJwt;`, jwtSandbox);
  const sampleJwt = await jwtSandbox.createAmoJwt('user:12345:99', 'test-secret-key', 1700000000);
  const jwtParts = sampleJwt.split('.');
  assert.strictEqual(jwtParts.length, 3, 'AMO JWT must have 3 base64url segments');
  const decodedPayload = JSON.parse(Buffer.from(jwtParts[1], 'base64url').toString('utf8'));
  assert.strictEqual(decodedPayload.iss, 'user:12345:99', 'JWT iss claim must match issuer');
  assert.strictEqual(decodedPayload.exp - decodedPayload.iat, 180, 'JWT expiration window must be 180s');

  const updatedContentJs = fs.readFileSync(contentJsPath, 'utf8');
  const updatedPopupHtml = fs.readFileSync(path.join(__dirname, '..', 'popup', 'popup.html'), 'utf8');
  const updatedLoaderHtml = fs.readFileSync(loaderHtmlPath, 'utf8');
  assert.ok(updatedContentJs.includes('dialog.showModal()'), 'content.js must use native <dialog> showModal()');
  assert.ok(updatedContentJs.includes('Convert anyway'), 'content.js modal must offer Convert anyway override');
  assert.ok(updatedPopupHtml.includes('id="btn-update-all"'), 'popup.html must include batch Update all button');
  assert.ok(updatedLoaderHtml.includes('id="amo-settings-form"'), 'loader.html must include AMO unlisted signing form');
  const emojiRegex = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
  assert.strictEqual(emojiRegex.test(updatedContentJs + updatedPopupHtml + updatedLoaderHtml), false, 'UI files must contain zero emojis');
  console.log('  [PASS] AMO Web Crypto JWT signing and UI craft invariants verified');
  passed++;

  console.log('Test 36: ServiceWorkerGlobalScope Shims, webRequest Normalizers, getDisplayMedia Bridge, HTML Shim Injection, & Recipes');
  const ExtensionRecipes = require('../core/extension-recipes.js');
  assert.ok(ExtensionRecipes.getRecipe('nngceckbapebfimnlniiiahkandclblb'), 'Bitwarden recipe must be registered');

  const swRuntimeZip = new JSZip();
  swRuntimeZip.file('manifest.json', JSON.stringify({
    manifest_version: 3,
    name: 'Full Runtime Accuracy Ext',
    version: '2.1.0',
    action: { default_popup: 'ui/popup.html?tab=main' },
    side_panel: { default_path: 'ui/side.html' },
    background: { service_worker: 'sw.js' },
    permissions: ['storage', 'tabs', 'webRequest', 'webRequestAuthProvider', 'contextMenus']
  }));
  swRuntimeZip.file('ui/popup.html', '<!DOCTYPE html><html><head><title>Popup</title></head><body></body></html>');
  swRuntimeZip.file('ui/side.html', '<html><head></head><body></body></html>');
  swRuntimeZip.file('styles/app.css', `.logo { background: url("chrome-extension://${testId}/img/logo.png"); }`);
  swRuntimeZip.file('sw.js', 'const base = "chrome-extension://" + chrome.runtime.id + "/ui/popup.html";');

  const swRuntimeRes = await Translator.translateExtension(swRuntimeZip, testId);
  assert.strictEqual(swRuntimeRes.success, true, 'Full runtime accuracy test extension must translate');
  assert.ok(swRuntimeRes.translatedManifest.permissions.includes('webRequestBlocking'), 'webRequestAuthProvider must auto-pair with webRequestBlocking');

  const swRuntimeOut = await JSZip.loadAsync(swRuntimeRes.output);
  const patchedPopup = await swRuntimeOut.file('ui/popup.html').async('text');
  const patchedSide = await swRuntimeOut.file('ui/side.html').async('text');
  const patchedCss = await swRuntimeOut.file('styles/app.css').async('text');
  const patchedSw = await swRuntimeOut.file('sw.js').async('text');
  assert.ok(patchedPopup.includes('<script src="/silverfox-shim.js"></script>'), 'popup.html (even with ?query in manifest) must receive silverfox-shim.js');
  assert.ok(patchedSide.includes('<script src="/silverfox-shim.js"></script>'), 'sidebar HTML must receive silverfox-shim.js');
  assert.ok(patchedCss.includes('url("/img/logo.png")'), 'Hardcoded chrome-extension://<id>/ in CSS must rewrite to root-relative path');
  assert.ok(patchedSw.includes("chrome.runtime.getURL('').slice(0, -1)"), 'JS chrome-extension:// + chrome.runtime.id must rewrite to runtime.getURL');

  // Verify ServiceWorkerGlobalScope globals, webRequest asyncBlocking + extraHeaders, tabs.query, storage.sync fallback, & getDisplayMedia in VM
  let capturedWrSpec = null;
  let capturedWrListener = null;
  let capturedTabsQuery = null;
  let displayMediaCalled = false;
  let swInstallFired = false;
  let swActivateFired = false;

  const swVm = {
    URL,
    setTimeout,
    clearTimeout,
    location: { protocol: 'moz-extension:' },
    addEventListener: () => {},
    navigator: {
      mediaDevices: {
        getUserMedia: async () => ({ id: 'cam' }),
        getDisplayMedia: async () => { displayMediaCalled = true; return { id: 'screen-stream' }; }
      }
    },
    browser: {
      runtime: {
        getURL: (p) => `moz-extension://uuid-5678/${p}`,
        onMessage: { addListener: () => {} }
      },
      tabs: {
        query: (q) => {
          if (q && 'autoDiscardable' in q) throw new TypeError('Unexpected property autoDiscardable');
          capturedTabsQuery = q;
          return Promise.resolve([{ id: 7, url: 'https://example.org', active: true }]);
        }
      },
      webRequest: {
        onBeforeSendHeaders: {
          addListener: (fn, filter, spec) => {
            if (spec && spec.includes('extraHeaders')) throw new TypeError('Invalid enumeration value extraHeaders');
            capturedWrSpec = spec;
          }
        },
        onAuthRequired: {
          addListener: (fn, filter, spec) => {
            if (spec && spec.includes('asyncBlocking')) throw new TypeError('Invalid enumeration value asyncBlocking');
            capturedWrSpec = spec;
            capturedWrListener = fn;
          }
        }
      },
      storage: {
        sync: {
          get: () => Promise.reject(new Error('Sync disabled'))
        },
        local: {
          get: () => Promise.resolve({ fallbackKey: 'ok' })
        }
      }
    }
  };
  swVm.chrome = {
    runtime: swVm.browser.runtime,
    tabs: { ...swVm.browser.tabs },
    webRequest: {
      onBeforeSendHeaders: { ...swVm.browser.webRequest.onBeforeSendHeaders },
      onAuthRequired: { ...swVm.browser.webRequest.onAuthRequired }
    },
    storage: {
      sync: { ...swVm.browser.storage.sync },
      local: { ...swVm.browser.storage.local }
    }
  };
  swVm.globalThis = swVm;
  vm.runInNewContext(Translator.buildShimSource({ chromeExtId: testId }), swVm);

  assert.strictEqual(typeof swVm.skipWaiting, 'function', 'Must define global skipWaiting()');
  await swVm.skipWaiting();
  const matchedClients = await swVm.clients.matchAll({ type: 'window' });
  assert.strictEqual(matchedClients.length, 1, 'clients.matchAll() must map open browser tabs');
  assert.strictEqual(matchedClients[0].url, 'https://example.org', 'clients.matchAll() must expose tab URL');

  swVm.addEventListener('install', (ev) => { swInstallFired = true; ev.waitUntil(Promise.resolve()); });
  swVm.addEventListener('activate', (ev) => { swActivateFired = true; ev.waitUntil(Promise.resolve()); });
  await new Promise(r => setTimeout(r, 15));
  assert.strictEqual(swInstallFired && swActivateFired, true, 'ServiceWorker install and activate events must fire on background load');

  swVm.chrome.webRequest.onBeforeSendHeaders.addListener(() => {}, { urls: ['<all_urls>'] }, ['requestHeaders', 'extraHeaders']);
  assert.deepStrictEqual([...capturedWrSpec], ['requestHeaders'], 'extraHeaders must be stripped from webRequest extraInfoSpec');

  swVm.chrome.webRequest.onAuthRequired.addListener((details, asyncCb) => {
    setTimeout(() => asyncCb({ authCredentials: { username: 'u', password: 'p' } }), 5);
  }, { urls: ['<all_urls>'] }, ['asyncBlocking', 'extraHeaders']);
  assert.deepStrictEqual([...capturedWrSpec], ['blocking'], 'asyncBlocking must convert to blocking on onAuthRequired');
  const authRes = await capturedWrListener({ url: 'https://proxy.example.com' });
  assert.strictEqual(authRes.authCredentials.username, 'u', 'Wrapped onAuthRequired listener must return Promise resolving asyncCallback credentials');

  await swVm.chrome.tabs.query({ active: true, autoDiscardable: false });
  assert.strictEqual('autoDiscardable' in capturedTabsQuery, false, 'tabs.query must strip Chrome-only autoDiscardable');

  const syncFallbackVal = await swVm.chrome.storage.sync.get('fallbackKey');
  assert.strictEqual(syncFallbackVal.fallbackKey, 'ok', 'storage.sync must fall back to storage.local when Sync rejects');

  const stream = await swVm.navigator.mediaDevices.getUserMedia({
    video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: 'silverfox-display-media' } }
  });
  assert.strictEqual(displayMediaCalled && stream.id === 'screen-stream', true, 'getUserMedia with mandatory.chromeMediaSource must route to getDisplayMedia');
  console.log('  [PASS] ServiceWorkerGlobalScope shims, webRequest normalizers, getDisplayMedia bridge, HTML shim injection, and recipes verified');
  passed++;

  console.log('Test 37: 1,000-Extension Corpus Sanitizers (Orphan Locales, Case-Insensitive i18n Keys, file://*, String Commands, Empty DNR/BG, Case-Mismatched Paths)');
  const { validateTranslatedPackage } = require('./rubric/schema-validator.js');
  const scaleZip = new JSZip();
  scaleZip.file('manifest.json', JSON.stringify({
    manifest_version: 3,
    name: '  Responsive Viewer For Chrome  ',
    short_name: '   ',
    version: '1.9.9',
    default_locale: 'en',
    background: {},
    action: {
      default_popup: 'nonexistent-popup.html'
    },
    side_panel: {
      default_path: 'sidepanel/sidepanel.html'
    },
    commands: {
      'toggle-side-panel': {
        suggested_key: 'Ctrl+I',
        description: 'Open side panel'
      },
      'empty-cmd': {
        suggested_key: ''
      }
    },
    declarative_net_request: {
      rule_resources: []
    },
    permissions: ['declarativeNetRequest', 'storage'],
    content_scripts: [
      {
        matches: ['file://*', 'https://example.com'],
        js: ['jQuery/Jquery-ui.js', 'missing-dead-script.js']
      }
    ]
  }));
  // Actual files in ZIP have different casing + accidental nested _locales/_locales/ + case-insensitive duplicate keys
  scaleZip.file('sidepanel/sidePanel.html', '<!DOCTYPE html><html><head></head><body><h1>Panel</h1></body></html>');
  scaleZip.file('jQuery/jQuery-ui.js', 'window.__jq = true;');
  scaleZip.file(
    '_locales/en/messages.json',
    '{"Activate_Up_To":{"message":"First"},"activate_up_to":{"message":"Second"}}'
  );
  scaleZip.file('_locales/_locales/de/messages.json', '{"hello":{"message":"Hallo"}}');
  scaleZip.file('_locales/orphan_empty_dir/notes.txt', 'stray');

  const scaleRes = await Translator.translateExtension(scaleZip, testId);
  assert.strictEqual(scaleRes.success, true, '1,000-scale edge-case manifest must translate cleanly');
  const sm = scaleRes.translatedManifest;
  assert.strictEqual(sm.name, 'Responsive Viewer For Chrome', 'Leading/trailing whitespace on manifest.name must be trimmed');
  assert.strictEqual(sm.short_name, undefined, 'Whitespace-only short_name must be deleted');
  assert.strictEqual(sm.background, undefined, 'Empty background:{} must be deleted');
  assert.strictEqual(sm.action.default_popup, undefined, 'Nonexistent default_popup must be pruned');
  assert.strictEqual(sm.sidebar_action.default_panel, 'sidepanel/sidePanel.html', 'Case-mismatched side_panel path must resolve to exact ZIP entry');
  assert.deepStrictEqual(sm.commands['toggle-side-panel'].suggested_key, { default: 'Ctrl+I' }, 'String suggested_key must coerce to { default } object');
  assert.strictEqual(sm.commands['empty-cmd'].suggested_key, undefined, 'Empty string suggested_key must be deleted');
  assert.strictEqual(sm.declarative_net_request, undefined, 'Empty declarative_net_request.rule_resources:[] must be deleted while preserving permission');
  assert.ok(sm.permissions.includes('declarativeNetRequest'), 'declarativeNetRequest permission must remain for dynamic rules');
  assert.deepStrictEqual(sm.content_scripts[0].matches, ['file:///*', 'https://example.com/*'], 'file://* and bare host patterns must normalize to valid Firefox match patterns');
  assert.deepStrictEqual(sm.content_scripts[0].js, ['silverfox-shim.js', 'jQuery/jQuery-ui.js'], 'Case-mismatched content script must resolve and dead script must be pruned');

  const scaleOutZip = await JSZip.loadAsync(scaleRes.output);
  assert.strictEqual(scaleOutZip.file('_locales/_locales/de/messages.json'), null, 'Nested _locales/_locales/ must be removed');
  assert.ok(scaleOutZip.file('_locales/de/messages.json'), 'Nested locale missing at root must be hoisted to _locales/<lang>/messages.json');
  assert.strictEqual(scaleOutZip.file('_locales/orphan_empty_dir/notes.txt'), null, 'Orphan _locales subdir without messages.json must be pruned');

  const scaleValidation = await validateTranslatedPackage(sm, scaleOutZip);
  assert.strictEqual(scaleValidation.schemaClean, true, `Translated package must pass addons-linter cleanly, got: ${JSON.stringify(scaleValidation)}`);
  console.log('  [PASS] All 1,000-corpus manifest, locale, match-pattern, DNR, command, and case-sensitivity sanitizers verified');
  passed++;

  console.log('Test 38: Repository Rubric Suite Integrity & 1,000+ Chrome Web Store Corpus');
  const { discoverCorpus } = require('./rubric/discover-corpus.js');
  const { findFirefoxBinary, FirefoxRuntimeWorker, startLocalContentServer } = require('./rubric/firefox-runtime-harness.js');
  const { runRubric, aggregateSummary } = require('./rubric/run-rubric.js');
  assert.strictEqual(typeof discoverCorpus, 'function', 'discover-corpus.js must export discoverCorpus');
  assert.strictEqual(typeof findFirefoxBinary, 'function', 'firefox-runtime-harness.js must export findFirefoxBinary');
  assert.strictEqual(typeof FirefoxRuntimeWorker, 'function', 'firefox-runtime-harness.js must export FirefoxRuntimeWorker');
  assert.strictEqual(typeof startLocalContentServer, 'function', 'firefox-runtime-harness.js must export startLocalContentServer');
  assert.strictEqual(typeof runRubric, 'function', 'run-rubric.js must export runRubric');

  const corpusPath = path.join(__dirname, 'rubric', 'corpus-1000.json');
  assert.ok(fs.existsSync(corpusPath), 'test/rubric/corpus-1000.json must exist in repository');
  const corpusData = JSON.parse(fs.readFileSync(corpusPath, 'utf8'));
  assert.ok(Array.isArray(corpusData.extensions) && corpusData.extensions.length >= 1000, 'Corpus must contain at least 1,000 verified Chrome extensions');
  const uniqueCorpusIds = new Set(corpusData.extensions.map(e => e.id));
  assert.strictEqual(uniqueCorpusIds.size, corpusData.extensions.length, 'All corpus extension IDs must be unique');
  assert.ok(corpusData.extensions.every(e => /^[a-p]{32}$/.test(e.id)), 'Every corpus ID must be a valid 32-char Chrome extension ID');

  const mockAgg = aggregateSummary([
    { id: 'a'.repeat(32), name: 'Ext A', built: true, wasForced: false, schemaClean: true, schemaWarnCount: 0, fxTested: true, fxInstalled: true, fxActive: true, fxBgReady: true, fxBgErrorCount: 0, uiPath: 'popup.html', fxUiRendered: true, fxUiErrorCount: 0, fxCsErrorCount: 0 },
    { id: 'b'.repeat(32), name: 'Ext B', built: true, wasForced: true, blockers: ['FATAL_PERMISSION_TABCAPTURE'], schemaClean: true, schemaWarnCount: 0, fxTested: true, fxInstalled: true, fxActive: true, fxBgReady: true, fxBgErrorCount: 0, uiPath: null, fxUiRendered: null, fxUiErrorCount: 0, fxCsErrorCount: 0 }
  ], '161.0');
  assert.strictEqual(mockAgg.evaluatedCount, 2, 'aggregateSummary must count all evaluated items');
  assert.strictEqual(mockAgg.translation.defaultConverted, 1, 'aggregateSummary must separate default vs forced items');
  assert.strictEqual(mockAgg.firefoxRuntime.installedOfTestedPct, 100, 'aggregateSummary must compute install rate accurately');
  console.log('  [PASS] Rubric modules, summary aggregator, and 1,000+ verified extension corpus verified');
  passed++;

  console.log('Test 39: Microsoft Edge Add-ons Store URL Parsing, Download Builder, & Auto-Fallback');
  const edgeExtId = 'odfafepnkmbhccpbejgmiehpchacaeak';
  const edgeDlUrl = CrxParser.buildEdgeCrxDownloadUrl(edgeExtId);
  assert.ok(edgeDlUrl.startsWith('https://edge.microsoft.com/extensionwebstorebase/v1/crx?'), 'Edge CRX URL must target official Microsoft Edge update service');
  assert.ok(edgeDlUrl.includes(encodeURIComponent(`id=${edgeExtId}`)), 'Edge CRX URL must encode extension ID');

  assert.deepStrictEqual(
    CrxParser.parseExtensionSource(`https://microsoftedge.microsoft.com/addons/detail/ublock-origin/${edgeExtId}`),
    { extensionId: edgeExtId, store: 'edge' },
    'Must parse Microsoft Edge Add-ons detail URL'
  );
  assert.deepStrictEqual(
    CrxParser.parseExtensionSource(`https://chromewebstore.google.com/detail/dark-reader/${testId}`),
    { extensionId: testId, store: 'chrome' },
    'Must parse Chrome Web Store detail URL'
  );
  assert.deepStrictEqual(
    CrxParser.parseExtensionSource(edgeExtId),
    { extensionId: edgeExtId, store: 'auto' },
    'Bare 32-char ID must default to auto store resolution'
  );
  assert.strictEqual(CrxParser.parseExtensionSource('https://example.com/not-an-extension'), null, 'Non-extension URL must return null');

  // Verify auto-fallback from Chrome 204 -> Microsoft Edge Add-ons
  const origGlobalFetch = global.fetch;
  try {
    const fakeEdgeZip = new JSZip();
    fakeEdgeZip.file('manifest.json', JSON.stringify({ manifest_version: 3, name: 'Edge Ext', version: '1.0' }));
    const fakeEdgeBytes = await fakeEdgeZip.generateAsync({ type: 'uint8array' });
    let hitChrome = false;
    let hitEdge = false;
    global.fetch = async (u) => {
      if (String(u).includes('clients2.google.com')) {
        hitChrome = true;
        return { ok: false, status: 204, statusText: 'No Content', headers: { get: () => null } };
      }
      if (String(u).includes('edge.microsoft.com')) {
        hitEdge = true;
        return {
          ok: true,
          status: 200,
          headers: { get: () => String(fakeEdgeBytes.byteLength) },
          arrayBuffer: async () => fakeEdgeBytes.buffer.slice(fakeEdgeBytes.byteOffset, fakeEdgeBytes.byteOffset + fakeEdgeBytes.byteLength)
        };
      }
      throw new Error(`Unexpected fetch URL: ${u}`);
    };
    const autoBuf = await CrxParser.fetchCrxBuffer(edgeExtId, null, { store: 'auto' });
    assert.strictEqual(hitChrome && hitEdge, true, 'Auto store mode must try Chrome first and fall back to Edge on HTTP 204');
    assert.strictEqual(autoBuf.__silverfoxStore, 'edge', 'Auto-fallback buffer must tag resolved store as edge');
  } finally {
    global.fetch = origGlobalFetch;
  }
  assert.ok(manifestRaw.host_permissions.includes('*://microsoftedge.microsoft.com/*'), 'Manifest must include microsoftedge.microsoft.com host permission');
  assert.ok(manifestRaw.host_permissions.includes('*://*.delivery.mp.microsoft.com/*'), 'Manifest must include Edge CDN redirect host permission');
  console.log('  [PASS] Microsoft Edge Add-ons URL parsing, CRX builder, CDN permissions, and auto-fallback verified');
  passed++;

  console.log('Test 40: Native Messaging Profile Installer Host (Binary Stdio Framing, Install, & Traversal Guard)');
  const nativeHostScript = path.join(__dirname, '..', 'scripts', 'native-host', 'silverfox_native_host.py');
  const nativeInstallerScript = path.join(__dirname, '..', 'scripts', 'install-native-host.py');
  assert.ok(fs.existsSync(nativeHostScript), 'silverfox_native_host.py must exist');
  assert.ok(fs.existsSync(nativeInstallerScript), 'install-native-host.py must exist');

  const tmpNativeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-native-test-'));
  try {
    const tmpProfile = path.join(tmpNativeDir, 'mock-profile.dev-edition-default');
    const tmpManifestDir = path.join(tmpNativeDir, 'NativeMessagingHosts');
    fs.mkdirSync(tmpProfile, { recursive: true });

    // Verify native host registration & uninstallation in isolated target dir
    const regRun = spawnSync('python3', [nativeInstallerScript, '--target-dir', tmpManifestDir], { encoding: 'utf8' });
    assert.strictEqual(regRun.status, 0, `install-native-host.py should succeed: ${regRun.stderr}`);
    const hostManifestFile = path.join(tmpManifestDir, 'com.cwmoriarty.silverfox_installer.json');
    assert.ok(fs.existsSync(hostManifestFile), 'Native messaging JSON manifest must be created');
    const hostManifestJson = JSON.parse(fs.readFileSync(hostManifestFile, 'utf8'));
    assert.deepStrictEqual(hostManifestJson.allowed_extensions, ['silverfox@cwmoriarty.github.com'], 'Host manifest must restrict allowed_extensions to Silverfox');

    const unregRun = spawnSync('python3', [nativeInstallerScript, '--target-dir', tmpManifestDir, '--uninstall'], { encoding: 'utf8' });
    assert.strictEqual(unregRun.status, 0, 'Uninstall flag must exit 0');
    assert.strictEqual(fs.existsSync(hostManifestFile), false, 'Uninstall flag must remove JSON manifest');

    // Build a valid test .xpi and send length-prefixed native messaging frames to silverfox_native_host.py
    const validXpiZip = new JSZip();
    validXpiZip.file('manifest.json', JSON.stringify({
      manifest_version: 3,
      name: 'Native Installed Ext',
      version: '1.0',
      browser_specific_settings: { gecko: { id: 'native-test@silverfox.local' } }
    }));
    const validXpiBuf = await validXpiZip.generateAsync({ type: 'nodebuffer' });

    const encodeNativeFrame = (obj) => {
      const body = Buffer.from(JSON.stringify(obj), 'utf8');
      const hdr = Buffer.alloc(4);
      hdr.writeUInt32LE(body.length, 0);
      return Buffer.concat([hdr, body]);
    };

    const badZip = new JSZip();
    badZip.file('manifest.json', JSON.stringify({
      manifest_version: 3,
      name: 'Traversal Attempt',
      version: '1.0',
      browser_specific_settings: { gecko: { id: '../../outside' } }
    }));
    const badZipBuf = await badZip.generateAsync({ type: 'nodebuffer' });

    const selfZip = new JSZip();
    selfZip.file('manifest.json', JSON.stringify({
      manifest_version: 3,
      name: 'Self Overwrite Attempt',
      version: '1.0',
      browser_specific_settings: { gecko: { id: 'silverfox@cwmoriarty.github.com' } }
    }));
    const selfZipBuf = await selfZip.generateAsync({ type: 'nodebuffer' });

    const inputFrames = Buffer.concat([
      encodeNativeFrame({ action: 'ping' }),
      encodeNativeFrame({ action: 'installXpi', xpiBase64: validXpiBuf.toString('base64') }),
      encodeNativeFrame({ action: 'installXpi', xpiBase64: badZipBuf.toString('base64') }),
      encodeNativeFrame({ action: 'installXpi', profileDir: tmpProfile, xpiBase64: validXpiBuf.toString('base64') }),
      encodeNativeFrame({ action: 'installXpi', xpiBase64: selfZipBuf.toString('base64') })
    ]);

    const hostRun = spawnSync('python3', [nativeHostScript], {
      input: inputFrames,
      env: { ...process.env, SILVERFOX_TEST_PROFILE_DIR: tmpProfile }
    });
    assert.strictEqual(hostRun.status, 0, 'Native host process should exit 0 after stdin EOF');

    const replies = [];
    let off = 0;
    while (off + 4 <= hostRun.stdout.length) {
      const len = hostRun.stdout.readUInt32LE(off);
      off += 4;
      replies.push(JSON.parse(hostRun.stdout.slice(off, off + len).toString('utf8')));
      off += len;
    }
    assert.strictEqual(replies.length, 5, 'Native host must reply to all 5 framed requests');
    assert.strictEqual(replies[0].ok, true, 'Ping request must succeed');
    assert.strictEqual(replies[1].ok, true, 'Valid .xpi install request must succeed');
    assert.ok(fs.existsSync(path.join(tmpProfile, 'extensions', 'native-test@silverfox.local.xpi')), 'Installed .xpi must exist in profile extensions dir');
    assert.strictEqual(replies[2].ok, false, 'Path-traversal Gecko ID must be rejected');
    assert.strictEqual(replies[3].ok, false, 'Caller-supplied profileDir override must be rejected');
    assert.strictEqual(replies[4].ok, false, 'Protected Silverfox self-overwrite must be rejected');
  } finally {
    fs.rmSync(tmpNativeDir, { recursive: true, force: true });
  }
  console.log('  [PASS] Native messaging stdio framing, profile .xpi write, and path-traversal guard verified');
  passed++;

  console.log('Test 41: JIT Virtual Extension Host Bundle Extraction, Sandboxed srcdoc Compilation, & Isolated Storage RPC');
  const JitHost = require('../core/jit-host.js');
  const jitSrcZip = new JSZip();
  jitSrcZip.file('manifest.json', JSON.stringify({
    manifest_version: 3,
    name: '__MSG_extTitle__',
    default_locale: 'en',
    version: '2.4.0',
    action: { default_popup: 'ui/popup.html' },
    options_ui: { page: 'ui/options.html' },
    content_scripts: [
      {
        matches: ['https://*.example.com/*'],
        exclude_matches: ['https://admin.example.com/*'],
        css: ['css/inject.css'],
        js: ['js/content.js']
      }
    ]
  }));
  jitSrcZip.file('_locales/en/messages.json', JSON.stringify({
    extTitle: { message: 'Instant Reader' }
  }));
  jitSrcZip.file('ui/popup.html', '<!DOCTYPE html><html><head><link rel="stylesheet" href="../css/popup.css"></head><body><img src="../img/dot.svg"><script src="popup.js"></script></body></html>');
  jitSrcZip.file('ui/options.html', '<!DOCTYPE html><html><body><h1>Options</h1></body></html>');
  jitSrcZip.file('ui/popup.js', 'console.log(chrome.i18n.getMessage("extTitle"));');
  jitSrcZip.file('css/popup.css', 'body { color: #111; }');
  jitSrcZip.file('css/inject.css', 'article { max-width: 68ch; }');
  jitSrcZip.file('js/content.js', 'document.documentElement.dataset.jit = "1";');
  jitSrcZip.file('img/dot.svg', '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"></svg>');

  const jitTrans = await Translator.translateExtension(jitSrcZip, testId);
  const jitOutZip = await JSZip.loadAsync(jitTrans.output);
  const jitBundle = await JitHost.extractVirtualBundle(jitOutZip, jitTrans.translatedManifest, testId, { name: jitTrans.name });
  assert.strictEqual(jitBundle.name, 'Instant Reader', 'Virtual bundle must preserve resolved localized title');
  assert.strictEqual(jitBundle.surfaces.popup, 'ui/popup.html', 'Virtual bundle must capture popup surface');
  assert.strictEqual(jitBundle.surfaces.options, 'ui/options.html', 'Virtual bundle must capture options surface');
  assert.strictEqual(jitBundle.contentScripts.length, 1, 'Virtual bundle must extract content script rules');

  const compiledPopup = JitHost.compileJitHtmlDocument(jitBundle, 'popup');
  assert.ok(compiledPopup.srcdoc.includes('data-sf-jit-bridge="true"'), 'Compiled srcdoc must include scoped JIT RPC bridge');
  assert.ok(compiledPopup.srcdoc.includes('body { color: #111; }'), 'Compiled srcdoc must inline relative CSS');
  assert.ok(compiledPopup.srcdoc.includes('data:image/svg+xml'), 'Compiled srcdoc must inline relative SVG image as data URI');
  assert.ok(compiledPopup.srcdoc.includes('chrome.i18n.getMessage("extTitle")'), 'Compiled srcdoc must inline relative popup script');
  assert.ok(!compiledPopup.srcdoc.includes('src="/silverfox-shim.js"'), 'Compiled srcdoc must strip packaged shim tag');

  // Verify URL pattern matching and isolated storage namespaces across two different virtual extensions
  assert.strictEqual(JitHost.contentScriptMatchesUrl(jitBundle.contentScripts[0], 'https://blog.example.com/post'), true, 'Subdomain should match');
  assert.strictEqual(JitHost.contentScriptMatchesUrl(jitBundle.contentScripts[0], 'https://admin.example.com/panel'), false, 'Excluded host must not match');

  const memStore = {};
  const mockBrowserApi = {
    storage: {
      local: {
        get: async (k) => (k in memStore ? { [k]: memStore[k] } : {}),
        set: async (obj) => { Object.assign(memStore, obj); },
        remove: async (k) => { delete memStore[k]; }
      }
    }
  };
  await JitHost.handleJitRpc('a'.repeat(32), jitBundle, 'storage.set', { area: 'local', items: { secret: 'ext-A' } }, mockBrowserApi);
  await JitHost.handleJitRpc('b'.repeat(32), jitBundle, 'storage.set', { area: 'local', items: { secret: 'ext-B' } }, mockBrowserApi);
  const gotA = await JitHost.handleJitRpc('a'.repeat(32), jitBundle, 'storage.get', { area: 'local', keys: 'secret' }, mockBrowserApi);
  const gotB = await JitHost.handleJitRpc('b'.repeat(32), jitBundle, 'storage.get', { area: 'local', keys: 'secret' }, mockBrowserApi);
  assert.strictEqual(gotA.secret, 'ext-A', 'Extension A must read its own isolated storage');
  assert.strictEqual(gotB.secret, 'ext-B', 'Extension B must read its own isolated storage without cross-extension leakage');

  const jitHtmlText = fs.readFileSync(path.join(__dirname, '..', 'jit', 'jit-runner.html'), 'utf8');
  assert.strictEqual(emojiRegex.test(jitHtmlText), false, 'jit-runner.html must contain zero emojis');
  console.log('  [PASS] JIT virtual bundle extraction, sandboxed srcdoc compilation, URL matching, and storage isolation verified');
  passed++;

  console.log('Test 42: AMO Zero-Eval Invariant, Version Alignment, & Canary Rubric CI Workflow');
  const jszipSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'jszip.min.js'), 'utf8');
  assert.strictEqual(jszipSrc.includes('new Function'), false, 'lib/jszip.min.js must contain zero Function constructor calls');
  assert.strictEqual(manifestRaw.version, pkgJson.version, 'manifest.json and package.json versions must match');
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'scripts', 'package-amo-source.js')), 'AMO source packager script must exist');
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'docs', 'AMO_SUBMISSION.md')), 'AMO submission guide must exist');
  assert.ok(fs.existsSync(path.join(__dirname, '..', '.github', 'workflows', 'canary-rubric.yml')), 'Weekly Firefox canary workflow must exist');
  console.log('  [PASS] Zero-eval AMO invariant, v' + manifestRaw.version + ' version sync, and canary CI workflow verified');
  passed++;

  console.log('Test 43: GitHub Pages App Homepage Integrity & .xpi Exclusion');
  const siteHtmlPath = path.join(__dirname, '..', 'site', 'index.html');
  const siteCssPath = path.join(__dirname, '..', 'site', 'styles.css');
  const siteJsPath = path.join(__dirname, '..', 'site', 'app.js');
  assert.ok(fs.existsSync(siteHtmlPath), 'site/index.html must exist');
  assert.ok(fs.existsSync(siteCssPath), 'site/styles.css must exist');
  assert.ok(fs.existsSync(siteJsPath), 'site/app.js must exist');
  assert.ok(fs.existsSync(path.join(__dirname, '..', '.github', 'workflows', 'pages.yml')), 'GitHub Pages deploy workflow must exist');
  const siteHtml = fs.readFileSync(siteHtmlPath, 'utf8');
  const siteCss = fs.readFileSync(siteCssPath, 'utf8');
  assert.strictEqual(emojiRegex.test(siteHtml), false, 'Homepage HTML must contain zero emojis');
  assert.ok(siteCss.includes('#2d6a4f') && siteCss.includes('#74c69d'), 'Homepage CSS must use cwmoriarty ecosystem milkweed.app green palette');
  const siteCnamePath = path.join(__dirname, '..', 'site', 'CNAME');
  assert.ok(fs.existsSync(siteCnamePath), 'site/CNAME must exist');
  assert.strictEqual(fs.readFileSync(siteCnamePath, 'utf8').trim(), 'silverfox.cwmoriarty.com', 'site/CNAME must point to silverfox.cwmoriarty.com');
  const webExtCfg = require('../web-ext-config.cjs');
  assert.ok(webExtCfg.ignoreFiles.includes('site/**'), 'web-ext-config.cjs must exclude site/** from extension .xpi');
  console.log('  [PASS] GitHub Pages homepage assets, palette, and .xpi exclusion verified');
  passed++;

  console.log('Test 44: Security Hardening, Unified UI Palette, & User Documentation');
  const jitRunnerHtmlSrc = fs.readFileSync(path.join(__dirname, '..', 'jit', 'jit-runner.html'), 'utf8');
  const jitFrameJsSrc = fs.readFileSync(path.join(__dirname, '..', 'jit', 'jit-frame.js'), 'utf8');
  const bgSrc = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');
  const popupCssSrc = fs.readFileSync(path.join(__dirname, '..', 'popup', 'popup.css'), 'utf8');
  const loaderCssSrc = fs.readFileSync(path.join(__dirname, '..', 'loader', 'loader.css'), 'utf8');
  const contentCssSrc = fs.readFileSync(path.join(__dirname, '..', 'content.css'), 'utf8');
  const contentJsSrc = fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8');
  assert.ok(jitRunnerHtmlSrc.includes('sandbox="allow-scripts allow-forms"'), 'jit-runner.html iframe must enforce opaque sandbox without allow-same-origin');
  assert.ok(jitFrameJsSrc.includes("startsWith('on')") && jitFrameJsSrc.includes('UNSAFE_URL_RE'), 'jit-frame.js must strip inline event handlers and unsafe URLs');
  assert.ok(bgSrc.includes('isPrivilegedExtensionSender') && bgSrc.includes('isAllowedStoreContentSender'), 'background.js must enforce sender privilege boundaries');
  assert.strictEqual(contentJsSrc.includes('alert('), false, 'content.js must not use blocking window.alert()');
  for (const [label, css] of [['popup.css', popupCssSrc], ['loader.css', loaderCssSrc], ['content.css', contentCssSrc]]) {
    assert.ok(css.includes('#2d6a4f') && css.includes('#74c69d'), `${label} must use unified milkweed.app green light/dark palette`);
    assert.ok(css.includes('prefers-color-scheme: dark'), `${label} must support dark mode`);
  }
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'docs', 'USER_GUIDE.md')), 'docs/USER_GUIDE.md must exist');
  console.log('  [PASS] Security boundaries, unified green/dark UI, and user documentation verified');
  passed++;

  console.log('Test 45: Deep Audit Hardening (JIT RPC Gating, Bash Wrapper, Storage & Packaging Guards)');
  // 1. JIT RPC: tabs.query gated by manifest permissions, fromUserScript blocks tabs.*, tabs.create blocks non-http/unknown paths
  const mockTabsBrowser = {
    ...mockBrowserApi,
    tabs: {
      query: async () => [{ id: 1, active: true, title: 'Secret', url: 'https://bank.example/' }],
      create: async (p) => ({ id: 2, url: p.url })
    },
    runtime: { getURL: (p) => `moz-extension://test/${p}` }
  };
  const noPermTabs = await JitHost.handleJitRpc('a'.repeat(32), { manifest: { permissions: [] }, files: {} }, 'tabs.query', {}, mockTabsBrowser);
  assert.strictEqual(noPermTabs.length, 0, 'tabs.query must return [] when bundle lacks tabs permission');
  const usTabs = await JitHost.handleJitRpc('a'.repeat(32), { manifest: { permissions: ['tabs'] }, files: {} }, 'tabs.query', {}, mockTabsBrowser, { fromUserScript: true });
  assert.strictEqual(usTabs, null, 'USER_SCRIPT callers must not invoke tabs.query');
  let blockedBlobScheme = false;
  try {
    await JitHost.handleJitRpc('a'.repeat(32), { manifest: {}, files: {} }, 'tabs.create', { createProps: { url: 'blob:https://example.com/1' } }, mockTabsBrowser);
  } catch (_) {
    blockedBlobScheme = true;
  }
  assert.strictEqual(blockedBlobScheme, true, 'tabs.create must reject blob: and other non-http schemes');
  await JitHost.handleJitRpc('a'.repeat(32), jitBundle, 'storage.set', { area: '../evil', items: { __proto__: { polluted: true }, safe: 'ok' } }, mockTabsBrowser);
  assert.strictEqual(({}).polluted, undefined, 'storage.set must ignore prototype-polluting keys');
  const safeVal = await JitHost.handleJitRpc('a'.repeat(32), jitBundle, 'storage.get', { area: 'local', keys: 'safe' }, mockTabsBrowser);
  assert.strictEqual(safeVal.safe, 'ok', 'Unlisted storage area must normalize to local');

  // 2. Bash profile installer delegates cleanly to hardened Python installer
  const shSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'install-to-profile.sh'), 'utf8');
  assert.ok(shSrc.includes('exec python3') && shSrc.includes('install-to-profile.py'), 'install-to-profile.sh must delegate to hardened install-to-profile.py');

  // 3. AMO source packager excludes __pycache__ and .pyc binaries
  const amoPkgSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'package-amo-source.js'), 'utf8');
  assert.ok(amoPkgSrc.includes('__pycache__') && amoPkgSrc.includes('pyc'), 'package-amo-source.js must exclude __pycache__ and .pyc files');

  // 4. returnZipOnly skips .xpi compression overhead for JIT installs
  const zipOnlyRes = await Translator.translateExtension(jitSrcZip, 'c'.repeat(32), { returnZipOnly: true });
  assert.strictEqual(zipOnlyRes.success, true, 'returnZipOnly translation must succeed');
  assert.strictEqual(zipOnlyRes.output, null, 'returnZipOnly must skip binary archive generation');
  assert.ok(zipOnlyRes.outputZip && zipOnlyRes.outputZip.file('manifest.json'), 'returnZipOnly must expose translated JSZip');
  console.log('  [PASS] JIT RPC gating, Bash wrapper delegation, packaging hygiene, and returnZipOnly fast path verified');
  passed++;

  console.log('Test 46: Zero-Copy Binary ZIP Engine (FastZip) Integrity, Splicing, & Single-Pass Scan');
  const FastZip = require('../core/fast-zip.js');
  const srcFz = new JSZip();
  srcFz.file('manifest.json', JSON.stringify({
    manifest_version: 3,
    name: 'FastZip Test Ext',
    version: '1.0.0',
    background: { service_worker: 'bg.js' },
    action: { default_popup: 'popup.html' },
    permissions: ['storage']
  }));
  srcFz.file('bg.js', 'const base = "chrome-extension://" + chrome.runtime.id;');
  srcFz.file('popup.html', '<!doctype html><html><head></head><body>OK</body></html>');
  srcFz.file('assets/logo.png', Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3, 4]), { compression: 'STORE' });
  srcFz.file('.DS_Store', 'junk');
  const rawFzBytes = await srcFz.generateAsync({ type: 'uint8array' });

  const fastArchive = await FastZip.loadAsync(rawFzBytes, JSZip);
  assert.strictEqual(fastArchive.__isFastZip, true, 'FastZip must parse standard ZIP archives without JSZip fallback');
  const fastRes = await Translator.translateExtension(fastArchive, 'd'.repeat(32));
  assert.strictEqual(fastRes.success, true, 'FastZip translation must succeed');
  assert.strictEqual(fastRes.report.jsScanCompleted, true, 'Single-pass scan must mark jsScanCompleted');
  assert.ok(fastRes.report.chromeExtRefFiles.includes('bg.js'), 'Single-pass scan must index chrome-extension:// JS files');

  // Verify FastZip output is 100% readable by JSZip with exact binary integrity & junk removal
  const verifyFz = await JSZip.loadAsync(fastRes.output);
  assert.strictEqual(verifyFz.file('.DS_Store'), null, 'FastZip must omit removed junk entries');
  assert.ok(verifyFz.file('silverfox-shim.js'), 'FastZip must inject silverfox-shim.js');
  const verifyBg = await verifyFz.file('bg.js').async('text');
  assert.ok(verifyBg.includes("chrome.runtime.getURL('').slice(0, -1)"), 'FastZip + single-pass scan must rewrite chrome-extension:// concat');
  const verifyPng = await verifyFz.file('assets/logo.png').async('uint8array');
  assert.deepStrictEqual(Array.from(verifyPng), [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3, 4], 'Zero-copy spliced binary assets must match byte-for-byte');
  console.log('  [PASS] FastZip zero-copy splicing, CRC32 integrity, single-pass scan, and JSZip interoperability verified');
  passed++;

  console.log('Test 47: Production Readiness (CLI Translator, Zen/Floorp Support, Privacy/Legal Docs, Updates Manifest)');
  const cliTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'silverfox-cli-test-'));
  try {
    const cliIn = path.join(cliTmpDir, 'sample-input.zip');
    const cliOut = path.join(cliTmpDir, 'sample-out.xpi');
    fs.writeFileSync(cliIn, rawFzBytes);
    const cliRun = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'translate-cli.js'), cliIn, cliOut], { encoding: 'utf8' });
    assert.strictEqual(cliRun.status, 0, `translate-cli.js must exit 0: ${cliRun.stderr}`);
    assert.ok(fs.existsSync(cliOut), 'translate-cli.js must write output .xpi');
    const cliOutZip = await JSZip.loadAsync(fs.readFileSync(cliOut));
    const cliManifest = JSON.parse(await cliOutZip.file('manifest.json').async('text'));
    assert.ok(cliManifest.browser_specific_settings?.gecko?.id, 'CLI translated .xpi must contain Gecko ID');
  } finally {
    fs.rmSync(cliTmpDir, { recursive: true, force: true });
  }
  const profPySrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'install-to-profile.py'), 'utf8');
  assert.ok(profPySrc.includes('Floorp') && profPySrc.includes("'zen'"), 'install-to-profile.py must support Zen Browser and Floorp');
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'site', 'privacy.html')), 'site/privacy.html must exist');
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'site', 'updates.json')), 'site/updates.json must exist');
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'docs', 'PRIVACY.md')), 'docs/PRIVACY.md must exist');
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'docs', 'LEGAL.md')), 'docs/LEGAL.md must exist');
  const updatesJson = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'site', 'updates.json'), 'utf8'));
  assert.ok(Array.isArray(updatesJson.addons?.['silverfox@cwmoriarty.github.com']?.updates), 'site/updates.json must be valid Gecko update manifest');
  console.log('  [PASS] CLI translator, Zen/Floorp support, privacy/legal docs, and updates.json verified');
  passed++;

  console.log('Test 48: Audit Regression Guards (No __* Scan Leak, Uppercase .JS, FastZip Dir Normalization, CLI Flags)');
  assert.strictEqual(
    fastRes.report.scannedApis.some(a => String(a.api || '').startsWith('__')),
    false,
    'evaluateCompatibility must not leak __* metadata keys into report.scannedApis'
  );
  const upperZip = new JSZip();
  upperZip.file('manifest.json', JSON.stringify({ manifest_version: 3, name: 'UpperJS', version: '1.0', permissions: ['tabCapture'] }));
  upperZip.file('MAIN.JS', 'chrome.tabCapture.capture({}, () => {});');
  upperZip.folder('subdir');
  const upperRaw = await upperZip.generateAsync({ type: 'uint8array' });
  const upperFast = await FastZip.loadAsync(upperRaw, JSZip);
  const upperScan = await CompatibilityEngine.scanZipForApis(upperFast);
  assert.ok(upperScan['chrome.tabCapture'].length > 0, 'scanZipForApis must match uppercase .JS/.MJS filenames');
  const upperOut = await upperFast.generateAsync({ type: 'uint8array' });
  const upperCheck = await JSZip.loadAsync(upperOut);
  assert.ok(upperCheck.file('manifest.json'), 'FastZip output with directory entries must parse cleanly');
  const badFlagRun = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'translate-cli.js'), '--unknown-flag'], { encoding: 'utf8' });
  assert.notStrictEqual(badFlagRun.status, 0, 'translate-cli.js must reject unknown flags');
  console.log('  [PASS] Audit regression guards verified');
  passed++;

  console.log(`\n[SUCCESS] All ${passed} tests passed successfully.`);
}

runTests().catch(err => {
  console.error('[FAIL] Test failed:', err);
  process.exit(1);
});
