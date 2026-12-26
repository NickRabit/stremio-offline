"""The libraries the account sees: ours, and those of Jellyfin, Emby and Plex."""

from .api import ApiError
from .browse import GridPage
from .browse_model import FILTER, FILTER_BUTTONS
from .model import mosaic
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
    return session.show(page, page.SKIN, card=card) if page else None


def local_libraries(answer, libraries):
    """Cards from the library root. One library alone answers with its content, so it gets a card here."""
    if not isinstance(answer, dict):
        return []
    items = [one for one in answer.get("items") or [] if isinstance(one, dict)]
    if not any(one.get("kind") == "library" for one in items):
        only = libraries[0] if len(libraries) == 1 else {}
        if not items and not only:
            return []
        files = sum(one.get("fileCount") or 0 if one.get("kind") == "folder" else 1 for one in items)
        poster = next((one[name] for one in items for name in ("mosaic", "poster") if one.get(name)), None)
        return [_own(only.get("name") or tv("tv_library_title"), files, only.get("unreachable"), poster, "", only.get("id"))]
    return [_own(one.get("name"), one.get("fileCount") or 0, one.get("unreachable"), one.get("mosaic") or one.get("poster") or next(iter(one.get("posters") or []), None), one.get("path") or "", one.get("libraryId"))
            for one in items if one.get("kind") == "library" and one.get("enabled") is not False]


def _own(name, files, unreachable, poster, path, library):
    under = tv("library_unreachable") if unreachable else tv("tv_library_files") % files
    return dict(_card(name, under, mosaic(poster) if "/mosaic" in str(poster) else poster, ("local", path)), count="" if unreachable else str(files), library=library)


def remote_libraries(found):
    return [_card(one.get("name"), PROVIDERS.get(one.get("provider"), ""), one.get("poster"), ("remote-library", one))
            for one in sorted(found, key=lambda one: one.get("order") or 0) if one.get("enabled") is not False]


def _card(name, under, poster, page):
    return {"name": str(name or ""), "under": under, "poster": poster, "wide": poster, "percent": 0, "open": None, "target": None, "page": page, "face": "folder"}


class LibrariesPage(GridPage):
    """Every library as a wide tile; the buttons narrow them to our own or to the media servers'."""

    HERE, COLUMNS, SHAPE = LIBRARIES, 2, "tile"
    FILTERS = ("media_server_filter_all", "media_server_tab_files", "media_server_tab_servers")

    def __init__(self, *args, **about):
        super().__init__(*args, **about)
        self.filter = 0
        self.found = []

    def start(self):
        self.draw_rail()
        self.setProperty("eyebrow", tv("nav_library"))
        self.fresh()
        self._clear()
        self.found = []
        self.setProperty("heading", tv("tv_library_title"))
        for at, words in enumerate(self.FILTERS):
            self.setProperty("filter%d" % at, tv(words))
        self.pick("picked", str(self.filter), FILTER_BUTTONS, FILTER + self.filter)
        self.setProperty("note", "")
        self.setProperty("state", "loading")
        self.work(self._load)

    def retry(self):
        self.start()

    def top_button(self):
        return FILTER + self.filter

    def _own_libraries(self):
        try:
            names = [one for one in self.client.libraries() or [] if isinstance(one, dict) and one.get("enabled") is not False]
        except ApiError as error:
            if error.status == 401:
                raise
            names = []
        return local_libraries(self.client.library(), names)

    def _load(self, turn):
        found, failure = [], None
        for ask in (self._own_libraries, lambda: remote_libraries(self.client.remote_libraries())):
            try:
                found += ask()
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
            self.found = found
            self._narrow()
        self.setProperty("state", "ready")
        self.focus_list()
        for card in found:
            if not self.current(turn):
                return
            if card["page"][0] == "remote-library" and card["page"][1].get("mosaic"):
                self.borrow_picture(turn, card, card["page"][1].get("id"))

    def _narrow(self):
        kind = (None, "local", "remote-library")[self.filter]
        cards = [card for card in self.found if kind in (None, card["page"][0])]
        self._clear()
        self._add_cards(cards)
        self.setProperty("note", "" if cards else tv("media_server_empty_shared") if kind == "remote-library" else text(32077))

    def clicked(self, control):
        if FILTER <= control < FILTER + len(self.FILTERS):
            with self.lock:
                self.filter = control - FILTER
                self.pick("picked", str(self.filter), FILTER_BUTTONS, FILTER + self.filter)
                self._narrow()
        else:
            super().clicked(control)
