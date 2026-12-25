"""Libraries of Jellyfin, Emby and Plex, and one film or series from them."""

from . import remote_model
from .api import ApiError
from .browse import FIRST, GridPage
from .browse_model import near_end
from .sections import LIBRARIES
from .shell import text, tv


class RemoteLibraryPage(GridPage):
    HERE, inside = LIBRARIES, True

    def __init__(self, *args, **about):
        card = about.pop("card", {})
        super().__init__(*args, **about)
        self.card = card if isinstance(card, dict) else {}
        page = self.card.get("page") if isinstance(self.card.get("page"), (tuple, list)) else ()
        self.library = page[1] if len(page) > 1 and isinstance(page[1], dict) else {}
        self.parent = self.card.get("parent")
        self.titles = True
        self.cursor = None
        self.seen = set()
        self.done = True

    def start(self):
        self.draw_rail()
        self.setProperty("eyebrow", tv("nav_library"))
        self.titles = remote_model.opening_titles(self.library, self.parent)
        self._reload()

    def _heading(self):
        if self.parent:
            return str(self.card.get("name") or "")
        return str(self.library.get("name") or self.card.get("name") or "")

    def _label(self):
        if remote_model.reloads(self.library, self.parent):
            return text(32021)
        return text(32082 if self.titles else 32081)

    def _reload(self):
        self.fresh()
        self._clear()
        self.cursor = None
        self.seen = set()
        self.done = False
        self.setProperty("heading", self._heading())
        self.setProperty("first", self._label())
        self.setProperty("second", "")
        self.setProperty("note", "")
        self.setProperty("state", "loading")
        self._claim()
        self.work(self._load)

    def _toggle(self):
        if not remote_model.reloads(self.library, self.parent):
            self.titles = not self.titles
        self._reload()

    def retry(self):
        self._reload()

    def clicked(self, control):
        if control == FIRST:
            self._toggle()
        else:
            super().clicked(control)

    def moved(self):
        if self._busy or self.done:
            return
        if near_end(self._place(), len(self.cards)):
            if self._claim():
                self.work(self._more)

    def _load(self, turn):
        try:
            self._pages(turn, True)
        finally:
            self._release(turn)

    def _more(self, turn):
        try:
            if not self.done:
                self._pages(turn, False)
        finally:
            self._release(turn)

    def _pages(self, turn, first):
        while self.current(turn) and not self.done:
            try:
                page = self.client.remote_page(self.library.get("id"), self.titles, None if self.titles else self.parent, self.cursor)
            except ApiError as error:
                if error.status == 401 or first:
                    raise
                return
            if not self.current(turn):
                return
            items = page.get("items") if isinstance(page, dict) else None
            cursor = page.get("cursor") if isinstance(page, dict) else None
            fresh = []
            with self.lock:
                if not self.current(turn):
                    return
                for card in remote_model.cards(items, self.library):
                    if card["id"] in self.seen:
                        continue
                    self.seen.add(card["id"])
                    fresh.append(card)
                if fresh:
                    self._add_cards(fresh)
            if first:
                self.setProperty("note", "" if self.cards else text(32076))
                self.setProperty("state", "ready")
                self.focus_list()
                first = False
            if not cursor or cursor == self.cursor:
                self.done = True
                return
            self.cursor = cursor
            if not near_end(self._place(), len(self.cards)):
                return
