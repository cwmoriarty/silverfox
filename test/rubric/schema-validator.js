/**
 * Mozilla Add-ons Linter & Archive File Integrity Validator
 *
 * Validates translated Firefox WebExtension archives (.xpi / JSZip) for:
 *   1. Referential integrity of background scripts, content scripts, and UI HTML files
 *   2. Strict Firefox manifest & _locales/<lang>/messages.json schema compliance via addons-linter
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const JSZip = require('../../lib/jszip.min.js');
const addonsLinter = require('addons-linter');

let lintQueue = Promise.resolve();

function stripQueryAndHash(p) {
  return String(p || '').split(/[?#]/)[0];
}

function checkMissingManifestFiles(translatedManifest, zip) {
  const files = new Set(Object.keys(zip.files));
  const missing = [];
  const tm = translatedManifest || {};

  for (const s of (tm.background?.scripts || [])) {
    const clean = stripQueryAndHash(s);
    if (clean && !files.has(clean)) missing.push(`bg:${s}`);
  }
  for (const cs of (tm.content_scripts || [])) {
    for (const s of (cs.js || [])) {
      const clean = stripQueryAndHash(s);
      if (clean && !files.has(clean)) missing.push(`cs.js:${s}`);
    }
    for (const c of (cs.css || [])) {
      const clean = stripQueryAndHash(c);
      if (clean && !files.has(clean)) missing.push(`cs.css:${c}`);
    }
  }
  for (const uiField of [
    tm.action?.default_popup,
    tm.browser_action?.default_popup,
    tm.sidebar_action?.default_panel,
    tm.options_ui?.page,
    tm.chrome_url_overrides?.newtab
  ]) {
    if (typeof uiField === 'string' && uiField && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(uiField)) {
      const cleanUi = stripQueryAndHash(uiField).replace(/^(?:\.\/|\/)+/, '');
      if (cleanUi && !files.has(cleanUi)) {
        missing.push(`ui:${uiField}`);
      }
    }
  }
  return missing;
}

async function runAddonsLinterOnce(translatedZip) {
  const skel = new JSZip();
  for (const [name, entry] of Object.entries(translatedZip.files)) {
    if (entry.dir) continue;
    if (name === 'manifest.json' || /^_locales\/[^/]+\/messages\.json$/i.test(name)) {
      skel.file(name, await entry.async('uint8array'));
    }
  }

  const tmpFile = path.join(
    os.tmpdir(),
    `sf-lint-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.xpi`
  );
  fs.writeFileSync(tmpFile, await skel.generateAsync({ type: 'nodebuffer' }));

  try {
    const linter = addonsLinter.createInstance({
      config: {
        _: [tmpFile],
        logLevel: 'fatal',
        stack: false,
        pretty: false,
        warningsAsErrors: false,
        metadata: false,
        output: 'none',
        boring: true,
        selfHosted: false,
        minManifestVersion: 2,
        maxManifestVersion: 3,
        shouldScanFile: (f) => f === 'manifest.json' || /^_locales\/[^/]+\/messages\.json$/i.test(f)
      },
      runAsBinary: false
    });
    await linter.run();

    const IGNORE_CODES = new Set([
      'MANIFEST_BACKGROUND_FILE_NOT_FOUND',
      'MANIFEST_CONTENT_SCRIPT_FILE_NOT_FOUND',
      'MANIFEST_ICON_NOT_FOUND',
      'ICON_NOT_FOUND'
    ]);

    return {
      errors: (linter.output.errors || [])
        .filter(e => !IGNORE_CODES.has(e.code))
        .map(e => ({ code: e.code, message: e.message, file: e.file, dataPath: e.dataPath })),
      warnings: (linter.output.warnings || [])
        .filter(w => !IGNORE_CODES.has(w.code) && w.code !== 'KEY_FIREFOX_ANDROID_UNSUPPORTED_BY_MIN_VERSION')
        .map(w => ({ code: w.code, message: w.message, file: w.file, dataPath: w.dataPath }))
    };
  } finally {
    try { fs.unlinkSync(tmpFile); } catch (_) {}
  }
}

/**
 * Serializes addons-linter runs across concurrent workers so yauzl never deadlocks.
 */
function validateTranslatedPackage(translatedManifest, translatedZip) {
  const missingFiles = checkMissingManifestFiles(translatedManifest, translatedZip);
  const next = lintQueue.then(() => runAddonsLinterOnce(translatedZip));
  lintQueue = next.catch(() => {});
  return next.then((lint) => ({
    missingFiles,
    schemaErrors: lint.errors,
    schemaWarnings: lint.warnings,
    schemaClean: missingFiles.length === 0 && lint.errors.length === 0
  }));
}

module.exports = {
  checkMissingManifestFiles,
  validateTranslatedPackage
};
