#!/usr/bin/env bash
# Silverfox Permanent Profile Installer for Firefox Developer Edition, Nightly, LibreWolf, and ESR.
# Installs a converted .xpi directly into the Firefox profile extensions directory.

set -e

XPI_PATH="$1"

if [ -z "$XPI_PATH" ]; then
  # Look for the most recently created .xpi in ~/Downloads
  XPI_PATH=$(ls -t ~/Downloads/*-firefox.xpi 2>/dev/null | head -n 1 || true)
  if [ -z "$XPI_PATH" ]; then
    echo "[ERROR] No .xpi file specified and none found in ~/Downloads."
    echo "Usage: $0 /path/to/extension.xpi"
    exit 1
  fi
fi

if [ ! -f "$XPI_PATH" ]; then
  echo "[ERROR] File not found: $XPI_PATH"
  exit 1
fi

echo "[INFO] Target package: $XPI_PATH"

# Discover Firefox / LibreWolf profile directory (honoring profiles.ini active install defaults)
PROFILE_DIR=$(python3 -c '
import os, glob, platform, configparser

home = os.path.expanduser("~")
system = platform.system()
if system == "Darwin":
    roots = [
        (os.path.join(home, "Library", "Application Support", "Firefox"), os.path.join(home, "Library", "Application Support", "Firefox", "Profiles")),
        (os.path.join(home, "Library", "Application Support", "LibreWolf"), os.path.join(home, "Library", "Application Support", "LibreWolf", "Profiles")),
    ]
else:
    roots = [
        (os.path.join(home, ".mozilla", "firefox"), os.path.join(home, ".mozilla", "firefox")),
        (os.path.join(home, ".librewolf"), os.path.join(home, ".librewolf")),
        (os.path.join(home, "snap", "firefox", "common", ".mozilla", "firefox"), os.path.join(home, "snap", "firefox", "common", ".mozilla", "firefox")),
        (os.path.join(home, ".var", "app", "org.mozilla.firefox", ".mozilla", "firefox"), os.path.join(home, ".var", "app", "org.mozilla.firefox", ".mozilla", "firefox")),
        (os.path.join(home, ".var", "app", "io.gitlab.librewolf-community", ".librewolf"), os.path.join(home, ".var", "app", "io.gitlab.librewolf-community", ".librewolf")),
    ]

def from_ini(app_root):
    ini = os.path.join(app_root, "profiles.ini")
    if not os.path.isfile(ini):
        return None
    cp = configparser.RawConfigParser()
    try:
        cp.read(ini, encoding="utf-8")
    except Exception:
        return None
    for sec in cp.sections():
        if sec.startswith("Install") and cp.has_option(sec, "Default"):
            cand = os.path.normpath(os.path.join(app_root, cp.get(sec, "Default").strip()))
            if os.path.isdir(cand):
                return cand
    for sec in cp.sections():
        if sec.startswith("Profile") and cp.get(sec, "Default", fallback="0") == "1":
            raw = cp.get(sec, "Path", fallback="").strip()
            is_rel = cp.get(sec, "IsRelative", fallback="1") == "1"
            cand = os.path.normpath(os.path.join(app_root, raw)) if is_rel else raw
            if os.path.isdir(cand):
                return cand
    return None

found = None
for app_root, base in roots:
    found = from_ini(app_root)
    if found:
        break
    if not os.path.isdir(base):
        continue
    dirs = [p for p in glob.glob(os.path.join(base, "*")) if os.path.isdir(p)]
    for pat in ("dev-edition-default", "default-release", "default-nightly", "default-esr", "default"):
        m = [p for p in dirs if pat in os.path.basename(p)]
        if m:
            found = m[0]
            break
    if found:
        break
    if dirs:
        found = dirs[0]
        break

if found:
    print(found)
' 2>/dev/null || true)

if [[ "$OSTYPE" != "darwin"* && "$OSTYPE" != "linux"* ]]; then
  echo "[ERROR] Unsupported OS type for bash installer. Use install-to-profile.py on Windows."
  exit 1
fi

if [ -z "$PROFILE_DIR" ]; then
  echo "[ERROR] No active Firefox or LibreWolf profile found."
  exit 1
fi

echo "[INFO] Detected profile directory: $PROFILE_DIR"

# Extract Gecko ID from manifest inside the XPI (unzip -p)
GECKO_ID=$(unzip -p "$XPI_PATH" manifest.json 2>/dev/null | python3 -c "
import sys, json
try:
    m = json.load(sys.stdin)
    print(m.get('browser_specific_settings', {}).get('gecko', {}).get('id', ''))
except Exception:
    pass
")

if [ -z "$GECKO_ID" ]; then
  # Fallback to filename base
  GECKO_ID=$(basename "$XPI_PATH" .xpi)
fi

echo "[INFO] Extension Gecko ID: $GECKO_ID"

TARGET_DIR="$PROFILE_DIR/extensions"
mkdir -p "$TARGET_DIR"

DEST_FILE="$TARGET_DIR/$GECKO_ID.xpi"
cp "$XPI_PATH" "$DEST_FILE"

echo "[SUCCESS] Installed to: $DEST_FILE"
echo ""
echo "Note: To load unsigned add-ons permanently across browser restarts:"
echo "1. Use Firefox Developer Edition, Firefox Nightly, or LibreWolf."
echo "2. Open about:config and set xpinstall.signatures.required to false."
echo "3. Restart Firefox to load the extension."
