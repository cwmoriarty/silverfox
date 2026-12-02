/**
 * Silverfox End-to-End Conversion, Schema, & Live Firefox Runtime Rubric
 *
 * Evaluates a corpus of Chrome Web Store extensions (default: 1,000 extensions) across 5 stages:
 *   1. CRX Download & PKZip Extraction
 *   2. Silverfox Manifest & Asset Translation (plus force-convert evaluation for blocked items)
 *   3. Mozilla addons-linter Schema & File Integrity Validation
 *   4. Live Firefox AddonManager.installTemporaryAddon() Installation
 *   5. Live Firefox Background Boot, UI Surface DOM Rendering, & Content Script Execution
 *
 * Supports resumable JSONL checkpointing so large 1,000-extension runs can be interrupted and resumed.
 *
 * Usage:
 *   node test/rubric/run-rubric.js [--corpus test/rubric/corpus-1000.json] [--limit 1000]
 *                                  [--workers 6] [--firefox /path/to/firefox]
 *                                  [--checkpoint .rubric-cache/checkpoint.jsonl]
 *                                  [--out test/rubric/results-summary.json]
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const CrxParser = require('../../core/crx-parser.js');
const JSZip = require('../../lib/jszip.min.js');
const Translator = require('../../core/translator.js');
const { validateTranslatedPackage } = require('./schema-validator.js');
const {
  findFirefoxBinary,
  FirefoxRuntimeWorker,
  startLocalContentServer
} = require('./firefox-runtime-harness.js');

function parseArgs(argv) {
  const opts = {
    corpus: path.join(__dirname, 'corpus-1000.json'),
    limit: 1000,
    workers: 6,
    firefox: null,
    noFirefox: false,
    resetCheckpoint: false,
    recheckNonClean: false,
    checkpoint: path.join(__dirname, '..', '..', '.rubric-cache', 'rubric-progress.jsonl'),
    out: path.join(__dirname, 'rubric-1000-summary.json')
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--corpus' && argv[i + 1]) opts.corpus = path.resolve(argv[++i]);
    else if (a === '--limit' && argv[i + 1]) opts.limit = parseInt(argv[++i], 10);
    else if (a === '--workers' && argv[i + 1]) opts.workers = parseInt(argv[++i], 10);
    else if (a === '--firefox' && argv[i + 1]) opts.firefox = path.resolve(argv[++i]);
    else if (a === '--no-firefox') opts.noFirefox = true;
    else if (a === '--reset') opts.resetCheckpoint = true;
    else if (a === '--recheck-nonclean') opts.recheckNonClean = true;
    else if (a === '--checkpoint' && argv[i + 1]) opts.checkpoint = path.resolve(argv[++i]);
    else if (a === '--out' && argv[i + 1]) opts.out = path.resolve(argv[++i]);
  }
  return opts;
}

function pickPrimaryUiPath(tm) {
  if (!tm || typeof tm !== 'object') return null;
  const candidate = (
    tm.action?.default_popup ||
    tm.browser_action?.default_popup ||
    tm.sidebar_action?.default_panel ||
    tm.options_ui?.page ||
    tm.chrome_url_overrides?.newtab ||
    null
  );
  if (!candidate || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(candidate)) return null;
  return candidate;
}

function pickFallbackUiPath(tm, primaryPath) {
  if (!tm || typeof tm !== 'object') return null;
  for (const cand of [
    tm.sidebar_action?.default_panel,
    tm.options_ui?.page,
    tm.chrome_url_overrides?.newtab
  ]) {
    if (cand && cand !== primaryPath && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(cand)) {
      return cand;
    }
  }
  return null;
}

function hasBroadContentScripts(tm) {
  if (!Array.isArray(tm?.content_scripts)) return false;
  return tm.content_scripts.some(cs =>
    Array.isArray(cs.matches) &&
    cs.matches.some(m => m === '<all_urls>' || m.startsWith('*://*') || m.startsWith('http://*') || m.startsWith('http://127.0.0.1'))
  );
}

function withTimeout(promise, ms, label) {
  let timer = null;
  const tp = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`TIMEOUT:${label}`)), ms);
  });
  return Promise.race([promise, tp]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function fetchCrxWithTimeout(id, timeoutMs = 20000) {
  const url = CrxParser.buildCrxDownloadUrl(id);
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await withTimeout((async () => {
        const res = await fetch(url, {
          headers: { 'Accept': 'application/x-chrome-extension,application/octet-stream,*/*' },
          signal: AbortSignal.timeout(timeoutMs)
        });
        if (!res.ok || res.status === 204) throw new Error(`HTTP_${res.status}`);
        const ab = await res.arrayBuffer();
        if (!ab || ab.byteLength === 0) throw new Error('EMPTY_CRX');
        return ab;
      })(), timeoutMs + 2000, `FETCH_${id}`);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

