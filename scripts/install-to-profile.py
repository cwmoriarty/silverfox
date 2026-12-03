#!/usr/bin/env python3
"""
Silverfox Cross-Platform Profile Installer
Installs a converted .xpi package directly into a Firefox profile's extensions directory.
"""

import sys
import os
import glob
import json
import zipfile
import platform
import configparser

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
            (os.path.join(home, 'Library', 'Application Support', 'LibreWolf'), os.path.join(home, 'Library', 'Application Support', 'LibreWolf', 'Profiles')),
            (os.path.join(home, 'Library', 'Application Support', 'Waterfox'), os.path.join(home, 'Library', 'Application Support', 'Waterfox', 'Profiles')),
        ]
    elif system == 'Windows':
        appdata = os.environ.get('APPDATA', '')
        roots = [
            (os.path.join(appdata, 'Mozilla', 'Firefox'), os.path.join(appdata, 'Mozilla', 'Firefox', 'Profiles')),
            (os.path.join(appdata, 'LibreWolf'), os.path.join(appdata, 'LibreWolf', 'Profiles')),
            (os.path.join(appdata, 'Waterfox'), os.path.join(appdata, 'Waterfox', 'Profiles')),
        ]
    else:  # Linux / BSD (native, LibreWolf, Waterfox, Snap, Flatpak)
        roots = [
            (os.path.join(home, '.mozilla', 'firefox'), os.path.join(home, '.mozilla', 'firefox')),
            (os.path.join(home, '.librewolf'), os.path.join(home, '.librewolf')),
            (os.path.join(home, '.waterfox'), os.path.join(home, '.waterfox')),
            (os.path.join(home, 'snap', 'firefox', 'common', '.mozilla', 'firefox'), os.path.join(home, 'snap', 'firefox', 'common', '.mozilla', 'firefox')),
            (os.path.join(home, '.var', 'app', 'org.mozilla.firefox', '.mozilla', 'firefox'), os.path.join(home, '.var', 'app', 'org.mozilla.firefox', '.mozilla', 'firefox')),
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
    xpi_path = sys.argv[1] if len(sys.argv) > 1 else None
    
    if not xpi_path:
        downloads = os.path.join(os.path.expanduser('~'), 'Downloads')
        candidates = glob.glob(os.path.join(downloads, '*-firefox.xpi'))
        if candidates:
            candidates.sort(key=os.path.getmtime, reverse=True)
            xpi_path = candidates[0]
            
    if not xpi_path or not os.path.isfile(xpi_path):
        print('[ERROR] No .xpi file specified and none found in Downloads.')
        print(f'Usage: {sys.argv[0]} /path/to/extension.xpi')
        sys.exit(1)
        
    print(f'[INFO] Target package: {xpi_path}')
    profile_dir = find_profile_dir()
    if not profile_dir:
        print('[ERROR] No active Firefox profile directory detected.')
        sys.exit(1)
        
    print(f'[INFO] Detected profile: {profile_dir}')
    
    gecko_id = get_gecko_id(xpi_path)
    if not gecko_id:
        gecko_id = os.path.splitext(os.path.basename(xpi_path))[0]
    print(f'[INFO] Extension ID: {gecko_id}')
    
    ext_dir = os.path.join(profile_dir, 'extensions')
    os.makedirs(ext_dir, exist_ok=True)
    
    dest_path = os.path.join(ext_dir, f'{gecko_id}.xpi')
    with open(xpi_path, 'rb') as src, open(dest_path, 'wb') as dst:
        dst.write(src.read())
        
    print(f'[SUCCESS] Installed extension to: {dest_path}')
    print('\nFor permanent installation without signature checks:')
    print('1. Use Firefox Developer Edition, Nightly, or LibreWolf.')
    print('2. In about:config, set xpinstall.signatures.required to false.')
    print('3. Restart Firefox to load the extension.')

if __name__ == '__main__':
    main()
