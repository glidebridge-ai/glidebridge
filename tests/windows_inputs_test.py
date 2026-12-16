import hashlib
from io import BytesIO
from pathlib import Path
import runpy
import stat
import tempfile
import unittest
from zipfile import ZipFile, ZipInfo

DATA = runpy.run_path(str(Path(__file__).resolve().parents[1] / "tools" / "windows-inputs.py"))
Asset, obtain, unpack = (DATA[name] for name in ("Asset", "obtain", "unpack"))


def zip_contents(entries):
    buf = BytesIO()
    with ZipFile(buf, "w") as archive:
        for name, body in entries:
            archive.writestr(name, body)
    return buf.getvalue()


class WindowsInputsTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.folder = Path(tmp.name)
        self.inputs = self.folder / "inputs"
        self.inputs.mkdir()
        self.tmp = self.folder / "staged"
        self.tmp.mkdir()
        self.out = self.folder / "out"

    def stage(self, data, expected_digest=None, limit=8192):
        asset = Asset("test.zip", "https://example.invalid", expected_digest or hashlib.sha256(data).hexdigest(), limit)
        (self.inputs / asset.name).write_bytes(data)
        return obtain(asset, self.tmp, self.inputs)

    def test_pin_then_select_only_expected_binary(self):
        data = zip_contents([("Release/good.dll", b"fixture"), ("Release/skip.exe", b"not a dependency")])
        unpack(self.stage(data), self.out, max_expanded=8192, prefix="Release/", selected=["Release/good.dll"])
        self.assertEqual([p.name for p in self.out.iterdir()], ["good.dll"])
        self.assertEqual((self.out / "good.dll").read_bytes(), b"fixture")

    def test_wrong_checksum_never_gets_unpacked(self):
        data = zip_contents([("valid.txt", b"wrong bytes")])
        with self.assertRaisesRegex(ValueError, "SHA-256 mismatch"):
            unpack(self.stage(data, expected_digest="0"*64), self.out, max_expanded=8192)
        self.assertFalse(self.out.exists())

    def test_oversized_download_never_gets_unpacked(self):
        data = zip_contents([("valid.txt", b"fixture")])
        with self.assertRaisesRegex(ValueError, "maximum"):
            self.stage(data, limit=63)
        self.assertFalse(self.out.exists())

    def test_missing_allowlisted_file_fails_before_creating_destination(self):
        data = zip_contents([("Release/wrong.dll", b"fixture")])
        with self.assertRaisesRegex(ValueError, "missing"):
            unpack(self.stage(data), self.out, max_expanded=8192, prefix="Release/", selected=["Release/good.dll"])
        self.assertFalse(self.out.exists())

    def test_traversal_reparse_symlink_device_case_overlap_and_budget(self):
        link = ZipInfo("escape")
        link.create_system = 3
        link.external_attr = (stat.S_IFLNK | 0o777) << 16
        reparse = ZipInfo("junction")
        reparse.create_system = 0
        reparse.external_attr = 0x400
        for names in (
            ["../escape"], ["/escape"], ["C:/escape"], ["inner/file:stream"],
            ["NUL.txt"], ["some/CON"], ["safe/evil."], ["file "], ["ab//cd"], ["a", "a/nested"],
            ["A/one", "a/two"], ["ReadMe", "README"], [link], [reparse],
        ):
            with self.subTest(names=names), self.assertRaises(ValueError):
                path = self.folder / "sample.zip"
                path.write_bytes(zip_contents((name, b"fixture") for name in names))
                unpack(path, self.out, max_expanded=8192)
            self.assertFalse(self.out.exists())
        path.write_bytes(zip_contents([("big.bin", bytes(9000))]))
        with self.assertRaisesRegex(ValueError, "budget"):
            unpack(path, self.out, max_expanded=8192)
        self.assertFalse(self.out.exists())

    def test_archive_entry_with_literal_backslash_is_rejected(self):
        # On Windows, ZipInfo normalizes names passed to writestr. Replace the
        # same-length name in both headers to exercise the actual on-disk input.
        data = zip_contents([("Release/entry", b"fixture")])
        self.assertEqual(data.count(b"Release/entry"), 2)
        data = data.replace(b"Release/entry", br"Release\entry")
        with ZipFile(BytesIO(data)) as archive:
            self.assertEqual(archive.infolist()[0].orig_filename, r"Release\entry")
        with self.assertRaises(ValueError):
            unpack(self.stage(data), self.out, max_expanded=8192)
        self.assertFalse(self.out.exists())

    def test_transport_refuses_insecure_or_credential_urls(self):
        valid = DATA["valid_url"]
        self.assertTrue(valid("https://example.invalid/resource?token=opaque"))
        for url in ("http://example.invalid", "ftp://example.invalid/", "file:///a",
                    "https://user:password@example.invalid/", "https:///resource"):
            self.assertFalse(valid(url), url)

    def test_checked_in_speech_pins_and_publisher_digest_shapes(self):
        root = DATA["ROOT"]
        self.assertEqual(len(DATA["voice_manifest"](root / "native" / "whisper")), 7)
        for key in ("NODE", "ELECTRON", "NSIS", "WHISPER"):
            self.assertRegex(DATA[key].sha256, r"^[0-9a-f]{64}$")


if __name__ == "__main__":
    unittest.main()
