#!/usr/bin/env python3
"""Builds the installable zip: writes the skin, its pictures and the texts, and packs them."""

import argparse
import json
import shutil
import sys
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from lib import picture  # noqa: E402
from skin import avatars, base, browse, downloads, home, icons, overlay, pair, person, profiles, search, shapes, title, tv  # noqa: E402

ADDON = "script.stremio.offline"


def write_po(folder, language, column):
    strings = json.loads((HERE / "strings.json").read_text("utf-8"))
    lines = ['msgid ""', 'msgstr ""', '"Content-Type: text/plain; charset=UTF-8\\n"', '"Language: %s\\n"' % language, ""]
    for number, words in strings.items():
        lines += ['msgctxt "#%s"' % number, "msgid %s" % json.dumps(words[0], ensure_ascii=False),
                  "msgstr %s" % json.dumps(words[column] if column else "", ensure_ascii=False), ""]
    for key, words in sorted(tv.STRINGS.items(), key=lambda item: item[1][0]):
        lines += ['msgctxt "#%s"' % words[0], "msgid %s" % json.dumps(words[1], ensure_ascii=False),
                  "msgstr %s" % json.dumps(words[2] if column else "", ensure_ascii=False), ""]
    folder.mkdir(parents=True)
    (folder / "strings.po").write_text("\n".join(lines), "utf-8")


def build(out):
    root = out / ADDON
    shutil.rmtree(root, ignore_errors=True)
    skin, media = root / "resources/skins/Default/1080i", root / "resources/skins/Default/media"
    for folder in (skin, media, root / "resources/media", root / "lib"):
        folder.mkdir(parents=True)
    # The add-on carries the version of the server it is built with, so every release updates it.
    version = json.loads((HERE.parent / "package.json").read_text("utf-8"))["version"]
    manifest = (HERE / "addon.xml").read_text("utf-8").replace('version="0.0.0"', 'version="%s"' % version, 1)
    (root / "addon.xml").write_text(manifest, "utf-8")
    shutil.copy(HERE / "default.py", root / "default.py")
    for path in (HERE / "lib").glob("*.py"):
        shutil.copy(path, root / "lib" / path.name)
    shutil.copy(HERE.parent / "web/public/icon-512.png", root / "resources/media/icon.png")
    shutil.copy(HERE.parent / "LICENSE", root / "LICENSE.txt")
    for name, page in (("home", home), ("pair", pair), ("profiles", profiles), ("title", title), ("person", person),
                       ("browse", browse), ("search", search), ("downloads", downloads), ("overlay", overlay)):
        (skin / ("stremio-%s.xml" % name)).write_text(base.stop_at_ends(page.xml()), "utf-8")
    icons.write(media)
    shapes.write(media, base.SIZES, title.TMDB)
    avatars.write(HERE.parent / "web/public/avatars", media / "avatars")
    shutil.copy(HERE.parent / "web/public/avatars/LICENSE.txt", media / "avatars/LICENSE.txt")
    (media / "white.png").write_bytes(picture.png(8, 8, lambda x, y: (255, 255, 255, 255)))
    (media / "frame.png").write_bytes(picture.png(24, 24, lambda x, y: (255, 255, 255, 255 if min(x, y, 23 - x, 23 - y) < 5 else 0)))
    (media / "shade.png").write_bytes(picture.png(96, 54, lambda x, y: (255, 255, 255, int(255 * min(1, x / 60) * min(1, (53 - y) / 30)))))
    (media / "watched.png").write_bytes(picture.png(32, 32, lambda x, y: (0, 0, 0, 0) if (x - 15.5) ** 2 + (y - 15.5) ** 2 > 250 else (
        (24, 10, 5, 255) if abs(x - y + 6) < 3 and 8 <= x <= 14 or abs(x + y - 34) < 3 and 13 <= x <= 25 else (255, 138, 76, 255))))
    for step in range(1, 21):
        (media / ("bar%02d.png" % step)).write_bytes(picture.png(100, 2, lambda x, y: (255, 91, 56, 255) if x < step * 5 else (0, 0, 0, 150)))
    write_po(root / "resources/language/resource.language.en_gb", "en_GB", 0)
    write_po(root / "resources/language/resource.language.cs_cz", "cs_CZ", 1)
    (root / "resources/settings.xml").write_text(
        '<?xml version="1.0" encoding="utf-8"?>\n<settings version="1"><section id="%s"><category id="main" label="32000" help=""><group id="1">'
        '<setting id="server" type="string" label="32000" help=""><level>0</level><default></default><constraints><allowempty>true</allowempty></constraints>'
        '<control type="edit" format="string"><heading>32000</heading></control></setting></group></category></section></settings>\n' % ADDON, "utf-8")
    target = out / ("%s-%s.zip" % (ADDON, version))
    with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as pack:
        for path in sorted(root.rglob("*")):
            if path.is_file():
                pack.write(path, path.relative_to(out))
    return target


if __name__ == "__main__":
    options = argparse.ArgumentParser()
    options.add_argument("--out", type=Path, default=HERE / "dist")
    print(build(options.parse_args().out))
