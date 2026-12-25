"""The rail on the left, the same on Home and on every page it leads to."""

import time

import xbmcgui

from .diagnostics import diagnostics
from .shell import BACK, MENU, text, tv

SEARCH, HOME, CATALOGUE, LIBRARIES, MORE, RESUME, FAVOURITES, LISTS = 41, 45, 42, 44, 43, 46, 47, 48
RAIL = (SEARCH, HOME, CATALOGUE, LIBRARIES, RESUME, FAVOURITES, LISTS, MORE)
LEAVE_WAIT = 2


def page_of(own):
    from .browse import CataloguePage, SearchPage
    from .feeds import FavouritesPage, ListsPage, ResumePage
    from .library import LibrariesPage
    return {SEARCH: SearchPage, CATALOGUE: CataloguePage, LIBRARIES: LibrariesPage, RESUME: ResumePage, FAVOURITES: FavouritesPage, LISTS: ListsPage}[own]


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
        for name, on in getattr(self.session, "limits", {}).items():
            self.setProperty(name, "1" if on else "")

    def limit(self, account):
        """A child sees fewer sections, as on the TV."""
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
