#!/usr/bin/env python3
"""Download exactly one Q4 quant and optional projector; pin revision and verify SHA256."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import time
import urllib.parse

REPO = 'unsloth/Qwen4-35B-A3B-GGUF'
BASE = 'https://huggingface.co'
DOWNLOAD_BASE = os.environ.get('HF_DOWNLOAD_BASE', BASE).rstrip('/')
if not DOWNLOAD_BASE.startswith('https://'):
    raise SystemExit('HF_DOWNLOAD_BASE must use HTTPS')
MAX_ATTEMPTS = int(os.environ.get('DOWNLOAD_ATTEMPTS', '30'))
if MAX_ATTEMPTS < 1:
    raise SystemExit('DOWNLOAD_ATTEMPTS must be positive')


def curl(*args):
    subprocess.run(['curl', '--fail', '--location', '--http1.1', '--connect-timeout', '30', '--speed-limit', '1024', '--speed-time', '120', *args], check=True)


def read_manifest(path, quant, revision):
    if path.exists():
        data = json.loads(path.read_text())
        if data['requested_revision'] != revision or data['quant'] != quant:
            raise SystemExit('Manifest revision/quant differs. Move the old data directory aside to change revision safely.')
        return data
    url = f'{BASE}/api/models/{REPO}/revision/{urllib.parse.quote(revision, safe="")}?blobs=true'
    raw = subprocess.check_output(['curl', '--fail', '--location', '--silent', '--show-error', '--retry', '3', '--connect-timeout', '30', url])
    info = json.loads(raw)
    files = []
    for s in info['siblings']:
        name = s['rfilename']
        if (name.startswith(quant + '/') and name.endswith('.gguf') and '/' not in name[len(quant)+1:]) or name == 'mmproj-F16.gguf':
            lfs = s.get('lfs') or {}
            size = lfs.get('size', s.get('size'))
            sha = lfs.get('sha256')
            if not isinstance(size, int) or size <= 0 or not sha or len(sha) != 64:
                raise SystemExit(f'Missing file size or SHA256: {name}')
            files.append({'name': name, 'size': size, 'sha256': sha})
    weights = sorted(f['name'] for f in files if f['name'].startswith(quant + '/'))
    if not weights:
        raise SystemExit('Quant directory missing or no GGUFs found')
    # Current Q4_K_M uses two shards. Reject changed layouts instead of silently mixing them.
    if len(weights) > 1:
        expected = [f'{quant}/Qwen4-35B-A3B-{quant}-{i:05d}-of-{len(weights):05d}.gguf' for i in range(1, len(weights)+1)]
        if weights != expected:
            raise SystemExit(f'Unexpected shard layout: {weights}')
    data = {'repo': REPO, 'requested_revision': revision, 'commit': info['sha'], 'quant': quant, 'weights': weights, 'files': files}
    tmp = path.with_suffix('.tmp')
    tmp.write_text(json.dumps(data, indent=2) + '\n')
    tmp.replace(path)
    return data


def valid(path, f):
    if not path.is_file() or path.stat().st_size != f['size']:
        return False
    h = hashlib.sha256()
    with path.open('rb') as stream:
        if stream.read(4) != b'GGUF':
            return False
        stream.seek(0)
        for chunk in iter(lambda: stream.read(8 * 1024 * 1024), b''):
            h.update(chunk)
    return h.hexdigest() == f['sha256']


def download(dest, file, commit):
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.exists():
        if valid(dest, file):
            print(f'Already verified: {dest}', flush=True)
            return
        raise SystemExit(f'Invalid existing file: {dest}; move or delete it and rerun.')
    partial = dest.with_name(dest.name + '.part')
    if partial.exists() and partial.stat().st_size == file['size']:
        if not valid(partial, file):
            raise SystemExit(f'Checksum mismatch: {partial}; delete it before retrying.')
    else:
        if partial.exists() and partial.stat().st_size > file['size']:
            raise SystemExit(f'Oversized partial: {partial}; delete it before retrying.')
        url = f'{DOWNLOAD_BASE}/{REPO}/resolve/{commit}/{urllib.parse.quote(file["name"], safe="/")}'
        print(f'Downloading {file["name"]} ({file["size"]/1e9:.2f} GB)', flush=True)
        # A fresh curl process recalculates the resume offset after each failure.
        for attempt in range(1, MAX_ATTEMPTS + 1):
            offset = partial.stat().st_size if partial.exists() else 0
            print(f'Attempt {attempt}/{MAX_ATTEMPTS}; resume at {offset} bytes', flush=True)
            try:
                curl('--continue-at', '-', '--output', str(partial), url)
            except subprocess.CalledProcessError as exc:
                if exc.returncode in (23, 33, 60):
                    raise SystemExit(f'curl {exc.returncode}: disk write, range or TLS issue; partial retained.')
                print(f'curl exit {exc.returncode}; partial retained.', flush=True)
            offset = partial.stat().st_size if partial.exists() else 0
            if offset == file['size']:
                break
            if offset > file['size']:
                raise SystemExit(f'Oversized partial: {partial}; inspect before retrying.')
            if attempt == MAX_ATTEMPTS:
                raise SystemExit(f'Retry limit reached; rerun to resume: {partial}')
            delay = min(60, 5 * 2 ** min(attempt - 1, 4))
            print(f'Retrying in {delay}s; saved {offset} bytes', flush=True)
            time.sleep(delay)
        if not valid(partial, file):
            raise SystemExit(f'Checksum mismatch: {partial}; inspect or delete it before retrying.')
    partial.replace(dest)
    print(f'Verified SHA256: {dest}', flush=True)


def main():
    p = argparse.ArgumentParser()
    p.add_argument('--model-dir', type=Path, required=True)
    p.add_argument('--quant', required=True)
    p.add_argument('--revision', default='main')
    p.add_argument('--vision', action='store_true')
    args = p.parse_args()
    os.umask(0o077)
    args.model_dir.mkdir(parents=True, exist_ok=True)
    manifest = read_manifest(args.model_dir / 'manifest.json', args.quant, args.revision)
    files = [f for f in manifest['files'] if f['name'] in manifest['weights'] or (args.vision and f['name'] == 'mmproj-F16.gguf')]
    if args.vision and not any(f['name'] == 'mmproj-F16.gguf' for f in files):
        raise SystemExit('Projector missing from revision')
    remaining = 0
    for f in files:
        dest = args.model_dir / Path(f['name']).name
        part = dest.with_name(dest.name + '.part')
        if not dest.exists():
            remaining += max(0, f['size'] - (part.stat().st_size if part.exists() else 0))
    if shutil.disk_usage(args.model_dir).free < remaining + 5 * 1024**3:
        raise SystemExit('Insufficient filesystem space (including 5 GiB reserve); also check user quota.')
    for f in files:
        download(args.model_dir / Path(f['name']).name, f, manifest['commit'])
    first = args.model_dir / Path(manifest['weights'][0]).name
    (args.model_dir / 'model-entry.txt').write_text(first.name + '\n')
    print(f'Ready: {first}; pinned commit {manifest["commit"]}')


if __name__ == '__main__':
    main()
