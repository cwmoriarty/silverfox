/**
 * Silverfox Mozilla AMO Source Archive Builder
 * Packages a clean, reproducible source .zip for Mozilla Add-ons (AMO) review
 * alongside the built extension archive.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const JSZip = require('../lib/jszip.min.js');

const rootDir = path.resolve(__dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, 'manifest.json'), 'utf8'));
const version = manifest.version || '1.0.0';
const distDir = path.join(rootDir, 'dist');

const EXCLUDED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'site',
  'web-ext-artifacts',
  '.rubric-cache',
  '.agents',
  '__pycache__'
]);

const EXCLUDED_FILES = new Set([
  '.DS_Store',
  'Thumbs.db'
]);

function walkFiles(dir, relBase = '') {
  const results = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (EXCLUDED_FILES.has(ent.name) || /\.(?:pyc|pyo)$/i.test(ent.name)) continue;
    const full = path.join(dir, ent.name);
    const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
    if (ent.isDirectory()) {
      if (EXCLUDED_DIRS.has(ent.name)) continue;
      results.push(...walkFiles(full, rel));
    } else if (ent.isFile()) {
      results.push({ full, rel });
    }
  }
  return results;
}

async function buildAmoSourceZip() {
  fs.mkdirSync(distDir, { recursive: true });
  const zip = new JSZip();
  const files = walkFiles(rootDir);

  for (const f of files) {
    zip.file(f.rel, fs.readFileSync(f.full), {
      compression: 'DEFLATE',
      compressionOptions: { level: 6 }
    });
  }

  const outName = `silverfox-${version}-amo-source.zip`;
  const outPath = path.join(distDir, outName);
  const buf = await zip.generateAsync({ type: 'nodebuffer' });
  fs.writeFileSync(outPath, buf);
  console.log(`[SUCCESS] Packaged AMO reviewer source archive: dist/${outName} (${buf.length} bytes, ${files.length} files)`);
}

buildAmoSourceZip().catch((err) => {
  console.error('[ERROR] Failed to package AMO source archive:', err);
  process.exit(1);
});
