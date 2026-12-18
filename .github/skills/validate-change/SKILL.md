---
name: validate-change
description: >
  Use when: a code change is ready to check - "validate my change", "run the tests", "before commit", "check my change", "what do I run for this diff".
  Produces: the right validation ladder for the touched paths (Node version, focused tests, npm test, smoke runs, C# 5 compile, Python guard tests) and a result table.
---

# Validate a Glidebridge Change

## Goal
Run the smallest set of checks that proves the change is safe. Start narrow, then widen. Report what ran and what did not.

## Inputs
- The touched paths: `git status --short` and `git diff --name-only`.
- Facts live in the instructions. Read them, do not copy them:
  - [testing-demo](../../instructions/testing-demo.instructions.md) (test layout, smoke, skip-gated tests)
  - [native-helpers](../../instructions/native-helpers.instructions.md) (C# 5 compile commands)
  - [release-packaging](../../instructions/release-packaging.instructions.md) (CI, Python guard test command)
  - Root map: [copilot-instructions](../../copilot-instructions.md)

## Workflow
1. List the touched paths. Map each path to an area with the `applyTo` globs in the front matter of each file in `.github/instructions/`. Read the matching instruction's "Build & Test" section.
2. Check Node first: `node --version`. Compare it with the required version in the root map (`package.json` `engines`, `.nvmrc`). Stop and report if it is older.
3. Run focused tests first. Test files are named by area: `node --test tests/<area>*.test.mjs` (for example `tests/engine.test.mjs`). The area names are in the testing-demo instruction.
4. Run the full suite: `npm test`.
5. If `ui/**`, `app/main.mjs`, `app/preload.cjs`, `app/demo.mjs` or `tools/smoke.mjs` changed, run the smoke twice, each from a fresh start:
   - `npm run test:ui`
   - `npm run test:ui -- --migrated`
   - If `npm run test:ui` fails, re-run it once to rule out timing, and report both runs. A repeat failure is real.
6. If `native/*.cs` or `tests/*.cs` changed, run the C# 5 compile check for that file. Use the commands in the native-helpers instruction (`csc` with `/langversion:5`). Do not use C# 6+ syntax. On a non-Windows PC, say the compile was not run.
7. If `tools/*.py`, `docs/RELEASE_NOTES.md` or `tests/*_test.py` changed, run the Python guard tests (command in the release-packaging instruction). They cover `tools/windows-inputs.py`, `tools/release-notes.py` and the size rule of `tools/source-release.py`; for other `tools/*.py` changes, say that no unit test exists.
8. If `package.json`, `tools/**` or `.github/workflows/**` changed, read the release-packaging instruction for the extra checks. Do not run release or installer commands.
9. Skip-gated real tests (`GLIDE_TEST_*` variables) stay skipped unless the user asks. Never run tests that use real input, the microphone or the network.
10. On a failure, read the first error. Fix the cause, then re-run the same step. Do not skip a failed step.

## Outputs
A table in the final answer:

| Check | Command | Result | Note |
|---|---|---|---|
| Node version | `node --version` | pass/fail | version |
| Focused tests | `node --test ...` | pass/fail/not run | files |
| Full suite | `npm test` | pass/fail | counts |
| Smoke | `npm run test:ui` and `-- --migrated` | pass/fail/not run | re-run used? both results |
| C# 5 compile | `csc ...` | pass/fail/not run | files |
| Python guard | `python -B -m unittest ...` | pass/fail/not run | |

Add one line for each check that was not run, with the reason.

## Quality Criteria
- [ ] The Node version was checked against the root map before any test.
- [ ] Every touched area has a matching check, or a stated reason why not.
- [ ] A failed smoke run was re-run at most once, and both runs are in the table.
- [ ] No real input, microphone, network or key was used.

## Notes
- Only files named `*.test.mjs` run under `npm test`. `tests/ui-*.mjs` need Playwright and Chromium. They are optional.
- Smoke runs from a source checkout only. It uses a temporary profile.
