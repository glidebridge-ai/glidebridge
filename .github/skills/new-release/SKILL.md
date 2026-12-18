---
name: new-release
description: >
  Use when: the user asks for a new version or release - "new version", "bump the version", "prepare release 0.4.0", "make a patch/minor/major release", "update the release notes".
  Produces: the version bumped in every place that holds it, a new section in docs/RELEASE_NOTES.md written from the git log, passing checks, and one local commit "Release vX.Y.Z" (tag and push only when the user asks).
---

# New Glidebridge Release

## Goal
Prepare a version in one repeatable way, so the CI draft release shows the right version, this version's notes and the previous release.

## Inputs
- The new version: `patch`, `minor`, `major` or an explicit `X.Y.Z`. If the user did not say, ask once (default: `minor` before 1.0 for new features, `patch` for fixes only).
- The current version: `package.json` `version`. The last release tag: `git describe --tags --abbrev=0 --match "v*"`.
- Facts: [release-packaging](../../instructions/release-packaging.instructions.md) (CI, source ZIP, draft release), `docs/CI.md`.

## Workflow
1. Check the tree: `git status --short` must be clean (or only contain the user's release changes). Read the current version and the last `v*` tag.
2. Compute the new version (semver; reset the lower parts: minor → `X.(Y+1).0`). It must be greater than the current version and every `v*` tag, and each part must be ≤ 65535 (`tools/verify-package.cjs`).
3. Bump it in every place that holds it (the same places as commit `c328207`):
   - `package.json` `version`
   - `package-lock.json`: top `version` and `packages[""].version`
   - `README.md`: the "`X.Y.Z` development preview" line
   - `docs/GUIDE.md`: `Glidebridge-X.Y.Z-Setup-x64.exe`
   - `docs/CI.md`: the tag example `git tag vX.Y.Z && git push origin vX.Y.Z`
   - Then search for the old version to find any new place: `git grep -n "<old version>" -- . ":!docs/RELEASE_NOTES.md" ":!package-lock.json"` and review each hit (lock entries of dependencies are not ours).
4. Release notes in `docs/RELEASE_NOTES.md`:
   - Read `git log --oneline <last tag>..HEAD` (and `git show --stat` for unclear commits).
   - If the newest section is the same version and `Unreleased`, update it; else add a new section at the top: `## X.Y.Z — YYYY-MM-DD` (today's date; `Unreleased` only if the user does not release yet).
   - Write user-facing bullets in simple English, grouped by area (Models and servers, Voice, Desktop, Chat and display, Diagnostics and docs, Build). Say what the user can do or what was fixed, not code names. No secrets, no internal paths.
   - Keep older sections unchanged; newest first; every section needs at least one `- ` bullet.
5. Run the checks and stop on the first failure:
   - `node --version` (must be ≥ 24)
   - `node --test "tests/*.test.mjs"`
   - `python -B -m unittest discover -s tests -p "*_test.py"` (on Windows `py -3` if `python` is missing)
   - `python tools/release-notes.py --strict` (the release-notes check: format, this version has a section, shows the previous release)
   - `python tools/source-release.py` (writes the source ZIP next to the checkout)
6. Show `git --no-pager diff --stat` and the new notes section, then commit: `git commit -am "Release vX.Y.Z"` (add `docs/RELEASE_NOTES.md` first if it is new).
7. Only when the user asks: `git tag vX.Y.Z` and `git push origin <branch> vX.Y.Z`. Never push or tag without that request.

## Outputs
- One commit "Release vX.Y.Z" with the bumped files and the notes section.
- A short report: old → new version, files changed, the notes section, check results, and the next step.
- Next step for the user: a pushed `vX.Y.Z` tag (must equal `package.json`) or **Actions → Windows checks → Run workflow** builds the installer and a **draft** GitHub Release. Its body is this version's notes, the previous release's notes, then the download and checksum text. A maintainer reviews and publishes it; CI never publishes.

## Quality Criteria
- [ ] `git grep` finds the old version only in old release notes, the lockfile's dependency entries or history docs.
- [ ] `python tools/release-notes.py --strict` exits 0 and its output shows this version and the previous release.
- [ ] All checks in step 5 passed, or the report names the failed one.
- [ ] No tag was created and nothing was pushed unless the user asked.

## Notes
- A published GitHub Release cannot be updated by CI; a new build needs a new version.
- A manual run or tag build fails early when `docs/RELEASE_NOTES.md` has no section for the version; a `dev` push only warns. A section still marked `Unreleased` only warns.
