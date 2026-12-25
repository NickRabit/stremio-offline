#!/usr/bin/env python3
"""Builds the installable zip: writes the skin, its pictures and the texts, and packs them."""

import argparse
import json
import re
import shutil
import sys
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from lib import model, picture  # noqa: E402

ADDON = "script.stremio.offline"
BACKGROUND, PANEL, TEXT, MUTED, ACCENT = "FF0B0E13", "FF1D2430", "FFF2F4F8", "FF9AA5B5", "FFFF8A4C"
LEFT, WIDTH, CARD, ROW = 96, 1824, 270, 400
POSTER, WIDE, GAP = 180, 480, 22


def image(left, top, width, height, texture, more="", attributes=""):
    return ("<control type=\"image\"><left>%d</left><top>%d</top><width>%d</width><height>%d</height>"
            "<texture%s>%s</texture>%s</control>") % (left, top, width, height, attributes, texture, more)


def label(left, top, width, height, font, color, words, more=""):
    return ("<control type=\"label\"><left>%d</left><top>%d</top><width>%d</width><height>%d</height><font>%s</font>"
            "<textcolor>%s</textcolor><label>%s</label>%s</control>") % (left, top, width, height, font, color, words, more)


def card(width, focused):
    """One card; the frame sits in the margin around the picture."""
    parts = [image(6, 6, width, CARD, "white.png", attributes=' colordiffuse="%s"' % PANEL),
             label(16, 16, width - 20, CARD - 20, "font12", MUTED, "$INFO[ListItem.Label]", "<wrapmultiline>true</wrapmultiline><visible>String.IsEmpty(ListItem.Art(card))</visible>")]
    parts[1] = parts[1].replace('type="label"', 'type="textbox"').replace("<wrapmultiline>true</wrapmultiline>", "")
    parts.append(image(6, 6, width, CARD, "$INFO[ListItem.Art(card)]", "<aspectratio>scale</aspectratio>", ' background="true"'))
    parts.append(image(6, CARD, width, 6, "$INFO[ListItem.Property(bar)]", "<visible>!String.IsEmpty(ListItem.Property(bar))</visible>"))
    if focused:
        parts.append(image(0, 0, width + 12, CARD + 12, "frame.png", "<visible>Control.HasFocus($LIST)</visible>", ' border="8" colordiffuse="%s"' % ACCENT))
    here = "Control.HasFocus($LIST)"
    parts.append(label(6, CARD + 16, width, 34, "font12", MUTED, "$INFO[ListItem.Label]", "<visible>!%s</visible>" % here if focused else ""))
    if focused:
        parts.append(label(6, CARD + 16, width, 34, "font12", TEXT, "$INFO[ListItem.Label]", "<visible>%s</visible>" % here))
    return "".join(parts)


def row(index):
    own, shape = 100 + index, "String.IsEqual(Window.Property(row%d.wide),1)" % index
    layouts = ""
    for focused in (False, True):
        for wide in (True, False):
            width = WIDE if wide else POSTER
            layouts += '<%s width="%d" height="%d" condition="%s">%s</%s>' % (
                "focusedlayout" if focused else "itemlayout", width + GAP, CARD + 60, shape if wide else "!" + shape,
                card(width, focused).replace("$LIST", str(own)), "focusedlayout" if focused else "itemlayout")
    return ('<control type="group"><height>%d</height><visible>!String.IsEmpty(Window.Property(row%d))</visible>%s'
            '<control type="list" id="%d"><left>0</left><top>50</top><width>%d</width><height>%d</height><orientation>horizontal</orientation>'
            '<onup>%d</onup><ondown>%d</ondown><scrolltime tween="quadratic">180</scrolltime><preloaditems>3</preloaditems>%s</control></control>') % (
        ROW, index, label(6, 0, 1500, 40, "font13", TEXT, "$INFO[Window.Property(row%d)]" % index),
        own, WIDTH, CARD + 60, max(100, own - 1), min(100 + model.MAX_ROWS - 1, own + 1), layouts)


def window(controls, focus):
    return ('<?xml version="1.0" encoding="UTF-8"?>\n<window><defaultcontrol always="false">%d</defaultcontrol><controls>%s</controls></window>\n') % (focus, controls)


def backdrop():
    return image(0, 0, 1920, 1080, "white.png", attributes=' colordiffuse="%s"' % BACKGROUND)


