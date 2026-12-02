# Silverfox Chrome-to-Firefox Workarounds & Closed Bug Catalog

This document indexes all **41** Chrome-to-Firefox translation workarounds, runtime shims, schema sanitizers, and host extension fixes implemented in Silverfox, grouped by subsystem with links to each closed GitHub bug report.

---

## 1. CRX Network Fetch & Archive Packaging

| High-Level Name | High-Level Fix Description | Closed Bug |
|---|---|---|
| **Modern Chrome Update Protocol Parameters (`HTTP 204` Fix)** | Send Chrome `145.0.0.0` client version, OS/CPU architecture (`os`, `arch`, `os_arch`, `nacl_arch=x86-64`), and `crx2,crx3,puff` `acceptformat` parameters so Google update servers return CRX payloads instead of `HTTP 204`. | [#20](https://github.com/cwmoriarty/silverfox/issues/20) |
| **Native ZIP Entry Compression Preservation (`STORE` vs `DEFLATE`)** | Inspect per-entry ZIP compression headers so pre-compressed `STORE` media assets (PNG, WebP, WOFF2, MP4) are copied verbatim instead of re-deflated (40x faster packaging). | [#16](https://github.com/cwmoriarty/silverfox/issues/16) |
| **Archive Junk & Backup File Stripping** | Remove `.DS_Store`, `Thumbs.db`, `__MACOSX/`, and leftover `.orig`/`.rej` patch files from translated archives to prevent Firefox `FLAGGED_FILE` validation warnings. | [#21](https://github.com/cwmoriarty/silverfox/issues/21) |

---

## 2. Manifest Schema & Metadata Normalization

| High-Level Name | High-Level Fix Description | Closed Bug |
|---|---|---|
| **Gecko Add-on ID Clamping, Firefox `140.0` Baseline, & Data Collection Schema** | Generate deterministic `<= 80`-character Gecko IDs, migrate deprecated `applications.gecko`, upgrade pre-existing `strict_min_version < 140` to `140.0`, and populate `data_collection_permissions`. | [#22](https://github.com/cwmoriarty/silverfox/issues/22) |
| **Object-Valued Author Coercion & Title Length Clamping** | Convert Chrome MV3 `{ "email": "..." }` author objects into plain strings and clamp `manifest.name` to Firefox's 45-character limit. | [#23](https://github.com/cwmoriarty/silverfox/issues/23) |
| **Firefox Simplified Version String Normalization** | Strip leading zeros, prerelease suffixes, and `>4` version segments (for example `1.07` to `1.7`, `6.00` to `6.0`) to prevent `VERSION_FORMAT_INVALID` installation errors. | [#24](https://github.com/cwmoriarty/silverfox/issues/24) |
| **Locale JSON Duplicate-Key Deduplication, BOM Stripping, & `$` Placeholders** | Scan `_locales/*/messages.json` in linear time for duplicate keys or UTF-8 BOMs, re-serialize clean JSON (`JSON_DUPLICATE_KEY` fix), and preserve literal `$$` / `$&` tokens in i18n substitution. | [#25](https://github.com/cwmoriarty/silverfox/issues/25) |
| **Legacy Options Page, Browser Style, & Search Provider Favicon Normalization** | Map `options_page` to `options_ui.page`, strip MV3 `browser_style` and `startup_pages`, normalize leading `/` or `./` paths, and replace remote `https://` `search_provider.favicon_url` values with local icons. | [#26](https://github.com/cwmoriarty/silverfox/issues/26) |
| **MV3 `web_accessible_resources` Sanitization** | Strip Chrome-only `use_dynamic_url` and 32-character Chrome `extension_ids`, and normalize `chrome-extension://` match patterns in `web_accessible_resources`. | [#27](https://github.com/cwmoriarty/silverfox/issues/27) |
| **Chrome `sandbox` Manifest Key Removal & Store Promo Banner Suppression** | Strip unsupported root `sandbox` and `content_security_policy.sandbox` keys and hide Chrome Web Store "Switch to Chrome" promotional banners. | [#2](https://github.com/cwmoriarty/silverfox/issues/2) |
| **Orphan `_locales/` Subdirectory Pruning & Case-Insensitive i18n Deduplication** | Hoist valid nested `_locales/_locales/<lang>/messages.json` files, prune stray `_locales/` subdirectories lacking `messages.json` (fixes Gecko `NS_ERROR_FILE_NOT_FOUND`), and collapse case-insensitive duplicate root keys. | [#44](https://github.com/cwmoriarty/silverfox/issues/44) |
| **Case-Insensitive Asset Path Resolution, String `commands.suggested_key`, & Empty `background` Cleanup** | Resolve case-mismatched ZIP paths (`sidePanel.html` vs `sidepanel.html`), prune dead popup/content-script files, coerce string `commands.suggested_key` to `{ default }`, delete empty `background: {}`, and trim `name` whitespace. | [#45](https://github.com/cwmoriarty/silverfox/issues/45) |

---

## 3. MV3 Service Worker & Extension Page Lifecycle

| High-Level Name | High-Level Fix Description | Closed Bug |
|---|---|---|
| **Classic vs Module MV3 Service Worker Mode & Static `importScripts` Lifting** | Preserve classic script mode unless `background.type === "module"`, lift top-level `importScripts(...)` files into `background.scripts`, and fall back to CSP-safe `<script src>` loading instead of `eval()`. | [#10](https://github.com/cwmoriarty/silverfox/issues/10) |
| **`ServiceWorkerGlobalScope` Lifecycle & Globals Shim** | Polyfill `skipWaiting()`, `clients.{claim, matchAll, openWindow}`, `registration.showNotification`, and synthetic `install`/`activate` `ExtendableEvent` dispatch in Firefox MV3 background event pages. | [#28](https://github.com/cwmoriarty/silverfox/issues/28) |
| **HTML Entrypoint Shim Injection (Popup, Sidebar, Options, Offscreen)** | Resolve extension HTML entrypoints (stripping `?query#hash` suffixes) and inject `<script src="/silverfox-shim.js"></script>` into `<head>` without breaking MV3 `script-src 'self'` CSP. | [#29](https://github.com/cwmoriarty/silverfox/issues/29) |

---

## 4. Permissions & Content Security Policy (CSP)

| High-Level Name | High-Level Fix Description | Closed Bug |
|---|---|---|
| **Chrome-Exclusive, Pseudo-Namespace, & Private Permission Stripping** | Strip Chrome-only permissions (`offscreen`, `sidePanel`, `tts`, `favicon`, `gcm`, `power`, `contentSettings`, `pageCapture`, `readingList`), redundant namespace names (`windows`, `runtime`, `permissions`), `fileSystem.*`, and `*Private` keys. | [#30](https://github.com/cwmoriarty/silverfox/issues/30) |
| **`userScripts` Demotion & Firefox No-Prompt Optional Permission Promotion** | Move MV3 `userScripts` into `optional_permissions`, promote Firefox `PermissionNoPrompt` keys (`alarms`, `identity`, `storage`, `unlimitedStorage`, `activeTab`) out of `optional_permissions` into `permissions`, and wrap `chrome.permissions.request`. | [#31](https://github.com/cwmoriarty/silverfox/issues/31) |
| **`declarativeNetRequestWithHostAccess` Optional Permission Promotion** | Promote `declarativeNetRequest` and `declarativeNetRequestWithHostAccess` from `optional_permissions` into required `permissions` to satisfy Firefox schema rules. | [#5](https://github.com/cwmoriarty/silverfox/issues/5) |
| **Incognito `"split"` Mapping, MV3 Host Patterns, `MAIN` World Isolation, & Code-Scan Severity** | Map `incognito: "split"` to `"spanning"`, move MV3 URL patterns to `host_permissions`, avoid injecting extension shims into `world: "MAIN"` content scripts, and downgrade unpermitted fatal API references to warnings. | [#12](https://github.com/cwmoriarty/silverfox/issues/12) |
| **Conditional WebAssembly `'wasm-unsafe-eval'` CSP Injection** | Detect `.wasm` modules and inject `'wasm-unsafe-eval'` into `script-src` (including alongside `script-src-elem`) without loosening CSP on non-WASM extensions. | [#1](https://github.com/cwmoriarty/silverfox/issues/1) |
| **Extension Pages CSP Remote-Origin & `'unsafe-eval'` Sanitizer** | Strip remote `http:`/`https:` origins and `'unsafe-eval'` from `script-src`/`worker-src`/`object-src`, and append explicit local `script-src 'self'` and `object-src 'self'` when `default-src` contains remote hosts. | [#32](https://github.com/cwmoriarty/silverfox/issues/32) |
| **Native `tabGroups` Support, Auxiliary `debugger` Stripping, & Force-Convert Cleanup** | Allow native Firefox 139+ `tabGroups` with a fallback shim, strip auxiliary `debugger` with safe error stubs on non-DevTools extensions, and strip fatal permissions when `options.force` is enabled. | [#33](https://github.com/cwmoriarty/silverfox/issues/33) |

---

## 5. Declarative Net Request (DNR) & WebRequest Networking

| High-Level Name | High-Level Fix Description | Closed Bug |
|---|---|---|
| **DNR Ruleset RE2 Regex Translation, Safe Broken-Rule Drop, & Unique ID Assignment** | Translate RE2 inline `(?i)` to `isUrlFilterCaseSensitive: false`, drop unparseable regex rules instead of falling back to `urlFilter: "*"`, deduplicate rule IDs, and write only modified rulesets. | [#9](https://github.com/cwmoriarty/silverfox/issues/9) |
| **`webRequest` `'extraHeaders'` Stripping & `onAuthRequired` `'asyncBlocking'` Adapter** | Strip Chrome-only `'extraHeaders'` from `extraInfoSpec`, convert `onAuthRequired` `'asyncBlocking'` `(details, callback)` listeners into Firefox `'blocking'` Promises, and pair `webRequestAuthProvider` with `webRequestBlocking`. | [#34](https://github.com/cwmoriarty/silverfox/issues/34) |
| **`file://*` Match Pattern Normalization & Empty `declarative_net_request` Removal** | Rewrite two-slash `file://*` to `file:///*` and bare hosts to `/*` across match-pattern fields, and remove empty `declarative_net_request: { rule_resources: [] }` blocks while retaining `"declarativeNetRequest"` permission. | [#46](https://github.com/cwmoriarty/silverfox/issues/46) |

---

## 6. Chrome-Exclusive API Bridges & Runtime Shims

| High-Level Name | High-Level Fix Description | Closed Bug |
|---|---|---|
| **Offscreen Documents Hidden-Iframe Bridge & Auto-Granted `clipboardWrite`** | Emulate `chrome.offscreen.{createDocument, closeDocument, hasDocument}` via a hidden `<iframe>` inside Firefox's background DOM, support `runtime.getContexts`, and auto-grant `clipboardWrite`. | [#35](https://github.com/cwmoriarty/silverfox/issues/35) |
| **Chrome Side Panel to Firefox Native Sidebar Action Bridge** | Translate `manifest.side_panel` into `sidebar_action` and bridge `chrome.sidePanel.{setOptions, getOptions, setPanelBehavior, getPanelBehavior, open}` onto `browser.sidebarAction`. | [#36](https://github.com/cwmoriarty/silverfox/issues/36) |
| **Chrome Identity OAuth2 Bridge, Overloads, & Embedded Manifest Credentials** | Route `chrome.identity.getAuthToken` through `browser.identity.launchWebAuthFlow` using embedded `__SILVERFOX_OAUTH2__`, supporting 1-arg/2-arg callbacks and MV3 `{ token }` Promises without unhandled rejections. | [#13](https://github.com/cwmoriarty/silverfox/issues/13) |
| **Text-to-Speech (Web Speech), Session Storage, & Chrome Hardware/UI Shims** | Bridge `chrome.tts` onto Web Speech `speechSynthesis`, provide an in-memory `chrome.storage.session` fallback, and shim `power`, `contentSettings`, `pageCapture`, `readingList`, `gcm`, `instanceID`, `declarativeContent`, and `system.*`. | [#37](https://github.com/cwmoriarty/silverfox/issues/37) |
| **Shared-API Parameter Tolerance Wrappers (`notifications`, `cookies`, `tabs`, `windows`, `menus`, `storage.sync`)** | Strip Chrome-only option keys (`buttons`, `requireInteraction`, `partitionKey`, `autoDiscardable`, `setSelfAsOpener`), normalize `contextMenus` contexts, catch `action.openPopup` rejections, and fall back `storage.sync` to `storage.local`. | [#38](https://github.com/cwmoriarty/silverfox/issues/38) |
| **Desktop/Tab Capture `chromeMediaSource` Bridge to `getDisplayMedia`** | Intercept `navigator.mediaDevices.getUserMedia` calls carrying Chromium `mandatory.chromeMediaSource` constraints and delegate them to standard `navigator.mediaDevices.getDisplayMedia`. | [#39](https://github.com/cwmoriarty/silverfox/issues/39) |
| **Per-Extension Compatibility Recipe Registry** | Provide a declarative ID-keyed override table (`core/extension-recipes.js`) for targeted manifest patches and permission adjustments on known extensions. | [#40](https://github.com/cwmoriarty/silverfox/issues/40) |

---

## 7. Cross-Context & Web-App RPC (`externally_connectable` & Protocol URLs)

| High-Level Name | High-Level Fix Description | Closed Bug |
|---|---|---|
| **`externally_connectable` Web-App to Extension RPC Relay Bridge** | Inject paired `MAIN`-world and `ISOLATED`-world content scripts on `externally_connectable.matches` to expose `window.chrome.runtime.sendMessage` to companion web apps and dispatch to `onMessageExternal`. | [#41](https://github.com/cwmoriarty/silverfox/issues/41) |
| **`chrome-extension://` & `/_favicon/` Protocol Rewriting Across JS, CSS, Fetch, XHR, & DOM** | Rewrite `'chrome-extension://' + chrome.runtime.id` in JS, `chrome-extension://<id>/` in CSS, and runtime `fetch` / `XMLHttpRequest` / `Element.setAttribute('src')` URLs to `moz-extension://` or inline SVG favicons. | [#42](https://github.com/cwmoriarty/silverfox/issues/42) |

---

## 8. Silverfox Host Performance, Store UX, & Installation Workflow

| High-Level Name | High-Level Fix Description | Closed Bug |
|---|---|---|
| **Dedicated Add-on Loader Tab for Restricted `about:debugging` Access** | Provide `loader/loader.html` with one-click `about:debugging` copy helpers, drag-and-drop local `.crx`/`.zip` conversion, and installation instructions since Firefox blocks extensions from opening `about:` URLs directly. | [#4](https://github.com/cwmoriarty/silverfox/issues/4) |
| **Store Pre-Check Reliability & SPA Navigation Race Guards** | Trigger background compatibility checks before the early return on managed store buttons, guard responses with sequence IDs across SPA route changes, and clean up modal listeners. | [#11](https://github.com/cwmoriarty/silverfox/issues/11) |
| **Conversion Port Disconnect & Reference-Counted Background Keepalive** | Disconnect `silverfox-convert` ports upon completion on both ends and reference-count the keepalive timer so Firefox MV3 event pages can idle normally between conversions. | [#15](https://github.com/cwmoriarty/silverfox/issues/15) |
| **Cached Evaluation Reuse, Fast Blocker Precheck, Single-Pass Regex Scan, & 50 MB Cache Ceiling** | Reuse pre-click evaluations during conversion, skip JS decompression on fatal manifests, scan JS with an 8-way concurrent single regex, and bound `bufferCache` to 50 MB. | [#17](https://github.com/cwmoriarty/silverfox/issues/17) |
| **Scoped Store DOM Selectors & Parallel Timeout-Bounded Update Checks** | Remove broad `c-wiz div` queries in favor of targeted selectors, coalesce DOM mutations via `requestAnimationFrame`, and check history updates in parallel with `AbortSignal.timeout(5000)`. | [#18](https://github.com/cwmoriarty/silverfox/issues/18) |
| **Headless CI Confinement Fix, `execFileSync` Signing Hardening, & `profiles.ini` Active Profile Detection** | Use Snap-safe `$HOME/.cache` profile directories in headless tests, pass AMO secrets via environment variables to `execFileSync`, and parse `[Install*]` sections in Firefox `profiles.ini`. | [#14](https://github.com/cwmoriarty/silverfox/issues/14) |
| **Official AMO Lookup, Web Crypto Unlisted Signing, Native `<dialog>` Force-Convert, & Batch Updates** | Query AMO API v5 for official Firefox versions, sign unlisted `.xpi` packages in-browser via Web Crypto HS256 JWTs, offer a native `<dialog>` **Convert anyway** override, and schedule 12-hour update alarms with **Update all**. | [#43](https://github.com/cwmoriarty/silverfox/issues/43) |
