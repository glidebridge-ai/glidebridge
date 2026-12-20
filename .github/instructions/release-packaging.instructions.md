---
applyTo: "tools/**,.github/workflows/**,package.json"
---

# Build, Release and CI

## TL;DR
Packaging, installer, release ZIPs, pinned inputs and the CI workflow.
- Flow: `npm run pack:win` → `npm run setup:win` (`tools/installer.cjs`) → `python tools/release.py`. No code signing.
- Build inputs (Node, Electron, NSIS, whisper) are pinned and SHA-256 checked in `tools/windows-inputs.py`; never swap in an unverified file.
- Only the `release` CI job can write, and it only makes a **draft**.
- **Open the full file when:** you change `package.json` `build`, `tools/`, the workflow or a pin, or add files under `app/`, `ui/`, `native/` or `tests/` (the source ZIP can miss them silently).

## Overview
Release tooling is Python and CommonJS (`tools/*.py`, `tools/*.cjs`), plus the NSIS template `tools/setup.nsi` and the installer script `tools/install.ps1`. `tools/smoke.mjs` is the ESM smoke driver. The app itself is plain JS (see the [root map](../copilot-instructions.md)). The unsigned per-user NSIS installer, a Windows ZIP and a source ZIP are the outputs. Design and user steps: `docs/CI.md`, `docs/BOOTSTRAP.md`.

## Where to Look
| Question / task | Start here |
|---|---|
| What goes into the app package, excluded vendor files, extra resources | `package.json` (`build`: `files`, `extraResources`, `win`, `nsis`) |
| Build the installer | `tools/installer.cjs`, template `tools/setup.nsi` (`@files`, `@dirs`, `@version`) |
| Check the unpacked package | `tools/verify-package.cjs` (`verifyPackage`, `stagePreviews`) |
| Delivery ZIP and source ZIP | `tools/release.py`, `tools/source-release.py` (`fixed`, `patterns`) |
| Pinned versions and hashes | `tools/windows-inputs.py` (`NODE_VERSION`, `ELECTRON_VERSION`, `NSIS_VERSION`, `WHISPER_VERSION`, `VOICE_MANIFEST_SHA`, `Asset`) |
| Restore the whisper files from an install | `tools/restore-whisper.py`, `native/whisper/payload-sha256.json` |
| CI jobs and release | `.github/workflows/windows.yml` (`fixture-tests`, `installer`, `release`) |
| User one-line install | `tools/install.ps1` |
| Guard tests for downloads and archives | `tests/windows_inputs_test.py` |
| Release notes, previous release, source ZIP size rule tests | `docs/RELEASE_NOTES.md`, `tools/release-notes.py` (`parse`, `previous`, `render`, `--strict`), `tests/release_notes_test.py`; skill [new-release](../skills/new-release/SKILL.md) |

**Search scope:** `tools/`, `.github/workflows/`, `package.json`, `docs/CI.md`. Skip `node_modules/` and the dist build output (git-ignored).

## Architecture
**Build flow**
1. `npm run pack:win` runs `electron-builder --win dir --x64 --publish never`. It writes dist\win-unpacked (build output). `package.json` `build.files` packs `app/**`, `ui/**`, `vendor/siwc/**` and `vendor/mermaid/**`, and excludes `vendor/siwc` `.map` and `.ts` files. `extraResources` copies the whole `native` folder, `vendor/siwc/LICENSE` and `vendor/siwc/THIRD_PARTY_NOTICES.md` (to notices), the root MIT `LICENSE`, `README.md`, and `docs` `.md`/`.txt` files. `win.signAndEditExecutable` is `false`.
2. `npm run setup:win` runs `tools/installer.cjs`. It calls `verifyPackage`, sets the exe icon and version with `resedit`/`pe-library`, fills `tools/setup.nsi`, writes the filled script to dist/private-setup.nsi, then runs makensis (`MAKENSIS` env var, else `makensis` on PATH). The installer is per-user (`RequestExecutionLevel user`) and named `Glidebridge-<version>-Setup-x64.exe`.
3. `python tools/release.py` runs `tools/verify-package.cjs`, checks the NSIS stream, CRC and every payload file, then runs `tools/source-release.py`. It writes two ZIPs in the **parent** of the repo: `Glidebridge-<version>-Windows-x64.zip` and `Glidebridge-<version>-Source.zip`.
4. `npm run dist:win` is the stock electron-builder NSIS target. It is an alternative; `tools/release.py` expects the `setup:win` output.

