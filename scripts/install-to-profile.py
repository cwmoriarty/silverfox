#!/usr/bin/env python3
"""
Silverfox Cross-Platform Profile Installer
Installs a converted .xpi package directly into a Firefox profile's extensions directory.
"""

import sys
import os
import re
import glob
import json
import zipfile
import platform
import configparser

SAFE_GECKO_ID_RE = re.compile(r'^[A-Za-z0-9._@-]{3,100}$')
PROTECTED_GECKO_IDS = {'silverfox@cwmoriarty.github.com'}

def resolve_profile_from_ini(app_root):
    ini_path = os.path.join(app_root, 'profiles.ini')
    if not os.path.isfile(ini_path):
        return None
    parser = configparser.RawConfigParser()
    try:
        parser.read(ini_path, encoding='utf-8')
    except Exception:
        return None

    # 1. Prefer [Install*] Default=... (modern Firefox active profile pointer)
    for section in parser.sections():
        if section.startswith('Install') and parser.has_option(section, 'Default'):
            rel = parser.get(section, 'Default').strip()
            candidate = os.path.normpath(os.path.join(app_root, rel))
            if os.path.isdir(candidate):
                return candidate

    # 2. Fallback to [Profile*] with Default=1
    for section in parser.sections():
        if section.startswith('Profile') and parser.get(section, 'Default', fallback='0') == '1':
            raw_path = parser.get(section, 'Path', fallback='').strip()
            is_rel = parser.get(section, 'IsRelative', fallback='1') == '1'
            candidate = os.path.normpath(os.path.join(app_root, raw_path)) if is_rel else raw_path
            if os.path.isdir(candidate):
                return candidate
    return None

def find_profile_dir():
    home = os.path.expanduser('~')
    system = platform.system()

    if system == 'Darwin':
        roots = [
            (os.path.join(home, 'Library', 'Application Support', 'Firefox'), os.path.join(home, 'Library', 'Application Support', 'Firefox', 'Profiles')),
            (os.path.join(home, 'Library', 'Application Support', 'zen'), os.path.join(home, 'Library', 'Application Support', 'zen', 'Profiles')),
            (os.path.join(home, 'Library', 'Application Support', 'Floorp'), os.path.join(home, 'Library', 'Application Support', 'Floorp', 'Profiles')),
            (os.path.join(home, 'Library', 'Application Support', 'LibreWolf'), os.path.join(home, 'Library', 'Application Support', 'LibreWolf', 'Profiles')),
            (os.path.join(home, 'Library', 'Application Support', 'Waterfox'), os.path.join(home, 'Library', 'Application Support', 'Waterfox', 'Profiles')),
        ]
    elif system == 'Windows':
        appdata = os.environ.get('APPDATA', '')
        roots = [
            (os.path.join(appdata, 'Mozilla', 'Firefox'), os.path.join(appdata, 'Mozilla', 'Firefox', 'Profiles')),
            (os.path.join(appdata, 'zen'), os.path.join(appdata, 'zen', 'Profiles')),
            (os.path.join(appdata, 'Floorp'), os.path.join(appdata, 'Floorp', 'Profiles')),
            (os.path.join(appdata, 'LibreWolf'), os.path.join(appdata, 'LibreWolf', 'Profiles')),
            (os.path.join(appdata, 'Waterfox'), os.path.join(appdata, 'Waterfox', 'Profiles')),
        ]
    else:  # Linux / BSD (native, Zen, Floorp, LibreWolf, Waterfox, Snap, Flatpak)
        roots = [
            (os.path.join(home, '.mozilla', 'firefox'), os.path.join(home, '.mozilla', 'firefox')),
            (os.path.join(home, '.zen'), os.path.join(home, '.zen')),
            (os.path.join(home, '.floorp'), os.path.join(home, '.floorp')),
            (os.path.join(home, '.librewolf'), os.path.join(home, '.librewolf')),
            (os.path.join(home, '.waterfox'), os.path.join(home, '.waterfox')),
            (os.path.join(home, 'snap', 'firefox', 'common', '.mozilla', 'firefox'), os.path.join(home, 'snap', 'firefox', 'common', '.mozilla', 'firefox')),
            (os.path.join(home, '.var', 'app', 'org.mozilla.firefox', '.mozilla', 'firefox'), os.path.join(home, '.var', 'app', 'org.mozilla.firefox', '.mozilla', 'firefox')),
            (os.path.join(home, '.var', 'app', 'io.github.zen_browser.zen', '.zen'), os.path.join(home, '.var', 'app', 'io.github.zen_browser.zen', '.zen')),
            (os.path.join(home, '.var', 'app', 'one.ablaze.floorp', '.floorp'), os.path.join(home, '.var', 'app', 'one.ablaze.floorp', '.floorp')),
            (os.path.join(home, '.var', 'app', 'io.gitlab.librewolf-community', '.librewolf'), os.path.join(home, '.var', 'app', 'io.gitlab.librewolf-community', '.librewolf')),
            (os.path.join(home, '.var', 'app', 'net.waterfox.waterfox', '.waterfox'), os.path.join(home, '.var', 'app', 'net.waterfox.waterfox', '.waterfox')),
        ]

    for app_root, profiles_base in roots:
        ini_match = resolve_profile_from_ini(app_root)
        if ini_match:
            return ini_match
        if not os.path.isdir(profiles_base):
            continue
        profiles = [p for p in glob.glob(os.path.join(profiles_base, '*')) if os.path.isdir(p) and not os.path.basename(p).startswith('Crash')]
        for pattern in ('dev-edition-default', 'default-release', 'default-nightly', 'default-esr', 'default'):
            matched = [p for p in profiles if pattern in os.path.basename(p)]
            if matched:
                return matched[0]
        if profiles:
            return profiles[0]

    return None

