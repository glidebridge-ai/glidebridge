# Windows checks and test packages

The workflow is defined in [windows.yml](../.github/workflows/windows.yml). It never signs or installs anything. A manual run or a pushed `v*` tag prepares a **draft** GitHub Release; a maintainer reviews and publishes it.

- Pull requests into `dev` or `main` run fixture tests on a fresh GitHub-hosted Windows Server 2022 x64 runner. They get no configured secrets, use a read-only repository token that checkout does not persist, and upload no artifacts. Keep fork workflow secret and write-token access disabled in repository settings.
- A push to `dev` that passes the fixtures runs the app's fresh and migrated **Offline Demo** smoke tests and builds the unsigned packages in another fresh VM. The demo uses simulated screenshots, mic, desktop, PowerShell, and model responses. No actual desktop control, login, microphone, published Release, or installer execution occurs. A failed smoke test stops package delivery.
- **Release:** either push a tag that matches `package.json` (for example `git tag v0.3.0 && git push origin v0.3.0`), or open **Actions → Windows checks → Run workflow**, pick a branch and choose whether it is a pre-release (default: yes; tag pushes are always pre-releases). The run does the fixture tests, the Offline Demo smoke tests and the unsigned build. Then a separate `release` job, the only job with write access, prepares a **draft** release `v<package.json version>` with the unsigned `Setup-x64.exe`, both ZIPs, an SPDX SBOM from the dependency graph (skipped with a warning when the graph is off) and `SHA256SUMS.txt`. On a public repository it also adds a GitHub build provenance attestation (`gh attestation verify <file> --repo glidebridge-ai/glidebridge`). Re-running updates the same draft; once published, the version must be bumped. Open **Releases**, review the draft and click **Publish**. A published release on a public repository is public: confirm the audience and the [license](../vendor/siwc/LICENSE) first.
- **Release notes:** [RELEASE_NOTES.md](RELEASE_NOTES.md) has one section per version, newest first (`## X.Y.Z — YYYY-MM-DD` or `Unreleased`). The `installer` job first runs `python tools/release-notes.py --strict` (it checks out the full history for the `v*` tags). It writes this version's notes and the previous release (the next older version in the file or in the `v*` tags, with its notes and a link to its release page) to the job summary and to `glidebridge-release-notes.md` in the receipt artifact. A manual run or a tag build fails at once when the version has no section; a `dev` push only warns. The `release` job puts that file at the top of the draft release body, before the download and checksum text. To prepare a version, use the repository skill [new-release](../.github/skills/new-release/SKILL.md).
- **One-line install** for users, after a release is published: `irm https://raw.githubusercontent.com/glidebridge-ai/glidebridge/main/tools/install.ps1 | iex`. The [script](../tools/install.ps1) takes the newest non-draft release, checks the installer against its `SHA256SUMS.txt` and runs the per-user setup.
- For a successful private `dev` run, open **Actions → Windows checks → run → Artifacts** and download the Windows test package. It contains the Windows ZIP, the independent source ZIP, and, in a separate small artifact, a verification receipt. Only those files are uploaded. They expire after seven days. On a public repository, packages build but artifacts are off unless a maintainer deliberately sets the repo variable `GLIDEBRIDGE_PUBLIC_TEST_ARTIFACTS` to `true` after confirming the intended audience and [license](../vendor/siwc/LICENSE).

Extract the outer Actions archive, then read `START HERE.txt` inside the Windows ZIP. Verify the installer against `SHA256SUMS.txt`. The setup file is unsigned and these checks do not establish Windows 11 install/input behavior, speech quality, or account access. Use [the Windows acceptance checklist](BENCHMARK.md) for that.

## Exact build inputs

The [input bootstrap](../tools/windows-inputs.py) verifies SHA-256 before extracting any ZIP, rejects unsafe Windows paths and links, and independently checks all five speech binaries/DLLs and both model files against the canonical [asset manifest](../native/whisper/payload-sha256.json). It never runs a downloaded program itself. The build uses `npm ci --ignore-scripts` and the lockfile. The Windows runner supplies PowerShell and Python 3.12; its image is rolling. Pinned inputs make the recipe repeatable, not a promise of byte-identical installers across runs.

| Input | Publisher | SHA-256 of downloaded archive |
|---|---|---|
| Node.js 24.24.0 x64 | [Node.js release](https://nodejs.org/en/blog/release/v24.24.0) | `97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc` |
| Electron 42.11.4 x64 | [Electron release](https://github.com/electron/electron/releases/tag/v42.11.4) | `0db8fd8d1cd0366b90161480d332527cf427eef953891ae3e067606a572f46c4` |
| NSIS 3.11 portable | [NSIS release asset](https://sourceforge.net/projects/nsis/files/NSIS%203/3.11/nsis-3.11.zip/download) | `c7d27f780ddb6cffb4730138cd1591e841f4b7edb155856901cdf5f214394fa1` |
| whisper.cpp 1.8.3 CPU x64 | [whisper.cpp release](https://github.com/ggml-org/whisper.cpp/releases/tag/v1.8.3) | `d824b1e37599f882b396e73f1ee0bfd5d0529f700314c48311dcbd00b803321d` |

The model URLs include the publisher's exact file revisions: [multilingual base](https://huggingface.co/ggerganov/whisper.cpp/blob/0b364b566045a405be7225ee1e415a073e04da77/ggml-base.bin) and [Silero v6.2.0](https://huggingface.co/ggml-org/whisper-vad/commit/9ffd54a1e1ee413ddf265af9913beaf518d1639b). The action pins are [checkout v7.0.1](https://github.com/actions/checkout/commit/3d3c42e5aac5ba805825da76410c181273ba90b1) and [upload-artifact v7.0.2](https://github.com/actions/upload-artifact/commit/cf430e030ddbb5b0abf93d22962f4752f3646cd9). Check the [Windows runner manifest](https://github.com/actions/runner-images/blob/main/images/windows/Windows2022-Readme.md) when updating the workflow.

## Repeat locally

From a clean trusted source checkout on Windows, use PowerShell and Python 3.12. Run the commands one at a time and stop if any fails. No ChatGPT login or administrator access is needed for the build.

```powershell
$stage = Join-Path ([System.IO.Path]::GetTempPath()) ("glide-build-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $stage | Out-Null
$node = Join-Path $stage 'node'
$runtime = Join-Path $stage 'runtime'
python tools/windows-inputs.py node $node
python tools/windows-inputs.py runtime $runtime
$env:Path = "$node;$env:Path"
$env:NSISDIR = Join-Path $runtime 'nsis'
$env:MAKENSIS = Join-Path $env:NSISDIR 'makensis.exe'
$env:ELECTRON_OVERRIDE_DIST_PATH = Join-Path $runtime 'electron'
npm.cmd ci --ignore-scripts --no-audit --no-fund
npm.cmd test
python -B -m unittest discover -s tests -p "*_test.py"
python tools/release-notes.py --strict
Set-Content -Encoding ascii -NoNewline node_modules/electron/path.txt 'electron.exe'
npm.cmd run test:ui
npm.cmd run test:ui -- --migrated
npm.cmd run pack:win -- "--config.electronDist=$env:ELECTRON_OVERRIDE_DIST_PATH"
npm.cmd run setup:win
python tools/release.py
```

The ZIPs are written next to the checkout. A failed download or bad digest stops the build; don't disable validation or substitute another binary. To use already-downloaded inputs, place the original filenames listed in the bootstrap script in a private folder and pass `--downloads <folder>` to both bootstrap commands. The bootstrap rechecks them and does not download a replacement. npm separately downloads its locked packages, unless they are available in the local npm cache.
