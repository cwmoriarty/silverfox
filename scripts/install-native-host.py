#!/usr/bin/env python3
"""
Silverfox Native Messaging Host Installer
Registers com.cwmoriarty.silverfox_installer so Silverfox can install converted
.xpi files directly into Firefox Developer Edition, Nightly, LibreWolf, or Waterfox
profiles in one click without about:debugging.
"""

import argparse
import json
import os
import platform
import stat
import sys

HOST_NAME = 'com.cwmoriarty.silverfox_installer'
EXTENSION_ID = 'silverfox@cwmoriarty.github.com'


def get_default_manifest_dirs():
    home = os.path.expanduser('~')
    system = platform.system()
    dirs = []

    if system == 'Darwin':
        dirs.append(os.path.join(home, 'Library', 'Application Support', 'Mozilla', 'NativeMessagingHosts'))
        for fork_name in ('LibreWolf', 'Floorp', 'zen', 'Waterfox'):
            fork_root = os.path.join(home, 'Library', 'Application Support', fork_name)
            if os.path.isdir(fork_root):
                dirs.append(os.path.join(fork_root, 'NativeMessagingHosts'))
    elif system == 'Windows':
        appdata = os.environ.get('APPDATA', os.path.join(home, 'AppData', 'Roaming'))
        dirs.append(os.path.join(appdata, 'Silverfox', 'NativeMessagingHosts'))
    else:
        dirs.append(os.path.join(home, '.mozilla', 'native-messaging-hosts'))
        for dot_dir in ('.librewolf', '.floorp', '.zen', '.waterfox'):
            if os.path.isdir(os.path.join(home, dot_dir)):
                dirs.append(os.path.join(home, dot_dir, 'native-messaging-hosts'))

    return dirs


def install_host(target_dirs=None):
    script_dir = os.path.dirname(os.path.abspath(__file__))
    py_host = os.path.join(script_dir, 'native-host', 'silverfox_native_host.py')
    if not os.path.isfile(py_host):
        raise FileNotFoundError(f'Native host script missing: {py_host}')

    # Ensure executable bit on POSIX
    if platform.system() != 'Windows':
        mode = os.stat(py_host).st_mode
        os.chmod(py_host, mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
        exec_path = py_host
    else:
        bat_path = os.path.join(script_dir, 'native-host', 'silverfox_native_host.bat')
        with open(bat_path, 'w', encoding='utf-8') as bf:
            bf.write(f'@echo off\r\n"{sys.executable}" -u "{py_host}" %*\r\n')
        exec_path = bat_path

    manifest = {
        'name': HOST_NAME,
        'description': 'Silverfox Profile Add-on Installer Host',
        'path': exec_path,
        'type': 'stdio',
        'allowed_extensions': [EXTENSION_ID]
    }

    dirs = target_dirs if target_dirs else get_default_manifest_dirs()
    written = []
    for d in dirs:
        os.makedirs(d, exist_ok=True)
        manifest_path = os.path.join(d, f'{HOST_NAME}.json')
        with open(manifest_path, 'w', encoding='utf-8') as mf:
            json.dump(manifest, mf, indent=2)
        written.append(manifest_path)

    if platform.system() == 'Windows' and not target_dirs and written:
        import winreg  # pylint: disable=import-outside-toplevel
        for reg_root in (
            rf'Software\Mozilla\NativeMessagingHosts\{HOST_NAME}',
            rf'Software\LibreWolf\NativeMessagingHosts\{HOST_NAME}',
            rf'Software\Floorp\NativeMessagingHosts\{HOST_NAME}',
            rf'Software\Waterfox\NativeMessagingHosts\{HOST_NAME}',
            rf'Software\zen\NativeMessagingHosts\{HOST_NAME}',
        ):
            with winreg.CreateKey(winreg.HKEY_CURRENT_USER, reg_root) as key:
                winreg.SetValueEx(key, '', 0, winreg.REG_SZ, written[0])

    return written


def uninstall_host(target_dirs=None):
    dirs = target_dirs if target_dirs else get_default_manifest_dirs()
    removed = []
    for d in dirs:
        manifest_path = os.path.join(d, f'{HOST_NAME}.json')
        if os.path.isfile(manifest_path):
            os.remove(manifest_path)
            removed.append(manifest_path)

    if platform.system() == 'Windows' and not target_dirs:
        import winreg  # pylint: disable=import-outside-toplevel
        for reg_root in (
            rf'Software\Mozilla\NativeMessagingHosts\{HOST_NAME}',
            rf'Software\LibreWolf\NativeMessagingHosts\{HOST_NAME}',
            rf'Software\Floorp\NativeMessagingHosts\{HOST_NAME}',
            rf'Software\Waterfox\NativeMessagingHosts\{HOST_NAME}',
            rf'Software\zen\NativeMessagingHosts\{HOST_NAME}',
        ):
            try:
                winreg.DeleteKey(winreg.HKEY_CURRENT_USER, reg_root)
            except OSError:
                pass
        script_dir = os.path.dirname(os.path.abspath(__file__))
        bat_path = os.path.join(script_dir, 'native-host', 'silverfox_native_host.bat')
        if os.path.isfile(bat_path):
            try:
                os.remove(bat_path)
            except OSError:
                pass
    return removed


def main():
    parser = argparse.ArgumentParser(description='Install or remove the Silverfox Native Messaging Host.')
    parser.add_argument('--target-dir', help='Override NativeMessagingHosts output directory')
    parser.add_argument('--uninstall', action='store_true', help='Remove registered Native Messaging manifests')
    args = parser.parse_args()

    dirs = [os.path.abspath(args.target_dir)] if args.target_dir else None
    if args.uninstall:
        removed = uninstall_host(dirs)
        print(f'[SUCCESS] Removed {len(removed)} native host manifest(s).')
    else:
        written = install_host(dirs)
        for p in written:
            print(f'[SUCCESS] Registered native messaging host: {p}')


if __name__ == '__main__':
    main()
