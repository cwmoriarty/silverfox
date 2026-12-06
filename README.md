# Silverfox: Chrome to Firefox Extension Bridge

> Install Google Chrome and Microsoft Edge extensions directly in Mozilla Firefox with real-time compatibility checks, automated Manifest V3 translation, instant JIT virtual execution, and one-click profile installation.

[![Website](https://img.shields.io/badge/Website-silverfox.cwmoriarty.com-2d6a4f.svg)](https://silverfox.cwmoriarty.com/)
[![Test Suite](https://img.shields.io/badge/tests-43%20passed-brightgreen.svg)](test/test-all.js)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Firefox WebExtension](https://img.shields.io/badge/Firefox-MV3%20Compatible-orange.svg)](manifest.json)
[![Workarounds Catalog](https://img.shields.io/badge/workarounds-41%20documented-red.svg)](docs/WORKAROUNDS.md)

**Live Homepage & Interactive Preview:** [https://silverfox.cwmoriarty.com/](https://silverfox.cwmoriarty.com/)

---

## Overview

When Firefox users browse the Google Chrome Web Store (`chromewebstore.google.com`), they are met with a disabled button that states **"Available on Chrome"** or **"Add to Chrome"**.

**Silverfox** changes that. Running inside Firefox, Silverfox:
1. **Replaces the disabled button** with an active, solid red **"Add to Firefox"** action button.
2. **Downloads and streams the raw CRX3 package** directly from Google's update infrastructure with live progress.
3. **Executes a real-time Compatibility Engine** on the extension's manifest and JavaScript source code:
   - **Compatible Extensions**: Translates Manifest V3 specifications (converting `background.service_worker` to Firefox background scripts, injecting Gecko IDs, stripping rejected Chrome-only keys, injecting runtime shims, sanitizing DeclarativeNetRequest rules, configuring WebAssembly CSP) and packages an installable `.xpi` file.
   - **Incompatible Extensions**: Automatically grays out the button with an alert indicator (**"Add to Firefox [Incompatible]"**). Clicking it opens an interactive **Diagnostic Modal** detailing the exact APIs and platform constraints preventing translation (e.g., `chrome.offscreen`, `chrome.sidePanel`, `chrome.tabGroups`).
4. **Coordinates Add-on Loading**: Automatically opens a dedicated Add-on Loader tab upon package completion displaying package details, a one-click copy button for `about:debugging#/runtime/this-firefox`, drag-and-drop guidance, and permanent profile install commands.

---

## Key Features

* **Chrome Web Store & Microsoft Edge Add-ons Support**: Injects **Add to Firefox** on both `chromewebstore.google.com` and `microsoftedge.microsoft.com/addons`, with automatic Chrome-to-Edge CRX fallback when pasting bare 32-character extension IDs.
* **Just-in-Time (JIT) Virtual Extension Host**: Runs extension popups, sidebars, options pages, content stylesheets, and content scripts directly inside Silverfox (`jit/jit-runner.html`) using a sandboxed `<iframe srcdoc>` and scoped `postMessage` storage/tabs RPC — zero `.xpi` signing or browser restarts required.
* **One-Click `nativeMessaging` Profile Installer**: Optional local stdio host (`./scripts/install-native-host.sh`) writes converted `.xpi` packages directly into Firefox Developer Edition, Nightly, LibreWolf, or Waterfox `extensions/` folders without visiting `about:debugging`.
* **Persistent Port & Keepalive Architecture**: Uses `browser.runtime.connect` long-lived ports with an active keepalive loop to prevent Firefox MV3 background event pages from hitting the 30-second idle termination limit during large downloads (e.g. 60MB+ game packages).
* **Chunked Streaming CRX Downloader**: Pure JavaScript extractor that streams chunks via `ReadableStreamDefaultReader` to report accurate byte counts and download percentages.
* **Deep DeclarativeNetRequest (DNR) Translation**: Inspects JSON rulesets declared in `declarative_net_request.rule_resources`, sanitizes rule IDs to positive integers, strips invalid action types, repairs broken regex expressions, and validates resource types to meet Firefox Gecko limits.
* **WebAssembly CSP & Sandbox Support**: Injects `'wasm-unsafe-eval'` into `content_security_policy.extension_pages` and sandbox configurations to support WebAssembly and Unity WebGL game extensions natively in Firefox.
* **Chrome Identity API Bridge**: Intercepts `chrome.identity.getAuthToken` in runtime shims and routes requests through `browser.identity.launchWebAuthFlow` using manifest OAuth2 client credentials.
* **Background Update Checker**: Lightweight HEAD queries to Google's update endpoint compare remote CRX versions with installed history, showing available updates in the popup.
* **Local CRX & ZIP Conversion Drop Zone**: Built-in drag-and-drop area in the Add-on Loader allows translating locally stored `.crx` binaries and unpacked `.zip` archives directly into Firefox `.xpi` packages without visiting the web store.
* **Right-Click Context Menu Integration**: Adds a native Firefox context menu action on Chrome Web Store detail links to convert extensions directly from search results or external pages.
* **Mozilla AMO Self-Signing Automation**: Includes `scripts/sign-addon.js` and `npm run sign` to automate unlisted self-signing via the Mozilla Add-ons API, enabling persistent installation on standard release Firefox.
* **Automated CI/CD Pipeline**: GitHub Actions matrix workflow verifying unit tests, linting, packaging, and headless browser installation across Ubuntu and macOS on Node 20 and 22.
* **Permanent Profile Installer Helper**: Includes cross-platform scripts (`install-to-profile.sh` and `install-to-profile.py`) that detect Firefox profile directories and install `.xpi` files directly to `extensions/<id>.xpi` for persistent use across browser restarts on Developer Edition, Nightly, or LibreWolf.
* **WebExtension i18n Localization Resolution**: Resolves `__MSG_...__` placeholders by reading `_locales/<default_locale>/messages.json` directly from the package, producing clean filenames and UI headers.

---

## Project Structure

```text
silverfox/
├── .github/
│   └── workflows/
│       ├── ci.yml             # GitHub Actions CI workflow (Ubuntu & macOS)
│       ├── canary-rubric.yml  # Weekly Firefox Beta & Nightly live rubric canary
│       └── pages.yml          # GitHub Pages static site deployment workflow
├── manifest.json              # Firefox WebExtension Manifest V3
├── web-ext-config.cjs         # Web-ext build and packaging configuration
├── background.js              # Background service script (CRX fetching, updates, JIT, native install)
├── content.js                 # Chrome & Edge Web Store DOM injector & conversion controller
├── content.css                # Styles for injected buttons & progress log
├── core/
│   ├── crx-parser.js          # Streaming CRX2/CRX3 binary unpacker (Chrome & Edge stores)
│   ├── compatibility-engine.js# Compatibility rules and deep API scanner
│   ├── extension-recipes.js   # Per-extension manifest and permission override registry
│   ├── jit-host.js            # JIT virtual extension bundle compiler & scoped RPC host
│   ├── translator.js          # Manifest transformer, DNR sanitizer, and .xpi repackager
│   └── silverfox-shim.js      # Runtime compatibility polyfill (offscreen, sidePanel, identity, SW)
├── docs/
│   ├── AMO_SUBMISSION.md      # Mozilla Add-ons submission & reviewer reproduction guide
│   └── WORKAROUNDS.md         # Catalog of Chrome-to-Firefox translation workarounds & closed bugs
├── jit/
│   ├── jit-runner.html        # Sandboxed virtual extension UI host (popup, sidebar, options)
│   ├── jit-runner.css         # JIT host styles
│   └── jit-runner.js          # JIT postMessage RPC bridge & surface controller
├── lib/
│   └── jszip.min.js           # In-browser PKZip manipulation library
├── loader/
│   ├── loader.html            # Dedicated Add-on Loader screen & local drop zone
│   ├── loader.css             # Loader screen styles
│   └── loader.js              # Loader controller (local converter, copy helpers, history view)
├── popup/
│   ├── popup.html             # Extension action popup
│   ├── popup.js               # Manual converter, update checker, and history controller
│   └── popup.css              # Popup styling
├── scripts/
│   ├── install-to-profile.sh  # macOS and Linux profile installer script
│   ├── install-to-profile.py  # Cross-platform Python profile installer script
│   ├── package-xpi.js         # Production .xpi packaging script
│   └── sign-addon.js          # Mozilla AMO unlisted self-signing automation script
├── icons/                     # Extension icons (16-128px)
├── site/                      # GitHub Pages app homepage & interactive translator preview
├── test/
│   ├── test-all.js            # Automated unit and integration test suite
│   ├── test-live-conversion.js# Live download and translation test against Google servers
│   ├── test-headless.js       # Live headless Firefox browser installation test
│   └── rubric/                # 1,000-extension conversion, schema, & live Firefox runtime rubric
│       ├── discover-corpus.js # Chrome Web Store crawler & CRX CDN availability verifier
│       ├── schema-validator.js# Mozilla addons-linter & archive referential integrity validator
│       ├── firefox-runtime-harness.js # Marionette v3 headless Firefox worker pool & DOM inspector
│       ├── run-rubric.js      # Resumable 5-stage parallel rubric runner
│       ├── corpus-1000.json   # Verified 1,000+ Chrome Web Store extension manifest corpus
│       └── rubric-1000-summary.json   # Latest 1,000-extension Firefox runtime summary
└── README.md
```

---

## Installation & Usage

### Installing Silverfox in Firefox

1. Open Mozilla Firefox and navigate to:
   ```text
   about:debugging#/runtime/this-firefox
   ```
2. Click **"Load Temporary Add-on..."**.
3. Select the `manifest.json` file inside the `silverfox/` directory.
4. Silverfox is now active.

---

### Installing a Chrome Extension via Silverfox

1. In Firefox, visit any extension page on the [Google Chrome Web Store](https://chromewebstore.google.com/), for example:
   * **[Dark Reader](https://chromewebstore.google.com/detail/dark-reader/eimadpbcbfnmbkopoojfekhnkhdbieeh)**
2. Silverfox automatically analyzes the extension:
   * **If Compatible**: The button is replaced by **"Add to Firefox"**. Click it.
   * Silverfox translates the package, downloads the `.xpi`, and opens `about:debugging#/runtime/this-firefox`.
3. Under **"This Firefox"**, click **"Load Temporary Add-on..."** and select your newly downloaded `.xpi` file from Downloads.

---

### Permanent Profile Installation (Developer Edition, Nightly, LibreWolf)

To install converted extensions permanently across browser restarts without manual reloading:
1. Open `about:config` and set:
   ```text
   xpinstall.signatures.required = false
   ```
2. Run the installer script from terminal:
   ```bash
   ./scripts/install-to-profile.sh
   # Or using Python:
   python3 ./scripts/install-to-profile.py
   ```
3. Restart Firefox to load the extension permanently.

---

## Testing

Run the automated test suite:
```bash
npm test
```

Run the live Google servers download test:
```bash
npm run test:live
```

Run the live headless Firefox installation test:
```bash
npm run test:e2e
```

Run the Mozilla WebExtension linter:
```bash
npx web-ext lint
```

Run the 1,000-extension Chrome Web Store conversion, schema, and live headless Firefox runtime rubric:
```bash
# Optional: refresh the verified Chrome Web Store candidate corpus
npm run rubric:discover

# Run the 5-stage rubric (supports resumable checkpoints via .rubric-cache/)
npm run rubric -- --limit 1000 --workers 6
```

---

## Packaging & Distribution

Build the production `.xpi` and `.zip` distribution archives into `dist/` and `web-ext-artifacts/`:
```bash
npm run build
```

### Self-Signing via Mozilla AMO (For Standard Release Firefox)

Standard release Firefox requires extensions to be signed by Mozilla. To automate unlisted self-signing:
1. Generate your API credentials at [addons.mozilla.org](https://addons.mozilla.org/developers/addon/api/key/).
2. Export your credentials in your terminal:
   ```bash
   export AMO_JWT_ISSUER="your_api_issuer_key"
   export AMO_JWT_SECRET="your_api_secret"
   ```
3. Run the automated signing script:
   ```bash
   npm run sign
   ```
   The signed `.xpi` artifact will be output to `dist/signed/` and can be permanently installed into standard Firefox by dragging it onto any browser window.

---

## License

MIT License. Copyright (c) 2026 cwmoriarty.
