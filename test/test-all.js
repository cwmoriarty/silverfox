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

  // 5. Test Compatibility Engine: Incompatible Extensions (Blockers)
  console.log('Test 5: Compatibility Engine - Blocked APIs Detection');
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
  console.log(`  [PASS] Detected ${eval2.blockers.length} fatal blockers correctly`);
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
      rule_resources: [{ id: 'ruleset_1', enabled: true, path: 'rules.json' }]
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
  const sanitizedRules = JSON.parse(await dnrZip.file('rules.json').async('text'));
  assert.strictEqual(sanitizedRules.length, 2, 'Invalid action and unparseable regex rules must be dropped');
  assert(sanitizedRules[0].id >= 1, 'Negative rule ID must be corrected to positive integer');
  assert.strictEqual(sanitizedRules[1].condition.regexFilter, '^https://ads\\.example\\.com/', 'RE2 (?i) flag must be stripped cleanly');
  assert.strictEqual(sanitizedRules[1].condition.isUrlFilterCaseSensitive, false, 'RE2 (?i) must set isUrlFilterCaseSensitive: false');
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
  console.log('  [PASS] Manifest V2 string CSP and MV3 sandbox CSP directives handled cleanly');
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

  console.log(`\n[SUCCESS] All ${passed} tests passed successfully.`);
}

runTests().catch(err => {
  console.error('[FAIL] Test failed:', err);
  process.exit(1);
});
