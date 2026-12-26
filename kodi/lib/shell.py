"""What every part of the add-on needs from Kodi: texts, dialogs, settings, folders."""

import json
import os
import re

import xbmc
import xbmcaddon
import xbmcgui
import xbmcvfs

from .tv_text import NUMBERS

ADDON = xbmcaddon.Addon()
FOLDER = xbmcvfs.translatePath(ADDON.getAddonInfo("path"))
PROFILE = xbmcvfs.translatePath(ADDON.getAddonInfo("profile"))
ART = os.path.join(PROFILE, "art")
BACK = (10, 92)
MENU = 117

CZECH = {"ar": "arabština", "bg": "bulharština", "cs": "čeština", "da": "dánština", "de": "němčina", "el": "řečtina", "en": "angličtina",
         "es": "španělština", "fi": "finština", "fr": "francouzština", "he": "hebrejština", "hi": "hindština", "hr": "chorvatština",
         "hu": "maďarština", "is": "islandština", "it": "italština", "ja": "japonština", "ko": "korejština", "nl": "nizozemština",
         "no": "norština", "pl": "polština", "pt": "portugalština", "ro": "rumunština", "ru": "ruština", "sk": "slovenština",
         "sl": "slovinština", "sr": "srbština", "sv": "švédština", "th": "thajština", "tr": "turečtina", "uk": "ukrajinština", "zh": "čínština"}

monitor = xbmc.Monitor()
facts = {}


def text(number):
    return ADDON.getLocalizedString(number)


def tv(key):
    return ADDON.getLocalizedString(NUMBERS[key])


def tv_count(key, count, *more):
    """A text that counts something, in the right form; `more` fills its other places."""
    said = tv("%s#%s" % (key, "one" if count == 1 else "few" if 2 <= count <= 4 else "other"))
    return said % ((count,) + more)[-said.count("%s"):] if "%s" in said else said


def language():
    """The interface's language as a code."""
    return xbmc.getLanguage(xbmc.ISO_639_1) or "en"


def language_name(code):
    """A language in words; Kodi itself only has the English names."""
    if language() == "cs" and code in CZECH:
        return CZECH[code]
    return xbmc.convertLanguage(code, xbmc.ENGLISH_NAME) or code


def comma():
    """Whether numbers are written with a decimal comma."""
    return language() not in ("en", "zh", "ja", "ko", "he", "th")


def say_date(day):
    said = xbmc.getRegion("dateshort")
    for mark, words in (("%d", "%02d" % day.day), ("%-d", str(day.day)), ("%m", "%02d" % day.month), ("%-m", str(day.month)), ("%Y", str(day.year)), ("%y", str(day.year)[2:])):
        said = said.replace(mark, words)
    return said if "%" not in said else day.isoformat()


def log(words, level=xbmc.LOGINFO):
    """Never a title, an address, a cookie or a token."""
    xbmc.log("[script.stremio.offline] " + words, level)


def say(words):
    xbmcgui.Dialog().ok("Stremio Offline", words)


def explain(error):
    if error.status == 0:
        return text(32005) if error.key in ("not-the-app", "redirect", "https") else text(32002)
    if error.status == 401:
        return text(32031)
    if error.status in (403, 404):
        return text(32032)
    return text(32033) % error.status


def rpc(method, **params):
    answer = json.loads(xbmc.executeJSONRPC(json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params})))
    return answer.get("result") or {}


def audio_settings():
    found = rpc("Settings.GetSettings", level="expert").get("settings", [])
    return {item["id"].split(".", 1)[1]: item.get("value") for item in found if item["id"].startswith("audiooutput.")}


# Pictures in addons' texts, for which Kodi's fonts only have an empty box, and the few symbols they do know.
_PICTURES = re.compile("[\U0001F000-\U0001F1E5\U0001F200-\U0001FBFF\U000E0000-\U000E007F\uFE0E\uFE0F\u200D\u20E3]|"
                       "(?![\u2302\u2310\u2320\u2321\u25CA-\u25CC\u25CF\u25D8\u25D9\u25E6\u2605\u2606\u263A-\u263C"
                       "\u2640\u2642\u2660\u2663\u2665\u2666\u266A\u266B\u266F])[\u2300-\u24FF\u25C6-\u2BFF]")
_FLAG = re.compile("([\U0001F1E6-\U0001F1FF])([\U0001F1E6-\U0001F1FF])")


def drawable(words):
    """`words` without the pictures Kodi cannot draw; a flag becomes its country's letters."""
    if not isinstance(words, str):
        return words
    words = words.replace("\u2715", "\u00d7")
    if not (_PICTURES.search(words) or _FLAG.search(words)):
        return words
    flat = _FLAG.sub(lambda two: " %s " % "".join(chr(ord(one) - 0x1F1E6 + 65) for one in two.groups()), words)
    return re.sub(r" *\n *", "\n", re.sub(r" {2,}", " ", _PICTURES.sub("", flat))).strip()


def list_item(name="", under=""):
    """An item of a list."""
    return xbmcgui.ListItem(drawable(name), drawable(under), offscreen=True)
