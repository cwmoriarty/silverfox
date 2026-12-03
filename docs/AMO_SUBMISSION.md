# Mozilla Add-ons (AMO) Submission & Reviewer Guide

This document describes how to build, lint, and submit Silverfox to [addons.mozilla.org (AMO)](https://addons.mozilla.org/developers/) and provides reproduction steps for Mozilla add-on reviewers.

---

## 1. Build Environment Requirements

- **Operating System:** macOS, Linux, or Windows
- **Node.js:** `>= 22.0.0` (`npm >= 10.0.0`)

---

## 2. Reproducing the Extension Package from Source

Silverfox contains no transpilation or bundler steps; all extension scripts (`background.js`, `content.js`, `core/*.js`, `popup/*.js`, `loader/*.js`, `jit/*.js`) are plain UTF-8 JavaScript shipped verbatim inside the extension archive.

The single third-party runtime library is `lib/jszip.min.js` (JSZip v3.10.1, MIT License), with the unused legacy `setImmediate` string-to-`Function` fallback removed so the package contains zero dynamic code evaluation (`0` errors, `0` warnings, `0` notices in `npx web-ext lint`).

To verify and build from an unpacked source archive:

```bash
npm ci
npm test
npx web-ext lint
npm run build
```

Outputs:
- `web-ext-artifacts/silverfox_chrome_to_firefox_bridge-<version>.zip` — Unsigned extension archive for AMO upload
- `dist/silverfox-<version>.xpi` — Packaged Firefox `.xpi`
- `dist/silverfox-<version>-amo-source.zip` — Clean source archive (`npm run build:amo`)

---

## 3. Automated CLI Submission (Listed or Unlisted)

With `AMO_JWT_ISSUER` and `AMO_JWT_SECRET` set from [addons.mozilla.org/developers/addon/api/key](https://addons.mozilla.org/developers/addon/api/key/):

```bash
# Unlisted self-signed .xpi
npm run sign

# Listed public AMO submission (upload web-ext-artifacts/*.zip + dist/*-amo-source.zip in Developer Hub)
npm run build:amo
```
