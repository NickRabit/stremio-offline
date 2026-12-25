"""The rail on the left, the same on Home and on every page it leads to."""

import time
from urllib.parse import quote

import xbmcgui

from .diagnostics import diagnostics
from .shell import BACK, MENU, text, tv

SEARCH, HOME, CATALOGUE, LIBRARIES, MORE, RESUME, FAVOURITES, LISTS, DOWNLOADS = 41, 45, 42, 44, 43, 46, 47, 48, 49
RAIL = (SEARCH, HOME, CATALOGUE, LIBRARIES, RESUME, FAVOURITES, LISTS, DOWNLOADS, MORE)
LEAVE_WAIT = 2
PROFILE_COLORS = ("FF9B3F36", "FF8A5A2B", "FF477A48", "FF2F7474", "FF3B63A0", "FF704C9B", "FF9A3F6E", "FF666B75")


def _profile(account):
    name = str(account.get("username") or "").strip()
    avatar = account.get("avatar") if isinstance(account.get("avatar"), dict) else {}
    picture = ""
    if avatar.get("kind") == "preset" and avatar.get("id"):
        picture = "/avatars/%s.svg" % quote(str(avatar["id"]), safe="")
    elif avatar.get("kind") == "custom" and avatar.get("url"):
        picture = str(avatar["url"])
    color = PROFILE_COLORS[sum(ord(one) for one in name.casefold()) % len(PROFILE_COLORS)]
    return name[:1].upper(), picture, color


def page_of(own):
    from .browse import CataloguePage, SearchPage
    from .downloads import DownloadsPage
    from .feeds import FavouritesPage, ListsPage, ResumePage
    from .library import LibrariesPage
    return {SEARCH: SearchPage, CATALOGUE: CataloguePage, LIBRARIES: LibrariesPage, RESUME: ResumePage,
            FAVOURITES: FavouritesPage, LISTS: ListsPage, DOWNLOADS: DownloadsPage}[own]


class Railed:
    """Mixed into a page with the rail. `HERE` is the page's own place in it."""

    HERE = HOME
    # A page opened inside its section; Back returns to the page before it.
    inside = False
    # Where the rail leads from here, read by the page under this one.
    going = None
    _leaving = 0

    def draw_rail(self):
        self.setProperty("here", str(self.HERE))
        initial, picture, color = _profile(getattr(self.session, "account", None) or {})
        picture = self.session.client.url(picture) if picture else None
        self.setProperty("account.initial", initial)
        self.setProperty("account.avatar", picture or "")
        self.setProperty("account.color", color)
        for name, on in getattr(self.session, "limits", {}).items():
            self.setProperty(name, "1" if on else "")

    def limit(self, account):
        """A child sees fewer sections, as on the TV."""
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
        choices = [("refresh", 32021), ("facts", 32022), ("signout", 32023), ("close", 32020)]
        at = xbmcgui.Dialog().select("Stremio Offline", [text(number) for _, number in choices])
        chosen = choices[at][0] if at >= 0 else None
        if chosen in ("close", "signout"):
            self.session.leave(chosen)
        elif chosen == "refresh":
            self.retry()
        elif chosen == "facts":
            xbmcgui.Dialog().textviewer(text(32022), diagnostics(self.session.art.count))
