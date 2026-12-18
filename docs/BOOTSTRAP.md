# Rebuild the offline voice payload

For the pinned Windows toolchain, pull request checks, and trusted dev build artifacts, see [Windows CI](CI.md).

The source ZIP does not duplicate the Whisper executable, DLLs or voice models. The app never downloads these at runtime. (The only runtime download is the optional Whisper large-v3-turbo model, started by the user in Preferences → Models & servers → On this PC, checked against the SHA-256 in `app/whisper-models.mjs` and saved in the user profile, not in the package.) Use either verified local release assets or the explicit build-time procedure below.

## Restore from an installed or unpacked release (no network)

Verify the release installer against its SHA256SUMS.txt, then install it or obtain the unpacked `resources/native/whisper` directory. From the source root, using Python 3.10+:

```powershell
py -3 tools/restore-whisper.py
# Or use a specific local payload folder:
py -3 tools/restore-whisper.py "C:\path\to\resources\native\whisper"
```

The default location is the per-user install. The restore tool checks every asset before copying and again after copying.

## Prepare an equivalent build-time payload from upstream

The URLs and upstream archive checksum are in `native/whisper/SOURCES.md` in the source directory. Download the pinned Windows CPU x64 ZIP and the two model files listed there into a scratch directory, only as an explicit build step. Check the upstream runtime ZIP against the digest in SOURCES.md before extracting it:

```powershell
$upstream = 'C:\path\to\scratch'
$zip = Join-Path $upstream 'whisper-bin-x64.zip'
$expected = 'd824b1e37599f882b396e73f1ee0bfd5d0529f700314c48311dcbd00b803321d'
if ((Get-FileHash $zip -Algorithm SHA256).Hash -ne $expected) { throw 'Wrong Whisper runtime archive' }
Expand-Archive -LiteralPath $zip -DestinationPath (Join-Path $upstream 'stage')
$payload = Join-Path $upstream 'stage\Release'
Copy-Item (Join-Path $upstream 'ggml-base.bin'), (Join-Path $upstream 'ggml-silero-v6.2.0.bin') $payload
py -3 tools/restore-whisper.py $payload
```

The restore command verifies the five runtime files and both models against `native/whisper/payload-sha256.json`. Stop if the checksum differs; do not substitute an unverified download. Continue below after restoration.

## Run and build from source

In a source checkout, start at the repository root. Use Node.js 24 LTS, npm, Git and network access for package installation. On Windows, from a terminal in the folder containing package.json:

```powershell
npm ci
npm test
npm run test:ui
npm run test:ui -- --migrated
npm run demo
# Close the demo before opening a live profile:
npm start
```

To rebuild the same installer, install NSIS 3.11 with makensis on PATH, then run:

```powershell
npm run pack:win
npm run setup:win
# Optional: verify NSIS and make the delivery ZIP one directory above source (Python 3.10+).
python tools/release.py
```

Use a clean source tree. The ZIP includes source, tests and documentation, so do not keep personal files in those folders. Hashes identify individual builds, not reproducible timestamps or proof of publisher identity. The unpacked program is in `dist\win-unpacked`; keep all the DLLs, resource and locale folders together. The per-user setup is under `dist`. Alternatively `npm run dist:win` uses the stock electron-builder NSIS target (different installer; use the EXE with `--demo` for demo mode). Signing is not configured. Do not use this preview as a production release.


Set `GLIDEBRIDGE_PREVIEWS` to a fresh Offline Demo smoke-test directory before `npm run setup:win` if you want the illustrated ZIP. The installer copies only the allowlisted PNGs. Leave it unset to omit them. Never include a personal profile. `python tools/release.py` also builds a separate source ZIP without speech binaries or screenshots. To create only that ZIP from a clean source checkout, run `python tools/source-release.py`.