def get_gecko_id(xpi_path):
    try:
        with zipfile.ZipFile(xpi_path, 'r') as z:
            with z.open('manifest.json') as f:
                data = json.load(f)
                return data.get('browser_specific_settings', {}).get('gecko', {}).get('id')
    except Exception:
        return None

def main():
    args = sys.argv[1:]
    explicit_profile = None
    xpi_path = None
    i = 0
    while i < len(args):
        if args[i] == '--profile' and i + 1 < len(args):
            explicit_profile = os.path.expanduser(args[i + 1])
            i += 2
        elif not xpi_path:
            xpi_path = args[i]
            i += 1
        else:
            i += 1

    if not xpi_path:
        downloads = os.path.join(os.path.expanduser('~'), 'Downloads')
        candidates = glob.glob(os.path.join(downloads, '*-firefox.xpi'))
        if candidates:
            candidates.sort(key=os.path.getmtime, reverse=True)
            xpi_path = candidates[0]
            
    if not xpi_path or not os.path.isfile(xpi_path):
        print('[ERROR] No .xpi file specified and none found in Downloads.')
        print(f'Usage: {sys.argv[0]} [--profile /path/to/profile] /path/to/extension.xpi')
        sys.exit(1)
        
    print(f'[INFO] Target package: {xpi_path}')
    profile_dir = explicit_profile if explicit_profile else find_profile_dir()
    if not profile_dir or not os.path.isdir(profile_dir):
        print('[ERROR] No active Firefox profile directory detected.')
        sys.exit(1)
        
    print(f'[INFO] Detected profile: {profile_dir}')
    
    gecko_id = get_gecko_id(xpi_path)
    if not gecko_id:
        gecko_id = os.path.splitext(os.path.basename(xpi_path))[0]
    if not isinstance(gecko_id, str) or '..' in gecko_id or not SAFE_GECKO_ID_RE.match(gecko_id):
        print(f'[ERROR] Unsafe or invalid Gecko extension ID: {gecko_id!r}')
        sys.exit(1)
    if gecko_id.lower() in PROTECTED_GECKO_IDS:
        print(f'[ERROR] Refusing to overwrite protected add-on ID: {gecko_id!r}')
        sys.exit(1)
    print(f'[INFO] Extension ID: {gecko_id}')
    
    ext_dir = os.path.join(profile_dir, 'extensions')
    if os.path.islink(ext_dir):
        print('[ERROR] Refusing to write into symlinked extensions directory.')
        sys.exit(1)
    os.makedirs(ext_dir, exist_ok=True)
    
    real_ext_dir = os.path.realpath(ext_dir)
    dest_path = os.path.join(ext_dir, f'{gecko_id}.xpi')
    if os.path.islink(dest_path) or os.path.dirname(os.path.realpath(dest_path)) != real_ext_dir:
        print('[ERROR] Resolved destination path escapes profile extensions directory.')
        sys.exit(1)
    tmp_path = f'{dest_path}.tmp.{os.getpid()}'
    try:
        with open(xpi_path, 'rb') as src, open(tmp_path, 'wb') as dst:
            dst.write(src.read())
        os.replace(tmp_path, dest_path)
    finally:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass
        
    print(f'[SUCCESS] Installed extension to: {dest_path}')
    print('\nFor permanent installation without signature checks:')
    print('1. Use Firefox Developer Edition, Nightly, or LibreWolf.')
    print('2. In about:config, set xpinstall.signatures.required to false.')
    print('3. Restart Firefox to load the extension.')

if __name__ == '__main__':
    main()
