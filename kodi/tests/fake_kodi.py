"""A stand-in for Kodi's Python modules, enough to run the pages without Kodi."""

import json
import sys
import tempfile
import types
from pathlib import Path

STRINGS = json.loads((Path(__file__).parent.parent / "strings.json").read_text("utf-8"))
_TV = json.loads((Path(__file__).parent.parent / "skin/tv.json").read_text("utf-8"))
for _number, _english, _czech in _TV["strings"].values():
    STRINGS[str(_number)] = [_english, _czech]


class ListItem:
    def __init__(self, label="", label2="", offscreen=False):
        self.label, self.label2, self.art, self.properties = label, label2, {}, {}

    def setProperty(self, name, value):
        self.properties[name] = value

    def setLabel(self, words):
        self.label = words

    def setLabel2(self, words):
        self.label2 = words

    def setArt(self, art):
        self.art.update(art)


class Control:
    def __init__(self):
        self.items, self.at = [], 0

    def reset(self):
        self.items, self.at = [], 0

    def addItems(self, items):
        self.items += items

    def getListItem(self, at):
        return self.items[at]

    def setWidth(self, width):
        self.width = width

    def setHeight(self, height):
        self.height = height

    def getSelectedPosition(self):
        return self.at if self.items else -1

    def selectItem(self, at):
        self.at = at

    def size(self):
        return len(self.items)


class WindowXML:
    def __init__(self, *args):
        self.properties, self.controls, self.focus = {}, {}, 0
        self.shown = False

    def getControl(self, own):
        return self.controls.setdefault(own, Control())

    def setProperty(self, name, value):
        self.properties[name] = value

    def getProperty(self, name):
        return self.properties.get(name, "")

    def clearProperty(self, name):
        self.properties.pop(name, None)

    def setFocusId(self, own):
        self.focus = own

    def getFocusId(self):
        return self.focus

    def show(self):
        self.shown = True

    def close(self):
        self.shown = False


class Dialog:
    """Answers come from `answers`, what was said goes to `said`."""

    answers, said, asked = [], [], []

    def select(self, *args, **more):
        return Dialog.answers.pop(0)

    contextmenu = yesno = select

    def input(self, heading, *args, **more):
        Dialog.asked.append(("input", heading, more.get("option")))
        return Dialog.answers.pop(0)

    def numeric(self, kind, heading, default="", hidden=False):
        Dialog.asked.append(("numeric", kind, heading, default, hidden))
        return Dialog.answers.pop(0)

    def ok(self, title, words):
        Dialog.said.append(words)

    def notification(self, title, words, **more):
        Dialog.said.append(words)


class Progress:
    open = 0

    def create(self, *args):
        Progress.open += 1

    def close(self):
        Progress.open -= 1


class Countdown(Progress):
    """The dialog with Cancel; `cancel` presses it."""

    cancel = False

    def update(self, *args):
        pass

    def iscanceled(self):
        return Countdown.cancel


class Addon:
    def getLocalizedString(self, number):
        return STRINGS[str(number)][0]

    def getAddonInfo(self, name):
        return tempfile.gettempdir()


def install():
    xbmc, gui, addon, vfs = (types.ModuleType(name) for name in ("xbmc", "xbmcgui", "xbmcaddon", "xbmcvfs"))
    xbmc.LOGINFO, xbmc.LOGERROR, xbmc.ISO_639_1 = 1, 4, 0
    xbmc.ENGLISH_NAME, xbmc.getLanguage, xbmc.getRegion = 2, lambda form=0: "en", lambda what: "%d/%m/%Y"
    xbmc.executebuiltin = lambda what: None
    xbmc.executeJSONRPC = lambda what: '{"result":{"settings":[]}}'
    xbmc.getInfoLabel = lambda what: ""
    xbmc.log = lambda words, level=1: None
    xbmc.sleep = lambda ms: None
    xbmc.getCondVisibility = lambda what: False
    xbmc.convertLanguage = (
        lambda language, form: {"cze": "Czech", "ces": "Czech", "cs": "Czech", "eng": "English", "en": "English"}.get(language, "")
        if form == xbmc.ENGLISH_NAME
        else {"cze": "cs", "ces": "cs", "cs": "cs", "eng": "en", "en": "en"}.get(language, "")
    )
    xbmc.Monitor = type("Monitor", (), {"abortRequested": lambda self: False, "waitForAbort": lambda self, s: False})
    xbmc.Player = object
    gui.WindowXML, gui.WindowXMLDialog, gui.ListItem, gui.Dialog, gui.DialogProgressBG, gui.DialogProgress = WindowXML, WindowXML, ListItem, Dialog, Progress, Countdown
    gui.ALPHANUM_HIDE_INPUT = 4
    addon.Addon = Addon
    vfs.translatePath = lambda path: path
    sys.modules.update(xbmc=xbmc, xbmcgui=gui, xbmcaddon=addon, xbmcvfs=vfs)
