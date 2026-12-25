"""The libraries the account sees: ours, and those of Jellyfin, Emby and Plex."""

from .api import ApiError
from .browse import GridPage
from .sections import LIBRARIES
from .shell import text, tv

PROVIDERS = {"jellyfin": "Jellyfin", "emby": "Emby", "plex": "Plex"}


def open_page(session, card):
    """Opens the page `card["page"]` names and returns where its rail leads, see `Session.show`. Only
    from a window callback."""
    from .feeds import ListPage
    from .local import LocalPage
    from .remote import RemoteLibraryPage
    page = {"local": LocalPage, "remote-library": RemoteLibraryPage, "list": ListPage}.get(card["page"][0])
    return session.show(page, "stremio-browse.xml", card=card) if page else None


def local_libraries(answer):
    """Cards from the library root. One library alone answers with its content, so it gets a card here."""
    if not isinstance(answer, dict):
        return []
    items = [one for one in answer.get("items") or [] if isinstance(one, dict)]
    if not any(one.get("kind") == "library" for one in items):
        return [_card(text(32080), "", None, ("local", ""))] if items else []
    return [_card(one.get("name"), text(32078) if one.get("unreachable") else "", one.get("mosaic") or one.get("poster"), ("local", one.get("path") or ""))
            for one in items if one.get("kind") == "library" and one.get("enabled") is not False]


def remote_libraries(found):
    return [_card(one.get("name"), PROVIDERS.get(one.get("provider"), ""), one.get("poster"), ("remote-library", one))
            for one in sorted(found, key=lambda one: one.get("order") or 0) if one.get("enabled") is not False]


def _card(name, under, poster, page):
    return {"name": str(name or ""), "under": under, "poster": poster, "wide": poster, "percent": 0, "open": None, "target": None, "page": page}


class LibrariesPage(GridPage):
    HERE = LIBRARIES

    def start(self):
        self.draw_rail()
        self.setProperty("eyebrow", tv("nav_library"))
        self.fresh()
        self._clear()
        self.setProperty("heading", tv("tv_library_title"))
        self.setProperty("first", text(32021))
        self.setProperty("note", "")
        self.setProperty("state", "loading")
        self.work(self._load)

    def retry(self):
        self.start()

    def _load(self, turn):
        found, failure = [], None
        for ask, read in ((self.client.library, local_libraries), (self.client.remote_libraries, remote_libraries)):
            try:
                found += read(ask())
            except ApiError as error:
                if error.status == 401:
                    raise
                failure = failure or error
            if not self.current(turn):
                return
        if failure and not found:
            raise failure
        with self.lock:
            if not self.current(turn):
                return
            self._add_cards(found)
        self.setProperty("note", "" if found else text(32077))
        self.setProperty("state", "ready")
        self.focus_list()

    def clicked(self, control):
        if control == 21:
            self.start()
        else:
            super().clicked(control)
