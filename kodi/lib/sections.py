"""The rail on the left, the same on Home and on every page it leads to."""

import os
import re
import time

import xbmcgui

from .settings import SettingsMixin
from .shell import BACK, FOLDER, MENU, list_item, tv

SEARCH, HOME, CATALOGUE, LIBRARIES, MORE, RESUME, FAVOURITES, LISTS, DOWNLOADS = 41, 45, 42, 44, 43, 46, 47, 48, 49
RAIL = (SEARCH, HOME, CATALOGUE, LIBRARIES, RESUME, FAVOURITES, LISTS, DOWNLOADS, MORE)
LEAVE_WAIT = 2
PROFILE_COLORS = ("FF9B3F36", "FF8A5A2B", "FF477A48", "FF2F7474", "FF3B63A0", "FF704C9B", "FF9A3F6E", "FF666B75")
PRESET = re.compile(r"^[a-z0-9-]+$")


def _profile(account):
    name = str(account.get("username") or "").strip()
    avatar = account.get("avatar") if isinstance(account.get("avatar"), dict) else {}
    value = 7
    for letter in name.lower():
        low = value & 0xFFFFFFFF
        signed = low - 0x100000000 if low >= 0x80000000 else low
        value = signed * 31 + ord(letter)
    return name[:1].upper(), PROFILE_COLORS[abs(value) % len(PROFILE_COLORS)], avatar


def avatar_path(avatar):
    """A generated local picture for one of the server's preset avatars."""
    if avatar.get("kind") != "preset":
        return None
    own = str(avatar.get("id") or "")
    if not PRESET.fullmatch(own):
        return None
    path = os.path.join(FOLDER, "resources", "skins", "Default", "media", "avatars", own + ".png")
    return path if os.path.isfile(path) else None


def page_of(own):
    from .browse import CataloguePage
    from .downloads import DownloadsPage
    from .feeds import FavouritesPage, ListsPage, ResumePage
    from .library import LibrariesPage
    from .search import SearchPage
    return {SEARCH: SearchPage, CATALOGUE: CataloguePage, LIBRARIES: LibrariesPage, RESUME: ResumePage,
            FAVOURITES: FavouritesPage, LISTS: ListsPage, DOWNLOADS: DownloadsPage}[own]


class Railed(SettingsMixin):
    """Mixed into a page with the rail. `HERE` is the page's own place in it."""

    HERE = HOME
    # A page opened inside its section; Back returns to the page before it.
    inside = False
    # Where the rail leads from here, read by the page under this one.
    going = None
    _leaving = 0

    def draw_rail(self):
        self.setProperty("here", str(self.HERE))
        account = getattr(self.session, "account", None) or {}
        initial, color, avatar = _profile(account)
        item = list_item(str(account.get("username") or ""))
        item.setProperty("initial", initial)
        item.setProperty("color", color)
        if avatar.get("kind") == "preset":
            item.setProperty("preset", "1")
            path = avatar_path(avatar)
            if path:
                item.setArt({"avatar": path})
        elif avatar.get("kind") == "custom" and avatar.get("url"):
            self.session.art.put(item, "avatar", str(avatar["url"]))
        control = self.getControl(MORE)
        control.reset()
        control.addItems([item])
        for name, on in getattr(self.session, "limits", {}).items():
            self.setProperty(name, "1" if on else "")

    def limit(self, account):
        """A child sees fewer sections, as on the TV."""
        limit = getattr(self.session, "limit", None)
        if callable(limit):
            limit(account)
        else:
            self.session.account = account if isinstance(account, dict) else {}
            child = bool(account.get("child"))
            self.session.limits = {"child": child, "nocatalogue": child and account.get("catalogue") is not True}
        self.draw_rail()

    def go(self, own, **about):
        """Leads to the section `own`. The pages over Home close and Home opens it."""
        self.going = own
        self.close()

    def content(self):
        """Hands the focus back to the page."""

    def rail_click(self, control):
        """True when `control` is one of the rail's."""
        if control not in RAIL:
            return False
        if control == MORE:
            self.menu()
        elif control == self.HERE and not self.inside:
            self.content()
        else:
            self.go(control)
        return True

    def rail_action(self, action):
        """True when the key was Back or the menu key. Back goes to the rail first; there a second press leaves."""
        if action.getId() == MENU:
            self.menu()
        elif action.getId() not in BACK:
            return False
        elif self.inside:
            self.close()
        elif self.getFocusId() not in RAIL:
            self.setFocusId(self.HERE)
        elif time.time() - self._leaving < LEAVE_WAIT:
            self.session.leave("close")
        else:
            self._leaving = time.time()
            xbmcgui.Dialog().notification("Stremio Offline", tv("tv_back_to_exit"), time=LEAVE_WAIT * 1000, sound=False)
        return True

    def menu(self):
        self.open_settings()
