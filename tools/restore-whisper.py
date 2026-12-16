"""Restore the pinned offline voice payload from a separately verified installation."""
from pathlib import Path, PurePosixPath
import argparse, hashlib, json, os, shutil

root = Path(__file__).resolve().parents[1]
target_root = root / 'native' / 'whisper'
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('installed_payload', nargs='?', type=Path,
    default=Path(os.environ.get('LOCALAPPDATA','')) / 'Programs' / 'Glidebridge' / 'resources' / 'native' / 'whisper')
source_root = parser.parse_args().installed_payload.resolve()
if source_root == target_root.resolve():
    raise SystemExit('Select a separate installed or unpacked resources/native/whisper folder.')

def sha(path):
    h=hashlib.sha256()
    with path.open('rb') as f:
        while chunk:=f.read(1024*1024):
            h.update(chunk)
    return h.hexdigest()

manifest = json.loads((target_root / 'payload-sha256.json').read_text(encoding='utf-8'))
pairs = []
for rel, expected in manifest.items():
    path = PurePosixPath(rel)
    if path.is_absolute() or '..' in path.parts or ':' in rel or chr(92) in rel:
        raise SystemExit('Invalid payload manifest path')
    source, dest = source_root.joinpath(*path.parts), target_root.joinpath(*path.parts)
    if not source.is_file() or sha(source) != expected:
        raise SystemExit(f'Missing or wrong release payload: {source}')
    pairs.append((source, dest, expected))
for source, dest, expected in pairs:
    dest.parent.mkdir(parents=True,exist_ok=True)
    shutil.copyfile(source,dest)
    if sha(dest) != expected:
        raise SystemExit(f'Copied file failed verification: {dest}')
print(f'Restored and verified {len(pairs)} offline payload files.')
