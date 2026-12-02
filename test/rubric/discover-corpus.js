/**
 * Chrome Web Store Corpus Discovery Tool
 *
 * Harvests active Chrome extensions (excluding themes) across ~150 search verticals
 * on chromewebstore.google.com, verifies that Google's CRX update endpoint serves a
 * non-empty package (<80 MB by default), and writes a reproducible JSON corpus manifest.
 *
 * Usage:
 *   node test/rubric/discover-corpus.js [--count 1000] [--out test/rubric/corpus-1000.json] [--seed <file.json>]
 */

'use strict';

const fs = require('fs');
const path = require('path');
const CrxParser = require('../../core/crx-parser.js');

const SEARCH_QUERIES = [
  // Adblockers, Privacy & Security
  'ublock origin lite', 'adblock', 'adblock plus', 'adguard', 'ghostery', 'privacy badger',
  'duckduckgo', 'clearurls', 'decentraleyes', 'malwarebytes', 'noscript', 'cookie auto delete',
  'privacy possum', 'disconnect', 'https everywhere', 'webrtc leak prevent', 'canvas blocker',
  'fingerprint defender', 'anti tracker', 'phishing detector',
  // Password Managers, Auth & VPN
  'bitwarden', '1password', 'dashlane', 'lastpass', 'nordpass', 'proton pass', 'keeper password',
  'roboform', 'enpass', 'authenticator', 'two factor auth', 'passkey', 'windscribe', 'proton vpn',
  'surfshark', 'nordvpn', 'cyberghost', 'hola vpn', 'browsec vpn', 'zenmate', 'foxyproxy', 'proxy switcher',
  // AI Assistants, Writing & Translation
  'chatgpt', 'claude', 'perplexity', 'sider ai', 'monica ai', 'harpa ai', 'merlin ai', 'maxai',
  'liner ai', 'glasp', 'compose ai', 'magical text expander', 'bardeen', 'grammarly', 'languagetool',
  'quillbot', 'wordtune', 'prowritingaid', 'hemingway', 'ginger grammar', 'google translate',
  'deepl', 'immersive translate', 'mate translate', 'reverso', 'transover', 'toucan language',
  // Google Workspace, Email & CRM
  'google docs offline', 'save to google drive', 'google keep', 'google scholar', 'google dictionary',
  'google input tools', 'tag assistant', 'chrome remote desktop', 'office editing docs sheets',
  'gmail', 'mailtrack', 'gmass', 'streak crm', 'boomerang gmail', 'mixmax', 'checker plus gmail',
  'checker plus calendar', 'right inbox', 'cloudhq gmail', 'hubspot sales', 'salesforce', 'pipedrive',
  'zoho crm', 'apollo io', 'lusha', 'saleshandy', 'hunter email', 'rocketreach', 'snov io', 'kaspr',
  // Developer Tools, API, & Design
  'react developer tools', 'vue devtools', 'redux devtools', 'angular devtools', 'svelte devtools',
  'lighthouse', 'wappalyzer', 'builtwith', 'whatruns', 'octotree', 'refined github', 'gitlab',
  'json viewer', 'json formatter', 'postman', 'talend api', 'hoppscotch', 'swagger', 'graphql',
  'requestly', 'modheader', 'header editor', 'cors unblock', 'cookie editor', 'editthiscookie',
  'storage explorer', 'xpath helper', 'css selector', 'web developer', 'visbug', 'css peeper',
  'tailwind', 'colorzilla', 'eye dropper', 'whatfont', 'font finder', 'measure page', 'ruler',
  'responsive viewer', 'mobile simulator', 'user agent switcher', 'axe devtools', 'wave accessibility',
  'lighthouse accessibility', 'console log', 'webhook', 'regex tester', 'base64', 'jwt debugger',
  // Productivity, Notes, Bookmarks & Clips
  'notion web clipper', 'obsidian clipper', 'logseq', 'roam', 'evernote web clipper', 'onenote clipper',
  'raindrop io', 'pocket', 'instapaper', 'omnivore', 'pinboard', 'papaly', 'toby tab', 'workona',
  'onetab', 'session buddy', 'tab session manager', 'tab manager plus', 'tab wrangler', 'tab suspender',
  'auto tab discard', 'tree style tab', 'vertical tabs', 'sidebery', 'tab groups', 'duplicate tabs',
  'momentum', 'infinity new tab', 'bonjourr', 'tabliss', 'todoist', 'ticktick', 'clickup', 'asana',
  'trello', 'linear', 'jira', 'pomodoro', 'marinara timer', 'stayfocusd', 'leechblock', 'blocksite',
  'forest focus', 'rescuetime', 'clockify', 'toggl track', 'harvest time',
  // Screen Capture, Recording, Meetings & SOPs
  'gofullpage', 'awesome screenshot', 'fireshot', 'nimbus screenshot', 'lightshot', 'gyazo',
  'loom', 'screencastify', 'vidyard', 'drift video', 'berrycast', 'jam dev', 'bugherd', 'marker io',
  'scribe how', 'tango workflow', 'iorad', 'guidde', 'tactiq', 'fireflies ai', 'otter ai', 'tldv',
  'fathom notes', 'grain', 'zoom scheduler', 'google meet', 'webex',
  // Shopping, Deals, Finance & Crypto
  'paypal honey', 'rakuten', 'capital one shopping', 'keepa', 'camelizer', 'coupert', 'retailmenot',
  'ibotta', 'topcashback', 'fakespot', 'reviewmeta', 'aliexpress', 'amazon assistant', 'ebay',
  'shopify', 'dsers', 'oberlo', 'jungle scout', 'helium 10', 'metamask', 'phantom wallet',
  'rabby wallet', 'coinbase wallet', 'trust wallet', 'keplr', 'unisat', 'leather wallet',
  'tradingview', 'yahoo finance', 'currency converter',
  // Media, Video, Audio, Reading & Userscripts
  'sponsorblock', 'return youtube dislike', 'enhancer for youtube', 'unhook youtube', 'dearrow',
  'vidiq', 'tubebuddy', 'video speed controller', 'global speed', 'picture in picture',
  'volume master', 'volume booster', 'audio equalizer', 'transpose pitch', 'shazam',
  'twitch', 'betterttv', '7tv', 'frankankerfacez', 'reddit enhancement suite', 'old reddit',
  'shinigami eyes', 'control panel for twitter', 'tampermonkey', 'violentmonkey', 'stylus',
  'dark reader', 'midnight lizard', 'mercury reader', 'postlight reader', 'just read',
  'read aloud', 'speechify', 'natural reader', 'voice in', 'bionic reading', 'opendyslexic',
  'epub reader', 'pdf viewer', 'kami pdf', 'smallpdf', 'adobe acrobat', 'ilovepdf',
  // Research, Citations, Utilities & Misc
  'zotero', 'mendeley', 'endnote', 'mybib', 'citethisforme', 'scite', 'unpaywall', 'connected papers',
  'scholarcy', 'paperpile', 'arxiv', 'wikipedia', 'wayback machine', 'archive page', 'singlefile',
  'save page we', 'print friendly', 'qr code', 'short url', 'bitly', 'clipboard history',
  'copyfish ocr', 'project naptha', 'image downloader', 'svg export', 'webp converter',
  'exif viewer', 'download manager', 'chrono download', 'clear cache', 'history cleaner',
  'auto refresh', 'scroll to top', 'smoothscroll', 'vimium', 'surfingkeys', 'crxmouse',
  'custom cursor', 'emoji keyboard', 'weather', 'world clock', 'calculator', 'rss feed reader',
  'feedly', 'inoreader'
];