function isRecordFullyClean(r) {
  if (!r || !r.built || !r.schemaClean) return false;
  if (r.fxTested) {
    if (!r.fxInstalled || !r.fxActive || !r.fxBgReady || r.fxBgErrorCount > 0 || r.fxCsErrorCount > 0) return false;
    if (r.uiPath && (!r.fxUiRendered || r.fxUiErrorCount > 0)) return false;
  }
  return true;
}

function loadCheckpointMap(checkpointPath, reset, recheckNonClean = false) {
  const map = new Map();
  const evictedIds = [];
  if (reset && fs.existsSync(checkpointPath)) {
    fs.unlinkSync(checkpointPath);
  }
  if (!fs.existsSync(checkpointPath)) return { map, evictedIds };
  const lines = fs.readFileSync(checkpointPath, 'utf8').split('\n').filter(Boolean);
  for (const line of lines) {
    try {
      const row = JSON.parse(line);
      if (row && row.id && !row.skipReason) {
        map.set(row.id, row);
      }
    } catch (_) {}
  }
  if (recheckNonClean) {
    for (const [id, row] of [...map.entries()]) {
      if (!isRecordFullyClean(row)) {
        map.delete(id);
        evictedIds.push(id);
      }
    }
    fs.writeFileSync(checkpointPath, [...map.values()].map(r => JSON.stringify(r)).join('\n') + (map.size ? '\n' : ''));
    console.log(`[RUBRIC] Evicted ${evictedIds.length} non-clean checkpoint record(s) for re-verification.`);
  }
  return { map, evictedIds };
}

