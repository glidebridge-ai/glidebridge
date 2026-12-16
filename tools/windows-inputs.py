"""Prepare SHA-256-pinned Windows build inputs; never install or execute them."""

import argparse
from contextlib import contextmanager
from dataclasses import dataclass
import hashlib
import json
from pathlib import Path
import re
import shutil
import stat
import tempfile
import time
from urllib.error import URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener
from zipfile import BadZipFile, ZipFile

ROOT = Path(__file__).resolve().parents[1]
NODE_VERSION = "24.24.0"
ELECTRON_VERSION = "42.11.4"
NSIS_VERSION = "3.11"
WHISPER_VERSION = "1.8.3"
MODEL_MAX_BYTES = 160 * 1024**2
VOICE_MANIFEST_SHA = "0a84b7d47144bd71c571e6805f8c96fc67a92f65c0103c847e5396b45a96f152"
VOICE_EXECUTABLES = ("ggml-base.dll", "ggml-cpu.dll", "ggml.dll", "whisper-cli.exe", "whisper.dll")
VOICE_MODELS = {
    "ggml-base.bin": "ggerganov/whisper.cpp/resolve/0b364b566045a405be7225ee1e415a073e04da77/ggml-base.bin",
    "ggml-silero-v6.2.0.bin": "ggml-org/whisper-vad/resolve/9ffd54a1e1ee413ddf265af9913beaf518d1639b/ggml-silero-v6.2.0.bin",
}


@dataclass(frozen=True)
class Asset:
    name: str
    url: str
    sha256: str
    max_bytes: int


NODE = Asset(f"node-v{NODE_VERSION}-win-x64.zip",
    f"https://nodejs.org/dist/v{NODE_VERSION}/node-v{NODE_VERSION}-win-x64.zip",
    "97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc", 80 * 1024**2)
ELECTRON = Asset(f"electron-v{ELECTRON_VERSION}-win32-x64.zip",
    f"https://github.com/electron/electron/releases/download/v{ELECTRON_VERSION}/electron-v{ELECTRON_VERSION}-win32-x64.zip",
    "0db8fd8d1cd0366b90161480d332527cf427eef953891ae3e067606a572f46c4", 200 * 1024**2)
NSIS = Asset(f"nsis-{NSIS_VERSION}.zip",
    f"https://downloads.sourceforge.net/project/nsis/NSIS%203/{NSIS_VERSION}/nsis-{NSIS_VERSION}.zip",
    "c7d27f780ddb6cffb4730138cd1591e841f4b7edb155856901cdf5f214394fa1", 8 * 1024**2)
WHISPER = Asset("whisper-bin-x64.zip",
    f"https://github.com/ggml-org/whisper.cpp/releases/download/v{WHISPER_VERSION}/whisper-bin-x64.zip",
    "d824b1e37599f882b396e73f1ee0bfd5d0529f700314c48311dcbd00b803321d", 12 * 1024**2)


def valid_url(url):
    parts = urlsplit(url)
    return parts.scheme == "https" and bool(parts.hostname) and parts.username is None and parts.password is None


class HttpsOnly(HTTPRedirectHandler):
    def redirect_request(self, request, fp, code, msg, headers, newurl):
        if not valid_url(newurl):
            raise ValueError("Asset download redirected outside HTTPS")
        return super().redirect_request(request, fp, code, msg, headers, newurl)


def real_file(path):
    return path.is_file() and not path.is_symlink()


def copy_buffered(src, dst, limit=None, deadline=None):
    digester = hashlib.sha256()
    size = 0
    while chunk := src.read(1024 * 1024):
        size += len(chunk)
        if limit is not None and size > limit:
            raise ValueError("Input size exceeds expected maximum")
        if deadline is not None and time.monotonic() > deadline:
            raise ValueError("Asset download exceeded time limit")
        digester.update(chunk)
        if dst is not None:
            dst.write(chunk)
    return size, digester.hexdigest()


def digest(path):
    if not real_file(path):
        raise ValueError(f"Expected a regular file: {path.name}")
    with path.open("rb") as stream:
        return copy_buffered(stream, None)[1]


@contextmanager
def open_https(asset):
    if not valid_url(asset.url):
        raise ValueError("Asset URL must be HTTPS")
    opener = build_opener(HttpsOnly())
    request = Request(asset.url, headers={"User-Agent": "Glidebridge-Build/1", "Accept-Encoding": "identity"})
    with opener.open(request, timeout=30) as reply:
        if reply.status != 200 or not valid_url(reply.url):
            raise ValueError("Expected a successful HTTPS download")
        yield reply