function parseArgs(argv) {
  const opts = {
    count: 1000,
    maxSizeMB: 80,
    out: path.join(__dirname, 'corpus-1000.json'),
    seeds: []
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--count' && argv[i + 1]) opts.count = parseInt(argv[++i], 10);
    else if (a === '--max-mb' && argv[i + 1]) opts.maxSizeMB = parseFloat(argv[++i]);
    else if (a === '--out' && argv[i + 1]) opts.out = path.resolve(argv[++i]);
    else if (a === '--seed' && argv[i + 1]) opts.seeds.push(path.resolve(argv[++i]));
  }
  return opts;
}

function loadSeedCandidates(seedPaths) {
  const map = new Map();
  for (const p of seedPaths) {
    if (!fs.existsSync(p)) continue;
    try {
      const data = JSON.parse(fs.readFileSync(p, 'utf8'));
      const arrays = [];
      if (Array.isArray(data)) arrays.push(data);
      if (Array.isArray(data.results)) arrays.push(data.results);
      if (Array.isArray(data.chromeOnly)) arrays.push(data.chromeOnly);
      if (Array.isArray(data.crossBrowser)) arrays.push(data.crossBrowser);
      for (const arr of arrays) {
        for (const item of arr) {
          if (item && typeof item.id === 'string' && /^[a-p]{32}$/i.test(item.id)) {
            const id = item.id.toLowerCase();
            if (!map.has(id)) {
              map.set(id, {
                id,
                slug: item.slug || item.label || item.name || id,
                query: item.category || item.query || 'seed'
              });
            }
          }
        }
      }
    } catch (_) {}
  }
  return map;
}

