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

# Discover Firefox profile directory
PROFILE_DIR=""

if [[ "$OSTYPE" == "darwin"* ]]; then
  BASE_DIR="$HOME/Library/Application Support/Firefox/Profiles"
elif [[ "$OSTYPE" == "linux"* ]]; then
  BASE_DIR="$HOME/.mozilla/firefox"
else
  echo "[ERROR] Unsupported OS type for bash installer. Use install-to-profile.py on Windows."
  exit 1
fi

if [ ! -d "$BASE_DIR" ]; then
  echo "[ERROR] Firefox profile base directory not found at $BASE_DIR"
  exit 1
fi

# Find default or dev-edition profile
PROFILE_DIR=$(find "$BASE_DIR" -maxdepth 1 -type d \( -name "*default*" -o -name "*dev-edition*" \) | head -n 1)

if [ -z "$PROFILE_DIR" ]; then
  PROFILE_DIR=$(find "$BASE_DIR" -maxdepth 1 -type d -mindepth 1 | head -n 1)
fi

if [ -z "$PROFILE_DIR" ]; then
  echo "[ERROR] No active Firefox profile found in $BASE_DIR"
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
