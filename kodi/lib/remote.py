"""Libraries of Jellyfin, Emby and Plex, and one film or series from them."""

from . import remote_model, shuffle
from .api import ApiError
from .browse import LEAD, FIRST, GridPage, open_search
from .browse_model import near_end
from .sections import LIBRARIES
from .shell import tv
from .side import option

TYPES = {None: "catalog_all_genres", "movie": "media_server_filter_movies", "series": "media_server_filter_series"}


def preview(card):
    """Whether a card borrows its picture from what is inside: a folder, or a show nobody recognised."""
    return not card["poster"] and card["kind"] in ("folder", "series")


class RemoteLibraryPage(GridPage):
    HERE, inside = LIBRARIES, True

    def __init__(self, *args, **about):
        card = about.pop("card", {})
        super().__init__(*args, **about)
        self.card = card if isinstance(card, dict) else {}
        page = self.card.get("page") if isinstance(self.card.get("page"), (tuple, list)) else ()
        self.library = page[1] if len(page) > 1 and isinstance(page[1], dict) else {}
        self.parent = self.card.get("parent")
        self.mode = remote_model.mode(self.library, self.parent)
        self.kind = None
        self.cursor = None
        self.seen = set()
        self.done = True

    def start(self):
        self.draw_rail()
        self.setProperty("eyebrow", tv("nav_library"))
        self.setProperty("lead", tv("tv_nav_search"))
        self._reload()

    def _heading(self):
        if self.parent:
            return str(self.card.get("name") or "")
        return str(self.library.get("name") or self.card.get("name") or "")

    def _reload(self):
        self.fresh()
        self._clear()
        self.cursor = None
        self.seen = set()
        self.done = False
        self.setProperty("heading", self._heading())
        self.setProperty("first", tv(TYPES[self.kind]))
        self.setProperty("note", "")
        self.setProperty("state", "loading")
        shuffle.toolbar(self)
        self._claim()
        self.work(self._load)

    def _pick_type(self):
        def pick(kind):
            if kind != self.kind:
                self.kind = kind
                self._reload()
        self.open_side(tv("tv_library_type_panel"), [option(tv(words), lambda kind=kind: pick(kind), on=kind == self.kind) for kind, words in TYPES.items()])

    def _search(self):
        place = {"libraryId": self.library.get("id")}
        if self.parent:
            place["parentId"] = self.parent
        open_search(self, {"sources": ["local", "remote"], "source": "remote", "library": place, "title": self._heading()})

    def retry(self):
        self._reload()

    def clicked(self, control):
        if shuffle.click(self, control):
            return
        if control == FIRST:
            self._pick_type()
        elif control == LEAD:
            self._search()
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
                page = self.client.remote_page(self.library.get("id"), self.mode, self.parent, self.cursor, self.kind)
            except ApiError as error:
                if not first and error.status == 409 and self.cursor:
                    # The server's connection changed; what is already shown is left out by `seen`.
                    self.cursor = None
                    continue
                if first:
                    raise
                return self._no_more(turn, error)
            if not self.current(turn):
                return
            items = page.get("items") if isinstance(page, dict) else None
            cursor = page.get("cursor") if isinstance(page, dict) else None
            fresh = []
            with self.lock:
                if not self.current(turn):
                    return
                for card in remote_model.cards(remote_model.offered(items, self.mode, self.kind), self.library):
                    if card["id"] in self.seen:
                        continue
                    self.seen.add(card["id"])
                    fresh.append(card)
                if fresh:
                    self._add_cards(fresh)
                if not cursor or cursor == self.cursor:
                    self.done = True
                else:
                    self.cursor = cursor
            if self.library.get("mosaic") and any(preview(card) for card in fresh):
                self.work(self._previews, fresh)
            if first and self.current(turn):
                self.setProperty("note", "" if self.cards else tv("media_server_empty_items"))
                self.setProperty("state", "ready")
                self.focus_list()
                first = False
            if self.done or not near_end(self._place(), len(self.cards)):
                return

    def _previews(self, turn, cards):
        for card in cards:
            if not self.current(turn):
                return
            if preview(card):
                self.borrow_picture(turn, card, self.library.get("id"), card["id"])
