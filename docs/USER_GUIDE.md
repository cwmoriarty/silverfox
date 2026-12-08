# Silverfox User Guide

Silverfox lets you install extensions from the Chrome Web Store and Microsoft Edge Add-ons store directly inside Mozilla Firefox. Everything runs locally on your computer.

---

## 1. Install Silverfox in Firefox (One-Click, Permanent)

Silverfox releases are signed by Mozilla Add-ons (`META-INF/mozilla.rsa`), so standard release Firefox installs Silverfox directly:

1. Open [silverfox.cwmoriarty.com](https://silverfox.cwmoriarty.com/) (or [GitHub Releases](https://github.com/cwmoriarty/silverfox/releases/latest)) in Firefox.
2. Click **Download Silverfox** (`silverfox-*.xpi`).
3. Click **Add** when Firefox asks to install Silverfox. It stays installed permanently across browser restarts.

> If you downloaded the `.xpi` with another browser, drag `silverfox-*.xpi` onto any Firefox window and click **Add**.

---

## 2. Install Any Chrome or Edge Extension

1. Open any extension page on the [Chrome Web Store](https://chromewebstore.google.com/) or [Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons).
2. Silverfox replaces the disabled store button with a green **Add to Firefox** button and shows a compatibility badge underneath.
3. Click **Add to Firefox**. Silverfox downloads the `.crx` package, translates it for Firefox, saves a `.xpi` file to your Downloads folder, and opens the **Silverfox Add-on Loader** tab.
4. Load the `.xpi` using your preferred method:
   - **Temporary (Standard Firefox):** Copy `about:debugging#/runtime/this-firefox` from the Loader tab, paste it in a new tab, click **Load Temporary Add-on...**, and pick the `.xpi` file.
   - **Instant Preview (JIT):** Click **Preview UI & run content scripts** to run content scripts/styles and inspect UI pages directly inside Silverfox without loading a `.xpi`. (Extensions with interactive popup buttons still need the `.xpi` loaded in Firefox.)
   - **Permanent (Developer Edition / Nightly / LibreWolf / Waterfox):** Drag the `.xpi` onto Firefox, or set up the one-click native profile installer once:
     ```bash
     ./scripts/install-native-host.sh
     ```
     Then click **Connect native installer** in the Silverfox toolbar popup.
   - **Permanent (Standard Firefox via AMO):** Expand **Configure Mozilla AMO API credentials** in the Add-on Loader tab, save your free Mozilla API key once, and enable **Automatically sign converted packages**.

---

## 3. Other Ways to Convert Extensions

- **Toolbar Popup:** Click the Silverfox icon in Firefox's toolbar and paste any Chrome Web Store URL, Edge Add-ons URL, or 32-character extension ID.
- **Right-Click Menu:** Right-click any Chrome Web Store or Edge Add-ons link on any webpage and select **Convert extension with Silverfox**.
- **Local Files:** Open the **Add-on Loader** tab and drag any local `.crx` or `.zip` file onto the drop zone.

---

## 4. Troubleshooting

- **"This add-on could not be installed because it has not been verified":** Standard release Firefox requires Mozilla signatures for permanent drag-and-drop installs. Load the `.xpi` via `about:debugging#/runtime/this-firefox`, enable unlisted AMO signing in the Add-on Loader, or use Firefox Developer Edition / LibreWolf with `xpinstall.signatures.required = false`.
- **"Add to Firefox [Incompatible]" button:** The extension relies on Chrome-only APIs (such as `chrome.tabCapture` or `chrome.debugger`) that Firefox does not expose. Click the button to see the exact APIs blocking it, check for an official Mozilla Add-ons version, or click **Convert anyway** to build with unsupported permissions removed.
- **Keep extensions updated:** Open the Silverfox popup and click **Check updates** (Silverfox also checks automatically every 12 hours).