def obtain(asset, folder, downloads=None):
    """Hash the staged bytes before their first use as an archive or model."""
    path = folder / asset.name
    if downloads is not None:
        cached = downloads / asset.name
        if not real_file(cached):
            raise ValueError(f"Missing offline input: {asset.name}")
        with cached.open("rb") as stream, path.open("xb") as output:
            size, actual = copy_buffered(stream, output, asset.max_bytes)
    else:
        for attempt in range(3):
            try:
                with open_https(asset) as stream, path.open("wb") as output:
                    size, actual = copy_buffered(stream, output, asset.max_bytes, time.monotonic() + 300)
                break
            except (URLError, OSError, TimeoutError) as exc:
                # Don't print redirect URLs (short-lived signed download links).
                if attempt == 2:
                    raise ValueError(f"Unable to download {asset.name}: {type(exc).__name__}") from None
                time.sleep(attempt + 1)
    if size == 0 or actual != asset.sha256:
        raise ValueError(f"SHA-256 mismatch for {asset.name}; do not substitute another file")
    print(f"Verified {asset.name}: {actual}")
    return path


_RESERVED = re.compile(r"(?:CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³])(?:\.|$)", re.I)
_UNSAFE = re.compile(r'[\x00-\x1f\x7f<>:"\\|?*]')


def archive_entries(archive, max_expanded):
    """Preflight all members on any platform using Windows path rules."""
    files = {}
    dirs = set()
    record = {}
    seen = set()
    expanded = 0
    infos = archive.infolist()
    if len(infos) > 10000:
        raise ValueError("Archive has too many entries")
    for info in infos:
        name = info.orig_filename
        parts = tuple((name[:-1] if info.is_dir() else name).split("/"))
        mode = stat.S_IFMT(info.external_attr >> 16)
        if (len(parts) > 24 or any(
                not part or part in {".", ".."} or len(part) > 180
                or part.endswith((" ", ".")) or _UNSAFE.search(part) or _RESERVED.match(part)
                for part in parts)
                or info.external_attr & 0x400  # Windows reparse point
                or mode not in (0, stat.S_IFDIR if info.is_dir() else stat.S_IFREG)
                or info.flag_bits & 1 or (info.is_dir() and info.file_size)):
            raise ValueError("Archive member has an unsafe path or type")
        key = tuple(p.casefold() for p in parts)
        if key in seen:
            raise ValueError("Archive has duplicate Windows paths")
        seen.add(key)
        for i in range(1, len(parts)+1):
            subkey = key[:i]
            prefix = parts[:i]
            if record.setdefault(subkey, prefix) != prefix:
                raise ValueError("Archive has case-conflicting paths")
            if i < len(parts) or info.is_dir():
                dirs.add(subkey)
        if not info.is_dir():
            files[key] = (parts, info)
        expanded += info.file_size
        if expanded > max_expanded:
            raise ValueError("Archive exceeds extraction size budget")
    if dirs.intersection(files):
        raise ValueError("Archive has a file/directory conflict")
    return {"/".join(parts): info for parts, info in files.values()}


def unpack(source, output, *, max_expanded, prefix="", selected=None, optional_prefix=False):
    """Unpack into a new directory. The caller must verify source first."""
    with ZipFile(source) as archive:
        choices = archive_entries(archive, max_expanded)
        if selected is not None:
            if not set(selected).issubset(choices):
                raise ValueError("Archive is missing one or more pinned files")
            choices = {name: choices[name] for name in selected}
        if not choices:
            raise ValueError("Archive contains no files to extract")
        if prefix and not all(name.startswith(prefix) for name in choices):
            if not optional_prefix or any(name.startswith(prefix) for name in choices):
                raise ValueError("Archive has an unexpected layout")
            prefix = ""
        output.mkdir()
        for name, info in choices.items():
            path = output.joinpath(*name[len(prefix):].split("/"))
            path.parent.mkdir(parents=True, exist_ok=True)
            # Never use extractall: .open reads only the checked table above,
            # and exclusive creation catches any additional Windows aliases.
            with archive.open(info) as stream, path.open("xb") as dest:
                size, _ = copy_buffered(stream, dest, info.file_size)
                if size != info.file_size:
                    raise ValueError("Archive member size mismatch")


