#!/usr/bin/env python3
"""
Silverfox WebExtension Native Messaging Host (com.cwmoriarty.silverfox_installer)

Receives length-prefixed JSON messages from Silverfox over stdio and writes
converted .xpi packages directly into the active Firefox / LibreWolf / Waterfox
profile's extensions/ directory.
"""

import base64
import importlib.util
import io
import json
import os
import re
import struct
import sys
import tempfile
import zipfile

HOST_VERSION = '1.1.2'
MAX_MANIFEST_BYTES = 1024 * 1024  # 1 MB cap for manifest.json inside .xpi
SAFE_GECKO_ID_RE = re.compile(r'^[A-Za-z0-9._@-]{3,100}$')
PROTECTED_GECKO_IDS = {'silverfox@cwmoriarty.github.com'}

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
INSTALLER_PATH = os.path.normpath(os.path.join(SCRIPT_DIR, '..', 'install-to-profile.py'))


def _load_profile_installer():
    spec = importlib.util.spec_from_file_location('silverfox_profile_installer', INSTALLER_PATH)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def read_message(stream=None):
    src = stream if stream is not None else sys.stdin.buffer
    raw_len = src.read(4)
    if not raw_len or len(raw_len) < 4:
        return None
    msg_len = struct.unpack('=I', raw_len)[0]
    if msg_len <= 0 or msg_len > 64 * 1024 * 1024:
        raise ValueError(f'Invalid native message length: {msg_len}')
    payload = src.read(msg_len)
    if len(payload) < msg_len:
        raise EOFError('Truncated native message payload')
    return json.loads(payload.decode('utf-8'))


def send_message(obj, stream=None):
    dst = stream if stream is not None else sys.stdout.buffer
    encoded = json.dumps(obj).encode('utf-8')
    dst.write(struct.pack('=I', len(encoded)))
    dst.write(encoded)
    dst.flush()


def handle_request(req):
    if not isinstance(req, dict):
        return {'ok': False, 'error': 'Invalid request object'}

    installer = _load_profile_installer()
    action = req.get('action')

    if action == 'ping':
        env_profile = os.environ.get('SILVERFOX_TEST_PROFILE_DIR')
        profile_dir = env_profile if (env_profile and os.path.isdir(env_profile)) else installer.find_profile_dir()
        return {
            'ok': True,
            'version': HOST_VERSION,
            'profileDir': profile_dir
        }

    if action == 'installXpi':
        if req.get('profileDir'):
            return {'ok': False, 'error': 'Caller-supplied profileDir override is not permitted'}

        raw_b64 = req.get('xpiBase64', '')
        if not isinstance(raw_b64, str) or not raw_b64:
            return {'ok': False, 'error': 'Missing xpiBase64 payload'}

        try:
            xpi_bytes = base64.b64decode(raw_b64, validate=True)
        except Exception as exc:
            return {'ok': False, 'error': f'Invalid base64 payload: {exc}'}

        # Validate ZIP structure and extract Gecko ID from manifest.json
        manifest_gecko_id = None
        try:
            with zipfile.ZipFile(io.BytesIO(xpi_bytes), 'r') as zf:
                mf_info = zf.getinfo('manifest.json')
                if mf_info.file_size > MAX_MANIFEST_BYTES:
                    return {'ok': False, 'error': 'manifest.json exceeds 1 MB size limit'}
                with zf.open(mf_info) as mf:
                    raw_manifest = mf.read(MAX_MANIFEST_BYTES + 1)
                    if len(raw_manifest) > MAX_MANIFEST_BYTES:
                        return {'ok': False, 'error': 'manifest.json exceeds 1 MB size limit'}
                    manifest_data = json.loads(raw_manifest.decode('utf-8'))
                    if not isinstance(manifest_data, dict):
                        return {'ok': False, 'error': 'manifest.json must be a JSON object'}
                    bss = manifest_data.get('browser_specific_settings')
                    gecko = bss.get('gecko') if isinstance(bss, dict) else None
                    manifest_gecko_id = gecko.get('id') if isinstance(gecko, dict) else None
        except Exception as exc:
            return {'ok': False, 'error': f'Invalid .xpi archive: {exc}'}

        if not manifest_gecko_id:
            return {'ok': False, 'error': 'Missing browser_specific_settings.gecko.id in manifest.json'}

        gecko_id = manifest_gecko_id
        if (
            not isinstance(gecko_id, str)
            or '..' in gecko_id
            or not SAFE_GECKO_ID_RE.match(gecko_id)
        ):
            return {'ok': False, 'error': f'Invalid Gecko add-on ID: {gecko_id!r}'}
        if gecko_id.lower() in PROTECTED_GECKO_IDS:
            return {'ok': False, 'error': f'Refusing to overwrite protected add-on ID: {gecko_id!r}'}

        env_profile = os.environ.get('SILVERFOX_TEST_PROFILE_DIR')
        profile_dir = env_profile if (env_profile and os.path.isdir(env_profile)) else installer.find_profile_dir()
        if not profile_dir or not os.path.isdir(profile_dir) or os.path.islink(profile_dir):
            return {'ok': False, 'error': 'No active Firefox/LibreWolf/Waterfox profile directory found'}

        ext_dir = os.path.join(profile_dir, 'extensions')
        if os.path.islink(ext_dir):
            return {'ok': False, 'error': 'Refusing to write into symlinked extensions directory'}
        os.makedirs(ext_dir, exist_ok=True)

        real_ext_dir = os.path.realpath(ext_dir)
        dest_path = os.path.join(ext_dir, f'{gecko_id}.xpi')
        if os.path.islink(dest_path):
            return {'ok': False, 'error': 'Refusing to overwrite symlinked extension package'}
        if os.path.dirname(os.path.realpath(dest_path)) != real_ext_dir:
            return {'ok': False, 'error': 'Resolved package path escapes profile extensions directory'}
        tmp_path = None
        try:
            with tempfile.NamedTemporaryFile(
                mode='wb',
                dir=real_ext_dir,
                prefix=f'.{gecko_id}.',
                suffix='.tmp',
                delete=False
            ) as out_f:
                tmp_path = out_f.name
                out_f.write(xpi_bytes)
            os.replace(tmp_path, dest_path)
            tmp_path = None
        finally:
            if tmp_path and os.path.exists(tmp_path):
                try:
                    os.remove(tmp_path)
                except OSError:
                    pass

        return {
            'ok': True,
            'geckoId': gecko_id,
            'profileDir': profile_dir,
            'installedPath': dest_path
        }

    return {'ok': False, 'error': f'Unsupported action: {action!r}'}


def main():
    while True:
        try:
            msg = read_message()
            if msg is None:
                break
            reply = handle_request(msg)
            send_message(reply)
        except Exception as exc:
            try:
                send_message({'ok': False, 'error': str(exc)})
            except Exception:
                pass
            break


if __name__ == '__main__':
    main()
