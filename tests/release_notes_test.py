import contextlib
from io import StringIO
from pathlib import Path
import runpy
import tempfile
import unittest

TOOLS = Path(__file__).resolve().parents[1] / "tools"
NOTES = runpy.run_path(str(TOOLS / "release-notes.py"))
parse, render, previous, main = (NOTES[name] for name in ("parse", "render", "previous", "main"))
SOURCE = runpy.run_path(str(TOOLS / "source-release.py"))
check, LARGE = SOURCE["check"], SOURCE["LARGE"]

GOOD = """# Release notes

Intro text.

## 0.3.0 \u2014 Unreleased

- New thing.

## 0.2.6 \u2014 2026-12-16

- Older thing.
"""


def run(*argv):
    out = StringIO()
    with contextlib.redirect_stdout(out):
        code = main(list(argv))
    return code, out.getvalue()


class ReleaseNotesTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.file = Path(tmp.name) / "RELEASE_NOTES.md"
        self.file.write_text(GOOD, encoding="utf-8")

    def test_this_version_and_previous_from_the_file(self):
        text, missing = render((0, 3, 0), parse(GOOD))
        self.assertFalse(missing)
        self.assertIn("## What is new in 0.3.0 (Unreleased)\n\n- New thing.", text)
        self.assertIn("## Previous release: 0.2.6 (2026-12-16)\n\n- Older thing.", text)

    def test_previous_from_a_newer_git_tag_and_link_only_for_tags(self):
        sections = parse(GOOD)
        self.assertEqual(previous((0, 3, 0), sections, [(0, 2, 7), (0, 3, 0), (0, 4, 0)]), (0, 2, 7))
        text, _ = render((0, 3, 0), sections, [(0, 2, 7)], "owner/repo")
        self.assertIn("## Previous release: 0.2.7\n\nNo section for 0.2.7", text)
        self.assertIn("https://github.com/owner/repo/releases/tag/v0.2.7", text)
        text, _ = render((0, 3, 0), sections, [], "owner/repo")
        self.assertNotIn("https://", text)

    def test_first_version_has_no_previous(self):
        text, _ = render((0, 2, 6), parse(GOOD))
        self.assertIn("None: this is the first version in the notes.", text)

    def test_missing_section_fails_only_when_strict(self):
        code, out = run("--file", str(self.file), "--version", "0.4.0", "--no-git", "--strict")
        self.assertEqual(code, 1)
        self.assertIn("::error::", out)
        code, out = run("--file", str(self.file), "--version", "0.4.0", "--no-git")
        self.assertEqual(code, 0)
        self.assertIn("::warning::", out)
        self.assertIn("## Previous release: 0.3.0", out)

    def test_strict_writes_the_file_and_warns_about_unreleased(self):
        target = self.file.with_name("notes.md")
        code, out = run("--file", str(self.file), "--version", "0.3.0", "--no-git", "--strict", "--out", str(target))
        self.assertEqual(code, 0)
        self.assertIn("still marked Unreleased", out)
        self.assertTrue(target.read_text(encoding="utf-8").startswith("## What is new in 0.3.0"))

    def test_bad_files_always_fail(self):
        bad = {
            "heading": GOOD.replace("## 0.2.6 \u2014 2026-12-16", "## v0.2.6 (old)"),
            "order": GOOD.replace("0.2.6", "0.9.0"),
            "duplicate": GOOD.replace("0.2.6", "0.3.0"),
            "unreleased": GOOD.replace("2026-12-16", "Unreleased"),
            "bullet": GOOD.replace("- Older thing.", "Older thing."),
            "empty": "# Release notes\n",
        }
        for name, text in bad.items():
            with self.subTest(name):
                with self.assertRaises(ValueError):
                    parse(text)
                self.file.write_text(text, encoding="utf-8")
                self.assertEqual(run("--file", str(self.file), "--version", "0.3.0", "--no-git")[0], 1)

    def test_repository_notes_cover_the_package_version(self):
        code, out = run("--no-git", "--strict")
        self.assertEqual(code, 0, out)


class SourceReleaseLimitTest(unittest.TestCase):
    def test_only_the_pinned_mermaid_file_may_be_large(self):
        name = "vendor/mermaid/mermaid.min.js"
        real = (Path(__file__).resolve().parents[1] / name).read_bytes()
        self.assertEqual(len(real), LARGE[name][0])
        check(name, real)
        with self.assertRaisesRegex(SystemExit, "Pinned archive member changed"):
            check(name, real[:-1] + b" ")
        with self.assertRaisesRegex(SystemExit, "oversized"):
            check("vendor/other/big.js", b"a" * (512 * 1024 + 1))
        check("vendor/other/ok.js", b"a" * (512 * 1024))

    def test_nul_and_utf8_checks_stay_on(self):
        with self.assertRaisesRegex(SystemExit, "binary"):
            check("app/x.mjs", b"a\x00b")
        with self.assertRaises(UnicodeDecodeError):
            check("app/x.mjs", b"\xff")
        check("ui/glidebridge.ico", b"\x00\x01", ico=True)


if __name__ == "__main__":
    unittest.main()
