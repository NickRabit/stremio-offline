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

monitor = xbmc.Monitor()
facts = {}


def text(number):
    return ADDON.getLocalizedString(number)


def tv(key):
    return ADDON.getLocalizedString(NUMBERS[key])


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
