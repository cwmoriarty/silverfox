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

def find_profile_dir():
    home = os.path.expanduser('~')
    system = platform.system()
    
    if system == 'Darwin':
        base = os.path.join(home, 'Library', 'Application Support', 'Firefox', 'Profiles')
    elif system == 'Windows':
        appdata = os.environ.get('APPDATA', '')
        base = os.path.join(appdata, 'Mozilla', 'Firefox', 'Profiles')
    else:  # Linux / BSD
        base = os.path.join(home, '.mozilla', 'firefox')
        
    if not os.path.isdir(base):
        return None
        
    # Search for default or dev-edition profiles
    profiles = [p for p in glob.glob(os.path.join(base, '*')) if os.path.isdir(p)]
    preferred = [p for p in profiles if 'default' in p or 'dev-edition' in p]
    if preferred:
        return preferred[0]
    return profiles[0] if profiles else None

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