function aggregateSummary(records, firefoxVersion) {
  const total = records.length;
  const defaultBuilt = records.filter(r => r.built && !r.wasForced);
  const blocked = records.filter(r => r.wasForced);

  const schemaCleanDefault = defaultBuilt.filter(r => r.schemaClean);
  const schemaZeroWarnDefault = schemaCleanDefault.filter(r => r.schemaWarnCount === 0);
  const schemaCleanForced = blocked.filter(r => r.schemaClean);

  const fxTestedDefault = defaultBuilt.filter(r => r.fxTested);
  const fxInstalledDefault = fxTestedDefault.filter(r => r.fxInstalled && r.fxActive);
  const fxBgCleanDefault = fxInstalledDefault.filter(r => r.fxBgReady && r.fxBgErrorCount === 0);
  const fxWithUiDefault = fxInstalledDefault.filter(r => r.uiPath);
  const fxUiRenderedDefault = fxWithUiDefault.filter(r => r.fxUiRendered);
  const fxUiZeroErrDefault = fxWithUiDefault.filter(r => r.fxUiRendered && r.fxUiErrorCount === 0);
  const fxCsZeroErrDefault = fxInstalledDefault.filter(r => r.fxCsErrorCount === 0);
  const fxFullyCleanDefault = fxInstalledDefault.filter(
    r => r.fxBgReady && r.fxBgErrorCount === 0 && (r.uiPath ? r.fxUiRendered : true) && r.fxUiErrorCount === 0 && r.fxCsErrorCount === 0
  );

  const fxInstalledForced = blocked.filter(r => r.fxTested && r.fxInstalled && r.fxActive);
  const fxFunctionalForced = fxInstalledForced.filter(
    r => r.fxBgReady && r.fxBgErrorCount === 0 && (r.uiPath ? r.fxUiRendered : true)
  );

  // Tally blocker types and top runtime error patterns
  const blockerCounts = {};
  for (const r of blocked) {
    for (const b of (r.blockers || [])) {
      blockerCounts[b] = (blockerCounts[b] || 0) + 1;
    }
  }

  const schemaErrorCodes = {};
  const installErrors = [];
  const sampleBgErrors = [];
  const sampleUiErrors = [];
  const sampleCsErrors = [];

  for (const r of records) {
    for (const e of (r.schemaErrors || [])) {
      schemaErrorCodes[e.code] = (schemaErrorCodes[e.code] || 0) + 1;
    }
    if (r.fxTested && !r.fxInstalled && installErrors.length < 25) {
      installErrors.push({ id: r.id, name: r.name, error: r.fxInstallError });
    }
    if (!r.wasForced && r.fxBgErrors?.length && sampleBgErrors.length < 30) {
      sampleBgErrors.push({ id: r.id, name: r.name, err: r.fxBgErrors[0] });
    }
    if (!r.wasForced && r.fxUiErrors?.length && sampleUiErrors.length < 30) {
      sampleUiErrors.push({ id: r.id, name: r.name, err: r.fxUiErrors[0] });
    }
    if (!r.wasForced && r.fxCsErrors?.length && sampleCsErrors.length < 30) {
      sampleCsErrors.push({ id: r.id, name: r.name, err: r.fxCsErrors[0] });
    }
  }

  return {
    evaluatedCount: total,
    firefoxVersion: firefoxVersion || null,
    translation: {
      defaultConverted: defaultBuilt.length,
      defaultConvertedPct: +((defaultBuilt.length / Math.max(1, total)) * 100).toFixed(2),
      blockedByFatalApi: blocked.length,
      forceConvertedSuccess: blocked.filter(r => r.built).length,
      translatorCrashes: records.filter(r => r.translatorCrash).length
    },
    schemaValidation: {
      defaultSchemaClean: schemaCleanDefault.length,
      defaultSchemaCleanOfConvertedPct: +((schemaCleanDefault.length / Math.max(1, defaultBuilt.length)) * 100).toFixed(2),
      defaultZeroWarnings: schemaZeroWarnDefault.length,
      forceConvertedSchemaClean: schemaCleanForced.length,
      schemaErrorCodes
    },
    firefoxRuntime: {
      testedCount: fxTestedDefault.length,
      installedAndActive: fxInstalledDefault.length,
      installedOfTestedPct: +((fxInstalledDefault.length / Math.max(1, fxTestedDefault.length)) * 100).toFixed(2),
      backgroundBootClean: fxBgCleanDefault.length,
      backgroundBootCleanPct: +((fxBgCleanDefault.length / Math.max(1, fxInstalledDefault.length)) * 100).toFixed(2),
      uiPagesTested: fxWithUiDefault.length,
      uiRenderedDom: fxUiRenderedDefault.length,
      uiRenderedDomPct: +((fxUiRenderedDefault.length / Math.max(1, fxWithUiDefault.length)) * 100).toFixed(2),
      uiZeroErrors: fxUiZeroErrDefault.length,
      contentScriptZeroErrors: fxCsZeroErrDefault.length,
      contentScriptZeroErrorsPct: +((fxCsZeroErrDefault.length / Math.max(1, fxInstalledDefault.length)) * 100).toFixed(2),
      allLayersErrorFree: fxFullyCleanDefault.length,
      allLayersErrorFreePct: +((fxFullyCleanDefault.length / Math.max(1, fxInstalledDefault.length)) * 100).toFixed(2),
      forcedBlockedInstalled: fxInstalledForced.length,
      forcedBlockedFunctional: fxFunctionalForced.length
    },
    diagnostics: {
      blockerCounts,
      installErrors,
      sampleBgErrors,
      sampleUiErrors,
      sampleCsErrors
    }
  };
}