**Pinned inputs.** `tools/windows-inputs.py` takes `node` or `runtime` plus a new directory (optional `--downloads` for a local cache). It checks the SHA-256 of each download before unpacking, accepts HTTPS only, rejects unsafe archive paths, and never runs what it downloads. `runtime` stages Electron, NSIS and the whisper files (into git-ignored `native/whisper`). It also fails if the `package-lock.json` Electron version differs from `ELECTRON_VERSION`. The Node version is also in `.nvmrc`.

**Whisper payload.** Not in Git: `.gitignore` ignores `native/whisper/*.bin`, `native/whisper/*.dll` and every `*.exe` (so `whisper-cli.exe` too). Tracked: the licenses, `native/whisper/SOURCES.md`, `native/whisper/SHA256SUMS` and `native/whisper/payload-sha256.json` (the digest list). `tools/restore-whisper.py` copies files from the resources\native\whisper folder of an installed or unpacked app and verifies each against it. The runtime use of whisper is in [voice-speech](voice-speech.instructions.md).

**CI** (`.github/workflows/windows.yml`):
- Pull requests to `main`/`dev`: `fixture-tests` only (`npm test` and the Python guard tests on `windows-2022`). No artifacts.
- Push to `dev`, `workflow_dispatch`, or a `v*` tag: the `installer` job also runs. It runs the smoke test fresh and with `--migrated`, then `pack:win`, `setup:win` and `tools/release.py`. Artifacts (ZIPs, installer, a receipt) are kept 7 days. On `dev` pushes they are uploaded only for a private repo or when repo variable `GLIDEBRIDGE_PUBLIC_TEST_ARTIFACTS` is `true`.
- `workflow_dispatch` or a `v*` tag: the `release` job (the only one with `contents: write`, plus attestation permissions) makes a **draft** release with the installer, both ZIPs, an SPDX SBOM (a warning if the dependency graph is off), and SHA256SUMS.txt. A build provenance attestation is added on public repos. A pushed tag must equal `v` + `package.json` `version`. A published release cannot be updated; bump the version. The draft is a pre-release by default (always for tag pushes); a re-run updates an existing draft.
- Release notes: the `installer` job checks out with `fetch-depth: 0` and first runs `tools/release-notes.py --strict` on a manual run or tag (missing section → fail; on `dev` pushes only a warning). It writes this version's section and the previous release (older section or `v*` tag) to the job summary and to `glidebridge-release-notes.md` in the checks artifact. The `release` job downloads that artifact (it still does not check out code) and puts it at the top of `notes.md`.
- `tools/install.ps1` downloads the newest non-draft release and checks the installer against SHA256SUMS.txt before running it.

## Patterns & Conventions
- Release scripts stop if assertions are off (`if not __debug__`). Do not run them with `python -O`.
- Pins are repeated in several files; change them together. Electron: `tools/windows-inputs.py` (`ELECTRON_VERSION`), `package.json` (`devDependencies`) and `package-lock.json` (`tools/windows-inputs.py` fails if the lockfile differs). Node: `tools/windows-inputs.py` (`NODE_VERSION`) and `.nvmrc`; no script checks that these two agree. NSIS: `NSIS_VERSION` and the `v3.11` check in `.github/workflows/windows.yml`.
- Workflow actions are pinned by commit SHA. The `installer` job also checks makensis is exactly `v3.11`.
- CI runs `npm ci --ignore-scripts` and sets `ELECTRON_SKIP_BINARY_DOWNLOAD`, so Electron comes from the verified ZIP (`GLIDE_ELECTRON_DIST`, `ELECTRON_OVERRIDE_DIST_PATH`, and `--config.electronDist` for pack). Keep this when editing the workflow.
- Keep the workflow's job permissions minimal. Do not give `fixture-tests` or `installer` write access, and do not let `release` check out or run project code.
- Never disable a hash check or "fix" a mismatch by using another binary.

