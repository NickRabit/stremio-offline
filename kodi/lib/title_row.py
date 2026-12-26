"""One addon row opened on its own pages, as the TV app's addon row screen."""

from . import title_model
from .api import ApiError
from .browse import GridPage
from .sections import HOME
from .shell import tv

# The TV asks for the next page from the last four cards of an addon row.
NEAR_CARDS = 4


def _retry_card():
    return {
        "name": tv("common_retry"), "under": "", "poster": None, "wide": None,
        "percent": 0, "open": None, "page": None, "target": None, "key": "retry",
        "face": "reset", "_retry": True,
    }


class TitleRowPage(GridPage):
    """An addon catalogue row with every title in it, paged as the focus comes near the end."""

    SKIN = "stremio-browse.xml"
    HERE, inside = HOME, True

    def __init__(self, *args, **about):
        row = about.pop("row", {})
        self.row = row if isinstance(row, dict) else {}
        more = self.row.get("more") if isinstance(self.row.get("more"), dict) else {}
        self.more = more
        self.exclude = about.pop("exclude", None)
        self.heading = about.pop("heading", None) or self._heading()
        shape = self.row.get("shape")
        self._shape = shape if shape in ("landscape", "square") else ""
        self.WIDE = self._shape == "landscape"
        self.SHAPE = "square" if self._shape == "square" else ""
        super().__init__(*args, **about)
        self.seen, self.skip, self.done = set(), 0, False
        self._more_failed = False

    def _heading(self):
        if self.row.get("kind") == "related":
            return tv("detail_related")
        return title_model.addon_row_heading(self.row, tv)

    def _set_shape(self, shape):
        self._shape = shape if shape in ("landscape", "square") else ""
        self.WIDE = self._shape == "landscape"
        self.SHAPE = "square" if self._shape == "square" else ""
        self.setProperty("shape", self.SHAPE or ("wide" if self.WIDE else "poster"))

    def start(self):
        self.fresh()
        self._clear()
        self.seen, self.skip, self.done, self._more_failed = set(), 0, False, False
        self.draw_rail()
        self.setProperty("eyebrow", "")
        self.setProperty("heading", self.heading)
        self.setProperty("lead", "")
        self.setProperty("first", "")
        self.setProperty("second", "")
        self.setProperty("note", "")
        self.setProperty("state", "loading")
        self._claim()
        self.work(self._load, True)

    def _ask(self, skip):
        return self.client.catalogue(
            self.more.get("addon"), self.more.get("type"), self.more.get("catalog"),
            skip, extra=self.more.get("extra") or {})

    def _load(self, turn, first):
        try:
            try:
                answer = self._ask(self.skip)
            except ApiError as error:
                if error.status == 401:
                    raise
                if not self.current(turn):
                    return
                if first:
                    self.failed(tv("detail_row_failed"))
                else:
                    self._page_failed()
                return
            if not self.current(turn):
                return
            answer = answer if isinstance(answer, list) else []
            if first and not self.row.get("shape"):
                shared = title_model.shared_shape(answer)
                if shared:
                    self._set_shape(shared)
            cards, keys = title_model.row_titles(
                answer, self.more.get("type"), exclude=self.exclude, seen=self.seen)
            if self.WIDE:
                for card in cards:
                    card["wide"] = card.get("wide") or card.get("poster")
            self.seen.update(keys)
            self.skip += len(answer)
            if cards:
                self._add_cards(cards)
            if first:
                self.done = not cards
                self.setProperty("note", tv("detail_row_empty") if not cards else "")
                self.setProperty("state", "ready")
                if cards:
                    self.focus_list()
                else:
                    self.setFocusId(self.top_button())
            elif not answer or not keys:
                self.done = True
        finally:
            self._release(turn)

    def _page_failed(self):
        self._more_failed = True
        self.setProperty("note", tv("detail_row_failed"))
        self._add_cards([_retry_card()])

    def _retry_more(self):
        with self.lock:
            if self._busy or not self._more_failed:
                return
            kept = [card for card in self.cards if not card.get("_retry")]
            self._refill(kept, len(kept) - 1)
            self._more_failed = False
            self.setProperty("note", "")
            if not self._claim():
                return
        self.work(self._more)

    def _more(self, turn):
        try:
            self._load(turn, False)
        finally:
            self._release(turn)

    def moved(self):
        if self._busy or self.done or self._more_failed or not self.current(self.turn):
            return
        if self._place() >= len(self.cards) - NEAR_CARDS and self._claim():
            self.work(self._more)

    def retry(self):
        self.start()

    def clicked(self, control):
        if control == 100:
            with self.lock:
                at = self._selected()
                card = self.cards[at] if 0 <= at < len(self.cards) else None
            if card and card.get("_retry"):
                self._retry_more()
                return
        super().clicked(control)