def home():
    head = ""
    for index in range(model.MAX_ROWS):
        item = "Container(%d).ListItem" % (100 + index)
        head += '<control type="group"><visible>Control.HasFocus(%d)</visible>%s%s%s%s</control>' % (
            100 + index,
            image(960, 0, 960, 540, "$INFO[%s.Art(card)]" % item, "<aspectratio>scale</aspectratio><fadetime>200</fadetime><visible>!String.IsEmpty(Window.Property(row%d.wide))</visible>" % index, ' background="true" colordiffuse="66FFFFFF" diffuse="shade.png"'),
            label(LEFT, 60, 1000, 40, "font12", ACCENT, "$INFO[%s.Property(row)]" % item),
            label(LEFT, 104, 1400, 80, "font45", TEXT, "$INFO[%s.Label]" % item),
            label(LEFT, 196, 1400, 40, "font13", MUTED, "$INFO[%s.Label2]" % item))
    loading = label(0, 500, 1920, 60, "font13", MUTED, "$ADDON[%s 32010]" % ADDON, "<align>center</align><visible>String.IsEqual(Window.Property(state),loading)</visible>")
    failed = ('<control type="group"><visible>String.IsEqual(Window.Property(state),failed)</visible>%s'
              '<control type="button" id="9"><left>760</left><top>560</top><width>400</width><height>80</height><align>center</align><aligny>center</aligny><font>font13</font>'
              '<textcolor>%s</textcolor><focusedcolor>FF180A05</focusedcolor><texturefocus colordiffuse="%s">white.png</texturefocus><texturenofocus colordiffuse="%s">white.png</texturenofocus>'
              '<label>$ADDON[%s 32003]</label></control></control>') % (
        label(160, 440, 1600, 60, "font13", TEXT, "$INFO[Window.Property(problem)]", "<align>center</align>"), TEXT, ACCENT, PANEL, ADDON)
    rows = '<control type="grouplist" id="50"><left>%d</left><top>270</top><width>%d</width><height>810</height><orientation>vertical</orientation><itemgap>0</itemgap><scrolltime tween="quadratic">180</scrolltime><usecontrolcoords>true</usecontrolcoords>%s</control>' % (
        LEFT - 6, WIDTH, "".join(map(row, range(model.MAX_ROWS))))
    return window(backdrop() + head + rows + loading + failed, 100)


def pair():
    parts = backdrop()
    parts += label(160, 330, 900, 80, "font45", TEXT, "$ADDON[%s 32007]" % ADDON)
    parts += label(160, 440, 900, 100, "font60", ACCENT, "$INFO[Window.Property(code)]")
    parts += label(160, 580, 860, 140, "font13", MUTED, "$ADDON[%s 32008]" % ADDON, "<wrapmultiline>true</wrapmultiline>").replace(
        'type="label"', 'type="textbox"').replace("<wrapmultiline>true</wrapmultiline>", "")
    parts += image(1180, 290, 500, 500, "$INFO[Window.Property(qr)]", "<aspectratio>keep</aspectratio>")
    parts += '<control type="button" id="1"><left>-50</left><top>-50</top><width>1</width><height>1</height><label></label></control>'
    return window(parts, 1)


def write_po(folder, language, column):
    strings = json.loads((HERE / "strings.json").read_text("utf-8"))
    lines = ['msgid ""', 'msgstr ""', '"Content-Type: text/plain; charset=UTF-8\\n"', '"Language: %s\\n"' % language, ""]
    for number, words in strings.items():
        lines += ['msgctxt "#%s"' % number, "msgid %s" % json.dumps(words[0], ensure_ascii=False),
                  "msgstr %s" % json.dumps(words[column] if column else "", ensure_ascii=False), ""]
    folder.mkdir(parents=True)
    (folder / "strings.po").write_text("\n".join(lines), "utf-8")


def build(out):
    root = out / ADDON
    shutil.rmtree(root, ignore_errors=True)
    skin, media = root / "resources/skins/Default/1080i", root / "resources/skins/Default/media"
    for folder in (skin, media, root / "resources/media", root / "lib"):
        folder.mkdir(parents=True)
    for name in ("addon.xml", "default.py"):
        shutil.copy(HERE / name, root / name)
    for path in (HERE / "lib").glob("*.py"):
        shutil.copy(path, root / "lib" / path.name)
    shutil.copy(HERE.parent / "web/public/icon-512.png", root / "resources/media/icon.png")
    shutil.copy(HERE.parent / "LICENSE", root / "LICENSE.txt")
    (skin / "stremio-home.xml").write_text(home(), "utf-8")
    (skin / "stremio-pair.xml").write_text(pair(), "utf-8")
    (media / "white.png").write_bytes(picture.png(8, 8, lambda x, y: (255, 255, 255, 255)))
    (media / "frame.png").write_bytes(picture.png(24, 24, lambda x, y: (255, 255, 255, 255 if min(x, y, 23 - x, 23 - y) < 5 else 0)))
    (media / "shade.png").write_bytes(picture.png(96, 54, lambda x, y: (255, 255, 255, int(255 * min(1, x / 60) * min(1, (53 - y) / 30)))))
    for step in range(1, 21):
        (media / ("bar%02d.png" % step)).write_bytes(picture.png(100, 2, lambda x, y: (255, 91, 56, 255) if x < step * 5 else (0, 0, 0, 150)))
    write_po(root / "resources/language/resource.language.en_gb", "en_GB", 0)
    write_po(root / "resources/language/resource.language.cs_cz", "cs_CZ", 1)
    (root / "resources/settings.xml").write_text(
        '<?xml version="1.0" encoding="utf-8"?>\n<settings version="1"><section id="%s"><category id="main" label="32000" help=""><group id="1">'
        '<setting id="server" type="string" label="32000" help=""><level>0</level><default></default><constraints><allowempty>true</allowempty></constraints>'
        '<control type="edit" format="string"><heading>32000</heading></control></setting></group></category></section></settings>\n' % ADDON, "utf-8")
    version = re.search(r'<addon [^>]*version="([^"]+)"', (HERE / "addon.xml").read_text("utf-8")).group(1)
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