## Integration Points
- `tools/smoke.mjs` is the smoke driver behind `npm run test:ui`. See [testing-demo](testing-demo.instructions.md) for what it checks.
- `native/` content is shipped and checked as is. Helper code rules: [native-helpers](native-helpers.instructions.md).
- Telemetry and data rules for artifacts: [telemetry-privacy](telemetry-privacy.instructions.md).
- The vendored `vendor/siwc` license limits use: [model-providers](model-providers.instructions.md).
- Other areas: [agent-loop](agent-loop.instructions.md), [desktop-actions](desktop-actions.instructions.md), [live-mode](live-mode.instructions.md), [renderer-ipc](renderer-ipc.instructions.md).

## Build & Test
Prerequisites: the Node version in the root map (`package.json` `engines`), Windows, makensis 3.11. Steps and the local repeat of CI are in `docs/CI.md`.
- `npm ci`, `npm test`, `python -B -m unittest discover -s tests -p "*_test.py"` (the CI fixture checks), `python tools/release-notes.py --strict`.
- Packaging: `npm run pack:win`, `npm run setup:win`, `python tools/release.py`. Source ZIP only: `python tools/source-release.py`.
- Pins: `python tools/windows-inputs.py node <new-dir>` and `... runtime <new-dir>`. The destination must not exist yet.
- Restore whisper from an install: `py -3 tools/restore-whisper.py [payload-dir]`.
- Install/uninstall, signing and real-PC behaviour are not tested by CI.

## Important Notes
**New files: does a list need updating?**
- `tools/verify-package.cjs` walks `app`, `ui`, `vendor/siwc` (`.js`/`.json` only) and `vendor/mermaid` recursively and compares each file with the ASAR. A new file there needs no list change. A file under `native/` must match the `native` check: `native/<name>.cs`, or a listed `native/whisper` file. Anything else (another extension, a new subfolder) fails `verifyPackage`.
- `tools/source-release.py` uses the `fixed` list and `patterns` globs, and does **not** fail on files it does not list. These are included automatically: `app/*.mjs`, `app/*.cjs`, `app/providers/*.mjs`, `ui/*.html`/`*.css`/`*.js`, `native/*.cs`, `tests/*.mjs`, `tests/*.cs`, `tests/*_test.py`, `tools/*.mjs`/`*.cjs`/`*.nsi`/`*.py`, and `docs/**/*.md`/`*.txt`. These are **not** included unless you edit `tools/source-release.py`: a new `app/` subfolder, other `ui/` file types (only three icon/SVG files are in `fixed`), other `tests/*.py` names, `tools/install.ps1`, other `.github` files, and `docs` images. Members must be UTF-8, under 512 KB and not binary (except `.ico`); the only larger member is `vendor/mermaid/mermaid.min.js`, pinned by size and SHA-256 in `LARGE` (update it together with `vendor/mermaid/SOURCE.md`), and hidden paths other than `.gitignore` and `.github/workflows/windows.yml` are rejected.
- `tools/release.py` compares the Windows ZIP's source folder with the source ZIP only, not with Git. A file missing from the source ZIP is not caught.
- A new Python guard test must be named `tests/*_test.py`; then the workflow `unittest` command and the `tools/source-release.py` patterns pick it up.

**Pinned-manifest triple check.** The whisper manifest is checked in three places: `VOICE_MANIFEST_SHA` in `tools/windows-inputs.py`, a hard-coded hash in `tools/verify-package.cjs`, and a count of 7 in `tools/release.py`. A change to the payload needs all three updated, plus `native/whisper/SOURCES.md` and `SHA256SUMS`.

**Other gotchas**
- The installer deletes files by a list built from dist\win-unpacked; names with `"`, `$` or line breaks are rejected.
- Pins make the recipe repeatable; the installer bytes are not promised identical across runs.
- Nothing is code-signed. Keep the "unsigned" wording in the release notes (`.github/workflows/windows.yml`) and the START HERE.txt text in `tools/release.py`.
- Do not publish a release from CI. A maintainer reviews the draft and publishes it.

## See Also
- [Root map](../copilot-instructions.md), `docs/CI.md`, `docs/BOOTSTRAP.md`, `native/whisper/SOURCES.md`.

## Version Notes
Verified at HEAD `8c5840f`. Re-check when changed: versions in `tools/windows-inputs.py` and `package.json` (`devDependencies`, `engines`), `.nvmrc`; globs in `tools/source-release.py` (`patterns`, `fixed`); `build` in `package.json`; job conditions in `.github/workflows/windows.yml`.
