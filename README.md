# Silverfox

Install Google Chrome and Microsoft Edge extensions directly in Mozilla Firefox. Silverfox runs locally in your browser with zero external servers and zero telemetry.

[![Website](https://img.shields.io/badge/Website-silverfox.cwmoriarty.com-2d6a4f.svg)](https://silverfox.cwmoriarty.com/)
[![Test Suite](https://img.shields.io/badge/tests-45%20passed-brightgreen.svg)](test/test-all.js)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Firefox WebExtension](https://img.shields.io/badge/Firefox-MV3%20Compatible-orange.svg)](manifest.json)
[![Workarounds Catalog](https://img.shields.io/badge/workarounds-41%20documented-red.svg)](docs/WORKAROUNDS.md)

- **Homepage & Interactive Preview:** [silverfox.cwmoriarty.com](https://silverfox.cwmoriarty.com/)
- **Step-by-Step User Guide:** [docs/USER_GUIDE.md](docs/USER_GUIDE.md)
- **Translation Workarounds Catalog (41 documented fixes):** [docs/WORKAROUNDS.md](docs/WORKAROUNDS.md)

---

## Quick Start (3 Steps)

1. **Download Silverfox:** Grab `silverfox-*.xpi` from [silverfox.cwmoriarty.com](https://silverfox.cwmoriarty.com/) or [GitHub Releases](https://github.com/cwmoriarty/silverfox/releases/latest).
2. **Load it in Firefox:**
   - **Standard Firefox:** Open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on...**, and select the downloaded `.xpi` file.
   - **Firefox Developer Edition, Nightly, LibreWolf, or Waterfox (permanent):** Set `xpinstall.signatures.required` to `false` in `about:config`, then drag the `.xpi` file onto any Firefox window.
3. **Install Chrome or Edge extensions:** Visit any extension on the [Chrome Web Store](https://chromewebstore.google.com/) or [Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons) and click the green **Add to Firefox** button.

Silverfox translates the extension locally, saves the `.xpi` to Downloads, and opens the **Add-on Loader** tab with one-click copy and loading instructions.

---

## Ways to Load Converted Extensions

| Mode | Browser | Survives Restart | Setup |
| --- | --- | --- | --- |
| **Temporary Add-on** | Standard Firefox | Until restart | Copy `about:debugging#/runtime/this-firefox` from the Loader tab |
| **Instant JIT Preview** | Standard Firefox | Yes (inside Silverfox) | None — runs content scripts and previews static UI (load `.xpi` for popup JS) |
| **Unlisted AMO Signing** | Standard Firefox | Yes | Save a free Mozilla API key once inside the Add-on Loader tab |
| **One-Click Profile Install** | Dev Edition / Nightly / LibreWolf / Waterfox | Yes | Run `./scripts/install-native-host.sh` once and enable in popup |

---

## Verified Compatibility (1,000-Extension Study)

Tested against 1,000 active Manifest V3 Chrome Web Store extensions in headless Firefox 161.0:

- **97.5% (`975 / 1,000`)** converted out of the box with zero crashes (`78 ms` median translation time).
- **100% (`975 / 975`)** passed Mozilla `addons-linter`, installed cleanly in Gecko `AddonManager`, and booted their background and content scripts.
- **2.5% (`25 / 1,000`)** flagged cleanly for Chrome-only APIs (`chrome.tabCapture`, `chrome.debugger`) with an optional **Convert anyway** override.

---

## Core Capabilities

- **Chrome Web Store and Microsoft Edge Add-ons support:** Replaces disabled store buttons, hides "Switch to Chrome/Edge" prompts, links to official Mozilla Add-ons equivalents when available, and supports right-click link conversion and local `.crx`/`.zip` drag-and-drop.
- **Manifest V3 translation and runtime shims:** Converts `background.service_worker` (classic and ES module) to Firefox background scripts, injects Gecko IDs and WebAssembly CSP, sanitizes Declarative Net Request rulesets, bridges `chrome.sidePanel`, `chrome.offscreen`, `chrome.identity.getAuthToken`, `externally_connectable`, and `chrome.tts`, and normalizes Chrome-only API parameters.
- **Sandboxed JIT host:** Previews localized extension UI inside an opaque `sandbox="allow-scripts allow-forms"` iframe and runs content scripts/styles via `browser.userScripts` and `browser.scripting.insertCSS`.
- **Automatic update checks:** Checks installed history against Chrome and Edge store endpoints every 12 hours.
- **Local-only privacy:** Zero external analytics or proxy servers; `data_collection_permissions.required: ["none"]`.

---

## Developer Reference

### Testing and Linting

```bash
# Unit and integration suite
npm test

# Mozilla WebExtension linter (0 errors, 0 warnings)
npx web-ext lint

# Live headless Firefox installation and JIT e2e test
npm run test:e2e

# Live Chrome Web Store download test
npm run test:live
```

### 1,000-Extension Firefox Rubric

```bash
# Refresh candidate corpus (optional)
npm run rubric:discover

# Run resumable 5-stage rubric in headless Firefox
npm run rubric -- --limit 1000 --workers 6
```

### Building and Self-Signing

```bash
# Build dist/silverfox-*.xpi
npm run build

# Build AMO reviewer source bundle (dist/silverfox-*-amo-source.zip)
npm run build:amo
```

To self-sign an unlisted `.xpi` for permanent installation in standard Firefox (see [docs/AMO_SUBMISSION.md](docs/AMO_SUBMISSION.md)):

```bash
export AMO_JWT_ISSUER="your_api_issuer_key"
export AMO_JWT_SECRET="your_api_secret"
npm run sign
```

### Project Layout

```text
silverfox/
├── manifest.json                 # Firefox Manifest V3 extension manifest
├── background.js                 # CRX fetch, translation orchestration, JIT, native host, updates
├── content.js / content.css      # Chrome & Edge Web Store button injector and progress panel
├── core/                         # CRX parser, compatibility scanner, translator, shims, JIT host
├── popup/                        # Toolbar popup UI (manual convert, JIT list, updates)
├── loader/                       # Add-on Loader tab (instructions, local drop zone, AMO signing)
├── jit/                          # Sandboxed JIT surface viewer (jit-runner + jit-frame)
├── site/                         # GitHub Pages homepage (silverfox.cwmoriarty.com)
├── scripts/                      # Profile installer, native messaging host, packaging, AMO signing
├── docs/                         # User guide, AMO submission guide, 41-bug workarounds catalog
└── test/                         # Unit tests, headless Firefox e2e tests, 1,000-extension rubric
```

---

## License

MIT License. Copyright (c) 2026 cwmoriarty.