async function runRubric(opts) {
  if (!fs.existsSync(opts.corpus)) {
    throw new Error(`Corpus file not found: ${opts.corpus}. Run "npm run rubric:discover" first.`);
  }
  const corpusData = JSON.parse(fs.readFileSync(opts.corpus, 'utf8'));
  const candidates = Array.isArray(corpusData) ? corpusData : (corpusData.extensions || []);

  const firefoxBin = opts.noFirefox ? null : findFirefoxBinary(opts.firefox);
  if (!opts.noFirefox && !firefoxBin) {
    console.warn('[RUBRIC] Firefox binary not found; running translation + schema validation only (set FIREFOX_BINARY or --firefox for live runtime checks).');
  }

  fs.mkdirSync(path.dirname(opts.checkpoint), { recursive: true });
  const { map: completedMap, evictedIds } = loadCheckpointMap(opts.checkpoint, opts.resetCheckpoint, opts.recheckNonClean);
  console.log(`[RUBRIC] Loaded ${completedMap.size} checkpointed extensions (target=${opts.limit}).`);

  let contentServer = null;
  const workers = [];
  let firefoxVersion = null;
  const tmpXpiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-rubric-xpis-'));

  try {
    if (firefoxBin) {
      contentServer = await startLocalContentServer();
      const workerCount = Math.max(1, Math.min(opts.workers, opts.limit));
      const basePort = 29400 + Math.floor(Math.random() * 200);
      console.log(`[RUBRIC] Booting ${workerCount} headless Firefox worker(s) using ${firefoxBin}...`);
      await Promise.all(Array.from({ length: workerCount }, async (_, idx) => {
        const w = new FirefoxRuntimeWorker(firefoxBin, basePort + idx, contentServer.url);
        await w.start();
        workers.push(w);
      }));
      firefoxVersion = workers[0]?.firefoxVersion || 'unknown';
      console.log(`[RUBRIC] Firefox ${firefoxVersion} Marionette pool ready (${workers.length} workers).\n`);
    }

    const validRecords = [...completedMap.values()].slice(0, opts.limit);
    const candidateById = new Map(candidates.filter(c => c && c.id).map(c => [c.id, c]));
    const priorityQueue = evictedIds.map(id => candidateById.get(id) || { id, slug: id });
    let prioIndex = 0;
    let candIndex = 0;
    const seenAttempted = new Set(validRecords.map(r => r.id));

    const nextCandidate = () => {
      while (prioIndex < priorityQueue.length) {
        const p = priorityQueue[prioIndex++];
        if (!p || !p.id || seenAttempted.has(p.id)) continue;
        seenAttempted.add(p.id);
        return p;
      }
      while (candIndex < candidates.length) {
        const c = candidates[candIndex++];
        if (!c || !c.id || seenAttempted.has(c.id)) continue;
        seenAttempted.add(c.id);
        return c;
      }
      return null;
    };

    const workerSlotCount = workers.length > 0 ? workers.length : Math.min(8, opts.limit);

    async function processLoop(slotIdx) {
      const fxWorker = workers[slotIdx] || null;
      while (validRecords.length < opts.limit) {
        const cand = nextCandidate();
        if (!cand) break;

        let crxBuf;
        try {
          crxBuf = await fetchCrxWithTimeout(cand.id, 22000);
        } catch (_) {
          // Delisted or transient CDN miss — pull next candidate from reserve pool so we hit exact target N
          continue;
        }

        let zipBytes;
        let zip;
        let rawManifest;
        try {
          zipBytes = CrxParser.extractZipFromCrx(crxBuf);
          zip = await JSZip.loadAsync(zipBytes);
          const mf = zip.file('manifest.json');
          if (!mf) continue;
          rawManifest = JSON.parse(await mf.async('text'));
          // Exclude pure browser themes or legacy ChromeOS apps when assembling an extension corpus
          if (rawManifest.theme) continue;
        } catch (_) {
          continue;
        }

        const xpiPath = path.join(tmpXpiDir, `w${slotIdx}-${cand.id}.xpi`);
        let row;
        try {
          const t0 = performance.now();
          let conv = await Translator.translateExtension(zip, cand.id, { name: cand.slug });
          let wasForced = false;
          const origBlockers = (conv.report?.blockers || []).map(b => b.id);

          if (!conv.success && !conv.compatible) {
            wasForced = true;
            const freshZip = await JSZip.loadAsync(zipBytes);
            conv = await Translator.translateExtension(freshZip, cand.id, { name: cand.slug, force: true });
          }
          const transMs = Math.round(performance.now() - t0);

          let schemaRes = { missingFiles: [], schemaErrors: [], schemaWarnings: [], schemaClean: false };
          let fxRes = null;

          if (conv.success) {
            const outZip = await JSZip.loadAsync(conv.output);
            schemaRes = await validateTranslatedPackage(conv.translatedManifest, outZip);

            if (fxWorker) {
              fs.writeFileSync(xpiPath, Buffer.from(conv.output));
              const tm = conv.translatedManifest;
              const uiPath = pickPrimaryUiPath(tm);
              const fbUiPath = pickFallbackUiPath(tm, uiPath);
              const broadCs = hasBroadContentScripts(tm);
              try {
                fxRes = await withTimeout(fxWorker.testXpi(xpiPath, uiPath, broadCs, fbUiPath), 22000, `FX_${cand.id}`);
              } catch (_) {
                await fxWorker.start();
                try {
                  fxRes = await withTimeout(fxWorker.testXpi(xpiPath, uiPath, broadCs, fbUiPath), 22000, `FX_RETRY_${cand.id}`);
                } catch (retryErr) {
                  fxRes = { installed: false, installError: `WORKER_TIMEOUT: ${retryErr.message}` };
                }
              }
            }
          }

          const uiPath = conv.success ? pickPrimaryUiPath(conv.translatedManifest) : null;
          const domRendered = Boolean(
            fxRes?.uiInspection &&
            !fxRes.uiInspection.inspectError &&
            (fxRes.uiInspection.elemCount > 0 || fxRes.uiInspection.textLen > 0 || fxRes.uiInspection.interactiveCount > 0)
          );
          const cleanSelfClosed = Boolean(fxRes?.uiSelfClosed && (fxRes?.uiErrors?.length || 0) === 0);
          const fxUiRendered = !uiPath || !fxRes ? null : (domRendered || cleanSelfClosed);

          row = {
            id: cand.id,
            name: conv.name || rawManifest.name || cand.slug,
            query: cand.query || '',
            mv: rawManifest.manifest_version || 2,
            version: conv.version || rawManifest.version || '1.0',
            sizeMB: +(crxBuf.byteLength / 1048576).toFixed(2),
            transMs,
            built: Boolean(conv.success),
            wasForced,
            blockers: origBlockers,
            warningCount: (conv.report?.warnings || []).length,
            schemaClean: schemaRes.schemaClean,
            missingFiles: schemaRes.missingFiles,
            schemaErrors: schemaRes.schemaErrors,
            schemaWarnCount: schemaRes.schemaWarnings.length,
            uiPath,
            fxTested: Boolean(fxRes),
            fxInstalled: Boolean(fxRes?.installed),
            fxInstallError: fxRes?.installError || null,
            fxActive: Boolean(fxRes?.isActive),
            fxBgReady: Boolean(fxRes?.bgReady),
            fxOnboardingTabs: fxRes?.onboardingTabsOpened || 0,
            fxBgErrorCount: fxRes?.bgErrors?.length || 0,
            fxBgErrors: (fxRes?.bgErrors || []).slice(0, 3),
            fxUiRendered,
            fxUiSelfClosed: Boolean(fxRes?.uiSelfClosed),
            fxUiElemCount: fxRes?.uiInspection?.elemCount ?? null,
            fxUiShimLoaded: fxRes?.uiInspection?.shimLoaded ?? null,
            fxUiErrorCount: fxRes?.uiErrors?.length || 0,
            fxUiErrors: (fxRes?.uiErrors || []).slice(0, 3),
            fxCsErrorCount: fxRes?.csErrors?.length || 0,
            fxCsErrors: (fxRes?.csErrors || []).slice(0, 3)
          };
        } catch (crashErr) {
          row = {
            id: cand.id,
            name: cand.slug,
            mv: rawManifest?.manifest_version || 2,
            built: false,
            translatorCrash: crashErr.message
          };
        } finally {
          try { fs.unlinkSync(xpiPath); } catch (_) {}
        }

        if (validRecords.length >= opts.limit) break;
        validRecords.push(row);
        fs.appendFileSync(opts.checkpoint, `${JSON.stringify(row)}\n`);

        const nStr = String(validRecords.length).padStart(4, '0');
        const statusStr = row.translatorCrash
          ? `CRASH(${row.translatorCrash})`
          : !row.fxTested
            ? (row.schemaClean ? 'SCHEMA_OK' : 'SCHEMA_ERR')
            : !row.fxInstalled
              ? `FX_INSTALL_FAIL(${row.fxInstallError})`
              : `FX_OK${row.wasForced ? '[FORCED]' : ''} bgErr=${row.fxBgErrorCount} ui=${row.uiPath ? (row.fxUiRendered ? `OK(${row.fxUiElemCount}el,err=${row.fxUiErrorCount})` : 'EMPTY') : '-'} csErr=${row.fxCsErrorCount}`;

        if (validRecords.length <= 15 || validRecords.length % 25 === 0 || !row.schemaClean || (row.fxTested && !row.fxInstalled)) {
          console.log(`[${nStr}/${opts.limit}] ${String(row.name).slice(0, 30).padEnd(30)} | ${String(row.sizeMB || 0).padStart(5)}MB | ${statusStr}`);
        }
      }
    }

    await Promise.all(Array.from({ length: workerSlotCount }, (_, idx) => processLoop(idx)));

    const finalRecords = validRecords.slice(0, opts.limit);
    const summary = aggregateSummary(finalRecords, firefoxVersion);

    fs.mkdirSync(path.dirname(opts.out), { recursive: true });
    fs.writeFileSync(opts.out, JSON.stringify({
      generatedAt: new Date().toISOString(),
      summary
    }, null, 2));

    const fullDetailsPath = path.join(path.dirname(opts.checkpoint), 'rubric-1000-full-records.json');
    fs.writeFileSync(fullDetailsPath, JSON.stringify({
      generatedAt: new Date().toISOString(),
      summary,
      records: finalRecords
    }, null, 2));

    console.log('\n=== SILVERFOX RUBRIC SUMMARY ===');
    console.log(JSON.stringify(summary, null, 2));
    return { summary, records: finalRecords };
  } finally {
    for (const w of workers) {
      await w.stop();
    }
    if (contentServer) {
      contentServer.server.close();
    }
    try { fs.rmSync(tmpXpiDir, { recursive: true, force: true }); } catch (_) {}
  }
}

if (require.main === module) {
  const opts = parseArgs(process.argv);
  runRubric(opts).catch((err) => {
    console.error('[RUBRIC] Fatal error:', err);
    process.exit(1);
  });
}

module.exports = { runRubric, aggregateSummary };