def voice_manifest(directory):
    manifest = json.loads((directory / "payload-sha256.json").read_text(encoding="utf-8"))
    canonical = json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode()
    if (set(manifest) != set(VOICE_EXECUTABLES) | set(VOICE_MODELS)
            or hashlib.sha256(canonical).hexdigest() != VOICE_MANIFEST_SHA):
        raise ValueError("Unexpected speech payload digest manifest")
    checksums = {}
    for line in (directory / "SHA256SUMS").read_text(encoding="utf-8").splitlines():
        value, key = line.split()
        if key in checksums:
            raise ValueError("Duplicate speech checksum")
        checksums[key] = value
    if checksums != manifest:
        raise ValueError("Speech checksum files disagree")
    return manifest


def prepare_node(target, scratch, downloads):
    unpack(obtain(NODE, scratch, downloads), target, prefix=NODE.name[:-4] + "/",
           max_expanded=400 * 1024**2)
    for name in ("node.exe", "npm.cmd"):
        if not real_file(target / name):
            raise ValueError(f"Pinned Node archive is missing {name}")


def prepare_electron(target, scratch, downloads):
    unpack(obtain(ELECTRON, scratch, downloads), target, max_expanded=600 * 1024**2)
    if not real_file(target / "electron.exe"):
        raise ValueError("Pinned Electron archive is missing electron.exe")


def prepare_nsis(target, scratch, downloads):
    unpack(obtain(NSIS, scratch, downloads), target, prefix=NSIS.name[:-4]+"/",
           optional_prefix=True, max_expanded=48 * 1024**2)
    for rel in ("makensis.exe", "Include/x64.nsh", "Stubs/zlib_solid-x86-unicode"):
        if not real_file(target / rel):
            raise ValueError(f"Pinned NSIS archive is missing {rel}")


def prepare_voice(target, scratch, downloads):
    expected = voice_manifest(target)
    payload = scratch / "speech"
    unpack(obtain(WHISPER, scratch, downloads), payload, prefix="Release/",
           selected=["Release/" + name for name in VOICE_EXECUTABLES], max_expanded=40 * 1024**2)
    for name, suffix in VOICE_MODELS.items():
        asset = Asset(name, "https://huggingface.co/" + suffix, expected[name], MODEL_MAX_BYTES)
        shutil.move(obtain(asset, scratch, downloads), payload / name)
    if set(p.name for p in payload.iterdir()) != expected.keys():
        raise ValueError("Unexpected speech payload")
    for name, sha in expected.items():
        # Verify everything before copying anything. Never overwrite a local
        # package with a different hash; use a clean trusted checkout instead.
        if digest(payload / name) != sha:
            raise ValueError(f"Bad voice payload: {name}")
        dest = target / name
        if (dest.exists() or dest.is_symlink()) and digest(dest) != sha:
            raise ValueError(f"Existing speech asset has a different hash: {name}")
    for name, sha in expected.items():
        dest = target / name
        if not dest.exists():
            with (payload / name).open("rb") as stream, dest.open("xb") as output:
                _, actual = copy_buffered(stream, output)
            if actual != sha:
                raise ValueError(f"Could not stage verified voice payload: {name}")
    print(f"Verified all {len(expected)} voice payload digests plus the pinned manifest")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("target", choices=("node", "runtime"))
    parser.add_argument("destination", type=Path, help="new, private local directory")
    parser.add_argument("--downloads", type=Path, help="use only these locally cached downloads, still checked")
    args = parser.parse_args()
    try:
        lock = json.loads((ROOT / "package-lock.json").read_text(encoding="utf-8"))
        if lock["packages"]["node_modules/electron"]["version"] != ELECTRON_VERSION:
            raise ValueError("Electron lockfile pin and Windows archive must agree")
        destination = args.destination.absolute()
        with tempfile.TemporaryDirectory(prefix="glide-inputs-", dir=destination.parent) as tmp:
            scratch = Path(tmp)
            if args.target == "node":
                prepare_node(destination, scratch, args.downloads)
            else:
                destination.mkdir()
                prepare_electron(destination / "electron", scratch, args.downloads)
                prepare_nsis(destination / "nsis", scratch, args.downloads)
                prepare_voice(ROOT / "native" / "whisper", scratch, args.downloads)
    except (ValueError, OSError, BadZipFile) as exc:
        parser.exit(1, f"Windows build inputs not ready: {exc}\n")


if __name__ == "__main__":
    main()
