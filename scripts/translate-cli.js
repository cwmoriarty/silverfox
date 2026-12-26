#!/usr/bin/env node
/**
 * Silverfox CLI Translator
 * Converts a local Chrome/Edge .crx or .zip extension into a Firefox .xpi in milliseconds
 * using Silverfox's zero-copy FastZip binary engine.
 *
 * Usage:
 *   node scripts/translate-cli.js <input.crx|input.zip> [output.xpi] [--force] [--id <32-char-id>]
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { performance } = require('perf_hooks');
const JSZip = require('../lib/jszip.min.js');
const FastZip = require('../core/fast-zip.js');
const CrxParser = require('../core/crx-parser.js');
const Translator = require('../core/translator.js');

async function main() {
  const args = process.argv.slice(2);
  let inputPath = null;
  let outputPath = null;
  let force = false;
  let explicitId = null;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--force') {
      force = true;
    } else if (a === '--id') {
      if (!args[i + 1] || args[i + 1].startsWith('-')) {
        console.error('[ERROR] --id requires a value.');
        process.exit(1);
      }
      explicitId = args[++i].toLowerCase();
    } else if (a === '--help' || a === '-h') {
      console.log('Usage: node scripts/translate-cli.js <input.crx|input.zip> [output.xpi] [--force] [--id <32-char-id>]');
      process.exit(0);
    } else if (a.startsWith('-')) {
      console.error(`[ERROR] Unknown option: ${a}`);
      process.exit(1);
    } else if (!inputPath) {
      inputPath = a;
    } else if (!outputPath) {
      outputPath = a;
    }
  }

  if (!inputPath || !fs.existsSync(inputPath)) {
    console.error('[ERROR] Missing or unreadable input .crx/.zip file.');
    console.error('Usage: node scripts/translate-cli.js <input.crx|input.zip> [output.xpi] [--force]');
    process.exit(1);
  }

  const t0 = performance.now();
  const raw = fs.readFileSync(inputPath);
  const isCrx = raw.length >= 4 && raw[0] === 0x43 && raw[1] === 0x72 && raw[2] === 0x32 && raw[3] === 0x34;
  const zipBytes = isCrx ? CrxParser.extractZipFromCrx(raw) : new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  const zip = await FastZip.loadAsync(zipBytes, JSZip);

  const idMatch = path.basename(inputPath).match(/([a-p]{32})/i);
  const extId = explicitId || (idMatch ? idMatch[1].toLowerCase() : Translator.sanitizeIdentifier(path.basename(inputPath, path.extname(inputPath))));

  const res = await Translator.translateExtension(zip, extId, { force });
  if (!res.success) {
    console.error(`[FAIL] ${res.error || 'Translation failed'}`);
    if (res.report && Array.isArray(res.report.blockers)) {
      for (const b of res.report.blockers) {
        console.error(`  - ${b.title}: ${b.reason}`);
      }
    }
    process.exit(2);
  }

  const finalOut = outputPath || path.join(path.dirname(inputPath), res.filename);
  fs.mkdirSync(path.dirname(path.resolve(finalOut)), { recursive: true });
  fs.writeFileSync(finalOut, res.output);
  const elapsed = (performance.now() - t0).toFixed(1);
  console.log(`[SUCCESS] Translated "${res.name}" v${res.version} -> ${finalOut} (${res.output.byteLength} bytes in ${elapsed} ms, Gecko ID: ${res.geckoId})`);
}

main().catch((err) => {
  console.error('[ERROR]', err.message || err);
  process.exit(1);
});
