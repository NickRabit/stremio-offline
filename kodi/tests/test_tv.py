import json
import tempfile
import unittest
from pathlib import Path
from xml.etree import ElementTree

import build
import sync_tv
from skin import icons, tv

from . import fake_kodi

fake_kodi.install()

from lib import shell  # noqa: E402


class TvSyncTest(unittest.TestCase):
    @unittest.skipUnless(sync_tv.ANDROID.is_dir(), "Android TV sources are missing")
    def test_the_committed_sync_output_is_current(self):
        data, numbers = sync_tv.sync()
        self.assertEqual(sync_tv.render_json(data), sync_tv.TV_JSON.read_text(encoding="utf-8"))
        self.assertEqual(numbers, sync_tv.TV_TEXT.read_text(encoding="utf-8"))

    @unittest.skipUnless(sync_tv.ANDROID.is_dir(), "Android TV sources are missing")
    def test_existing_numbers_stay_and_new_ones_do_not_reuse_a_gap(self):
        data, _ = sync_tv.sync(previous={"strings": {"home_continue": [33999, "old", "old"]}})
        self.assertEqual(data["strings"]["home_continue"][0], 33999)
        self.assertEqual(max(entry[0] for entry in data["strings"].values()), 33998 + len(sync_tv.keys()))

    def test_a_path_command_has_to_be_known(self):
        with self.assertRaisesRegex(ValueError, "unknown path command: surprise"):
            sync_tv.parse_path("moveTo(1f, 2f); surprise(3f)")

    def test_android_formatting_becomes_python_formatting(self):
        root = ElementTree.fromstring(
            r"""<resources><string name="sample">Can\'t say \"yes\"\n%1$s &amp; %1$d %%</string></resources>""")
        words = "".join(root.find("string").itertext())
        self.assertEqual(sync_tv.android_text(words), "Can't say \"yes\"\n%s & %d %%")


class IconPathTest(unittest.TestCase):
    def test_curves_and_arcs_end_at_their_given_points(self):
        paths = icons.flatten([
            ["M", 2, 12], ["C", 2, 4, 10, 4, 10, 12],
            ["M", 10, 5], ["A", 5, 5, 0, 0, 1, 10, 15],
            ["M", 3, 3], ["L", 7, 3], ["Z"],
        ])
        self.assertGreater(len(paths[0]), 2)
        self.assertEqual(paths[0][-1], (10, 12))
        self.assertGreater(len(paths[1]), 2)
        self.assertEqual(paths[1][-1], (10, 15))
        self.assertEqual(paths[2][-1], (3, 3))

    def test_an_unknown_flatten_command_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "unknown path command: Q"):
            icons.flatten([["M", 0, 0], ["Q", 1, 1, 2, 2]])


class TvPackTest(unittest.TestCase):
    def test_the_fake_addon_answers_shared_text_numbers(self):
        self.assertEqual(shell.tv("home_continue"), "Continue watching")
        self.assertEqual([shell.tv_count("lists_count", count) for count in (0, 1, 3)], ["0 titles", "1 title", "3 titles"])

    @unittest.skipUnless(sync_tv.ANDROID.is_dir(), "Android TV sources are missing")
    def test_a_counted_text_keeps_the_czech_forms(self):
        self.assertEqual([tv.STRINGS["lists_count#" + form][2] for form in sync_tv.FORMS], ["1 titul", "%s tituly", "%s titulů"])

    def test_the_package_has_shared_texts_and_icons(self):
        with tempfile.TemporaryDirectory() as folder:
            build.build(Path(folder))
            root = Path(folder) / build.ADDON
            media = root / "resources/skins/Default/media"
            for name in tv.ICONS:
                self.assertTrue((media / ("icon-%s.png" % name)).is_file(), name)
            for source in (Path(build.HERE).parent / "web/public/avatars").glob("*.svg"):
                self.assertTrue((media / "avatars" / (source.stem + ".png")).is_file(), source.name)
            self.assertTrue((media / "avatars/LICENSE.txt").is_file())
            self.assertTrue((media / "play.png").is_file())
            self.assertTrue((media / "chevron-down.png").is_file())
            self.assertFalse(any(path.name == "tv.json" for path in root.rglob("*")))

            number, english, czech = tv.STRINGS["home_continue"]
            for language, expected in (("resource.language.en_gb", ""), ("resource.language.cs_cz", czech)):
                words = (root / "resources/language" / language / "strings.po").read_text(encoding="utf-8")
                self.assertIn('msgctxt "#%d"\nmsgid %s\nmsgstr %s' % (
                    number, json.dumps(english, ensure_ascii=False), json.dumps(expected, ensure_ascii=False)), words)


if __name__ == "__main__":
    unittest.main()
