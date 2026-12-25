"""What every part of the add-on needs from Kodi: texts, dialogs, settings, folders."""

import json
import os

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