async function crawlCwsQueries(existingMap, targetRawCount) {
  const seen = new Map(existingMap);
  const CONCURRENCY = 12;

  for (let i = 0; i < SEARCH_QUERIES.length && seen.size < targetRawCount; i += CONCURRENCY) {
    const slice = SEARCH_QUERIES.slice(i, i + CONCURRENCY);
    await Promise.all(slice.map(async (q) => {
      try {
        const res = await fetch(`https://chromewebstore.google.com/search/${encodeURIComponent(q)}`, {
          headers: { 'Accept-Language': 'en-US,en;q=0.9' },
          signal: AbortSignal.timeout(12000)
        });
        if (!res.ok) return;
        const html = await res.text();
        const re = /\/detail\/([^/"?#<>]+)\/([a-p]{32})/g;
        let perQuery = 0;
        for (const m of html.matchAll(re)) {
          const slug = decodeURIComponent(m[1]);
          const id = m[2].toLowerCase();
          if (/(?:^|-)(?:theme|themes|wallpaper|wallpapers)(?:-|$)/i.test(slug)) continue;
          if (!seen.has(id)) {
            seen.set(id, { id, slug, query: q });
          }
          if (++perQuery >= 24) break;
        }
      } catch (_) {}
    }));
    process.stdout.write(`\r[DISCOVER] Crawled ${Math.min(i + CONCURRENCY, SEARCH_QUERIES.length)}/${SEARCH_QUERIES.length} queries -> ${seen.size} unique candidate IDs`);
  }
  process.stdout.write('\n');
  return [...seen.values()];
}

async function probeCrxRedirect(id, maxBytes) {
  try {
    const url = CrxParser.buildCrxDownloadUrl(id);
    const res = await fetch(url, {
      method: 'HEAD',
      redirect: 'manual',
      signal: AbortSignal.timeout(8000)
    });
    const loc = res.headers.get('location') || '';
    if (!loc || res.status === 204 || res.status >= 400) return null;

    // Optionally check CDN HEAD for Content-Length so >80MB game bundles don't stall batch runs
    const cdnHead = await fetch(loc, {
      method: 'HEAD',
      signal: AbortSignal.timeout(8000)
    });
    if (!cdnHead.ok) return null;
    const len = parseInt(cdnHead.headers.get('content-length') || '0', 10);
    if (len > 0 && len > maxBytes) return null;
    return { byteLength: len };
  } catch (_) {
    return null;
  }
}

async function discoverCorpus(options = {}) {
  const count = options.count || 1000;
  const maxBytes = (options.maxSizeMB || 80) * 1024 * 1024;
  const seedMap = loadSeedCandidates(options.seeds || []);
  console.log(`[DISCOVER] Loaded ${seedMap.size} seed extension IDs.`);

  // Crawl extra margin (~1.5x) to account for delisted/oversized/theme items
  const rawCandidates = await crawlCwsQueries(seedMap, Math.ceil(count * 1.55));
  console.log(`[DISCOVER] Probing CRX availability for up to ${rawCandidates.length} candidates (target=${count})...`);

  const verified = [];
  const BATCH = 20;
  for (let i = 0; i < rawCandidates.length && verified.length < count + 60; i += BATCH) {
    const slice = rawCandidates.slice(i, i + BATCH);
    const settled = await Promise.all(slice.map(async (cand) => {
      const probe = await probeCrxRedirect(cand.id, maxBytes);
      return probe ? { ...cand, approxBytes: probe.byteLength } : null;
    }));
    for (const item of settled) {
      if (item && verified.length < count + 60) {
        verified.push(item);
      }
    }
    process.stdout.write(`\r[DISCOVER] Verified ${verified.length} downloadable CRX packages (checked ${Math.min(i + BATCH, rawCandidates.length)}/${rawCandidates.length})`);
  }
  process.stdout.write('\n');

  const payload = {
    generatedAt: new Date().toISOString(),
    targetCount: count,
    candidateCount: verified.length,
    extensions: verified
  };

  if (options.out) {
    fs.mkdirSync(path.dirname(options.out), { recursive: true });
    fs.writeFileSync(options.out, JSON.stringify(payload, null, 2));
    console.log(`[DISCOVER] Saved ${verified.length} verified extension candidates to ${options.out}`);
  }
  return payload;
}

if (require.main === module) {
  const opts = parseArgs(process.argv);
  discoverCorpus(opts).catch((err) => {
    console.error('[DISCOVER] Fatal error:', err);
    process.exit(1);
  });
}

module.exports = { discoverCorpus };
