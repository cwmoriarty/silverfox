/**
 * Silverfox Live Integration Test
 * Downloads Dark Reader CRX directly from Google, extracts, checks compatibility, and translates to .xpi.
 */

const assert = require('assert');
const fs = require('fs');
const JSZip = require('../lib/jszip.min.js');
const CrxParser = require('../core/crx-parser.js');
const CompatibilityEngine = require('../core/compatibility-engine.js');
const Translator = require('../core/translator.js');

async function testLiveConversion() {
  console.log('[INFO] Testing Live CRX Download & Translation for Dark Reader...');
  const extId = 'eimadpbcbfnmbkopoojfekhnkhdbieeh'; // Dark Reader

  console.log('1. Fetching real CRX from Google servers...');
  const crxBuffer = await CrxParser.fetchCrxBuffer(extId);
  console.log(`  [PASS] Downloaded ${crxBuffer.byteLength} bytes.`);

  console.log('2. Unpacking CRX3 archive to ZIP...');
  const zipBytes = CrxParser.extractZipFromCrx(crxBuffer);
  console.log(`  [PASS] Extracted ZIP payload: ${zipBytes.byteLength} bytes.`);

  console.log('3. Loading with JSZip...');
  const zip = await JSZip.loadAsync(zipBytes);
  const manifestRaw = await zip.file('manifest.json').async('text');
  const manifest = JSON.parse(manifestRaw);
  console.log(`  [PASS] Read manifest.json: "${manifest.name}" v${manifest.version}`);

  console.log('4. Scanning code and running Compatibility Engine...');
  const scanResults = await CompatibilityEngine.scanZipForApis(zip);
  const report = CompatibilityEngine.evaluateCompatibility(manifest, scanResults);
  console.log(`  [PASS] Compatibility: ${report.status} (Score: ${report.score}/100)`);
  console.log(`  [PASS] Blockers: ${report.blockers.length}, Warnings: ${report.warnings.length}, Fixes: ${report.fixesApplied.length}`);

  console.log('5. Running Translation Engine...');
  const result = await Translator.translateExtension(zip, extId);
  assert(result.success, 'Live translation should succeed for Dark Reader');
  assert(result.filename.endsWith('.xpi'), 'Filename must end with .xpi');
  console.log(`  [PASS] Generated Firefox package: ${result.filename} (${result.output.length} bytes)`);
  console.log(`  [PASS] Injected Gecko ID: ${result.id}`);

  console.log('\n[SUCCESS] Live CRX download and translation test succeeded flawlessly.');
}

testLiveConversion().catch(err => {
  console.error('[FAIL] Live conversion failed:', err);
  process.exit(1);
});
