"""The account's own pages: Continue watching, Favourites and Lists."""

from . import model, sections
from .api import ApiError
from .browse import LEAD, LIST, GridPage
from .browse_model import FILTER, FILTER_BUTTONS, near_end
from .shell import explain, say, text, tv, tv_count

PAGE = 60
FILTERS = ("all", "movies", "series")


class FeedPage(GridPage):
    """A list the server gives in pages. Coming back to it reads it again, as a title may have left it."""

    FILTERED = True

    def __init__(self, *args, **about):
        super().__init__(*args, **about)
        self.filter = 0
        self.skip = 0
        self.done = True

    def ask(self, skip):
        """One page of the server's answer: {"items", "total", "partial"}."""
        raise NotImplementedError

    def make(self, raw):
        """The card of one entry, or None for a kind this version does not know. Needs a `key`."""
        raise NotImplementedError

    def empty(self):
        """What the page says when there is nothing."""
        raise NotImplementedError

    def start(self):
        self.draw_rail()
        self.name_page()
        if self.FILTERED:
            self._name_filters(tv("resume_filter_" + name) for name in FILTERS)
        self._reload()

    def _name_filters(self, names):
        for at, words in enumerate(names):
            self.setProperty("filter%d" % at, words)

    def name_page(self):
        """Writes the heading."""

    def _reload(self):
        self.fresh()
        self._clear()
        self.skip, self.done = 0, False
        self.pick("picked", str(self.filter), FILTER_BUTTONS, FILTER + self.filter)
        self.setProperty("note", "")
        self.setProperty("state", "loading")
        self._claim()
        self.work(self._load)

    def _read(self, turn, skip, until):
        """The cards from `skip` on, at least up to `until`: (cards, the next skip, whether that was all, partial)."""
        cards, partial = [], False
        while True:
            answer = self.ask(skip)
            answer = answer if isinstance(answer, dict) else {}
            raws = answer.get("items") if isinstance(answer.get("items"), list) else []
            cards += [made for made in (self.make(raw) for raw in raws if isinstance(raw, dict)) if made]
            partial = partial or answer.get("partial") is True
            skip += len(raws)
            total = answer.get("total")
            done = not raws or not isinstance(total, int) or skip >= total
            if done or skip >= until or not self.current(turn):
                return cards, skip, done, partial

    def _load(self, turn):
        try:
            cards, skip, done, partial = self._read(turn, 0, 1)
            with self.lock:
                if not self.current(turn):
                    return
                self.skip, self.done = skip, done
                self._add_cards(self._new(cards))
                self._say(partial)
                self.setProperty("state", "ready")
            self.focus_list()
        finally:
            self._release(turn)

    def _say(self, partial):
        self.setProperty("note", "[CR]".join(words for words in (tv("media_server_personal_partial") if partial else "", "" if self.cards else self.empty()) if words))

    def _new(self, cards):
        known, new = {card["key"] for card in self.cards}, []
        for card in cards:
            if card["key"] not in known:
                known.add(card["key"])
                new.append(card)
        return new

    def _more(self, turn):
        try:
            cards, skip, done, _ = self._read(turn, self.skip, self.skip + 1)
            with self.lock:
                if self.current(turn):
                    self.skip, self.done = skip, done
                    self._add_cards(self._new(cards))
        except ApiError as error:
            self._no_more(turn, error)
        finally:
            self._release(turn)

    def returned(self):
        if self.getProperty("state") != "ready":
            self._reload()
            return
        self.fresh()
        self._claim()
        self.work(self._again)

    def _again(self, turn):
        """Reads as much as was shown; what is on screen stays until the answer lands."""
        try:
            cards, skip, done, partial = self._read(turn, 0, self.skip)
            with self.lock:
                if not self.current(turn):
                    return
                before, at = self.cards, self._selected()
                self.cards = []
                cards = self._new(cards)
                self.cards, self.skip, self.done = before, skip, done
                if cards != before:
                    keys = [card["key"] for card in cards]
                    held = before[at]["key"] if 0 <= at < len(before) else None
                    self._refill(cards, keys.index(held) if held in keys else at)
                self._say(partial)
        except ApiError as error:
            if error.status == 401:
                raise
            if error.status in (403, 404):
                leave = False
                with self.lock:
                    if self.current(turn):
                        self._clear()
                        self.name = ""
                        leave = True
                if leave:
                    self.close()
        finally:
            self._release(turn)

    def moved(self):
        if self._busy or self.done or not near_end(self._place(), len(self.cards), self.COLUMNS):
            return
        if self._claim():
            self.work(self._more)

    def retry(self):
        self._reload()

    def content(self):
        self.setFocusId(LIST if self.cards else self.top_button())

    def top_button(self):
        return FILTER + self.filter if self.getProperty("filter%d" % self.filter) else super().top_button()

    def clicked(self, control):
        if FILTER <= control < FILTER + len(FILTERS):
            if control - FILTER != self.filter:
                self.filter = control - FILTER
                self._reload()
        else:
            super().clicked(control)


class ResumePage(FeedPage):
    HERE, COLUMNS, WIDE = sections.RESUME, 4, True

    def __init__(self, *args, **about):
        super().__init__(*args, **about)
        self.plays = False

    def name_page(self):
        self.setProperty("eyebrow", tv("nav_resume"))
        self.setProperty("heading", tv("resume_title"))

    def ask(self, skip):
        if not skip:
            self.plays = self.client.resume_plays()
        return self.client.resume(FILTERS[self.filter], skip)

    def make(self, raw):
        return model.card(raw, tv)

    def empty(self):
        name = "resume_empty_%s_" % FILTERS[self.filter]
        return "%s[CR]%s" % (tv(name + "title"), tv(name + "text"))

    def open_card(self, card, autoplay=False):
        super().open_card(card, autoplay=self.plays and not card["pending"])


class FavouritesPage(FeedPage):
    HERE = sections.FAVOURITES

    def name_page(self):
        self.setProperty("eyebrow", tv("nav_favorites"))
        self.setProperty("heading", tv("favorites_title"))

    def ask(self, skip):
        return self.client.favourites(FILTERS[self.filter], skip)

    def make(self, raw):
        return model.favourite_card(raw)

    def empty(self):
        return tv("favorites_empty_%s_text" % FILTERS[self.filter])


class ListsPage(FeedPage):
    """The account's lists; once somebody shares one with it, two buttons tell them apart."""

    HERE, FILTERED = sections.LISTS, False

    def __init__(self, *args, **about):
        super().__init__(*args, **about)
        self.stored = True

    def name_page(self):
        self.setProperty("eyebrow", tv("nav_lists"))
        self.setProperty("heading", tv("nav_lists"))

    def ask(self, skip):
        answer = self.client.lists() or {}
        self.stored = answer.get("available") is not False
        found = [one for one in answer.get("lists") or [] if isinstance(one, dict)]
        shared = [one for one in found if not one.get("own")]
        if not shared:
            self.filter = 0
        self._name_filters((tv("lists_own"), tv("lists_shared")) if shared else ("", ""))
        self.pick("picked", str(self.filter), FILTER_BUTTONS, FILTER + self.filter)
        return {"items": shared if self.filter else [one for one in found if one.get("own")]}

    def make(self, raw):
        return model.list_card(raw, tv, lambda count: tv_count("lists_count", count)) if raw.get("id") else None

    def empty(self):
        return tv("lists_empty" if self.stored else "lists_unavailable")


class ListPage(FeedPage):
    """The titles of one list."""

    HERE, FILTERED, inside = sections.LISTS, False, True

    def __init__(self, *args, **about):
        card = about.pop("card")
        super().__init__(*args, **about)
        self.own, self.name, self.pinned = card["page"][1], card["name"], card["pinned"]
        self.pinning = False

    def name_page(self):
        self.setProperty("eyebrow", tv("nav_lists"))
        self.setProperty("heading", self.name)
        self.setProperty("lead", tv("lists_unpin" if self.pinned else "lists_pin"))

    def ask(self, skip):
        answer = self.client.list_titles(self.own, skip)
        about = answer.get("list") if isinstance(answer, dict) and isinstance(answer.get("list"), dict) else {}
        if not self.pinning:
            self.pinned = bool(about.get("pinned", self.pinned))
        self.name = str(about.get("name") or self.name)
        self.name_page()
        return answer

    def make(self, raw):
        return model.listed_card(raw)

    def empty(self):
        return tv("lists_empty_list")

    def clicked(self, control):
        if control != LEAD:
            super().clicked(control)
        elif not self.pinning:
            self.pinning = True
            self.pinned = not self.pinned
            self.name_page()
            self.work(self._pin, self.pinned)

    def _pin(self, turn, wanted):
        try:
            with self.session.writes:
                self.client.pin_list(self.own, wanted)
        except ApiError as error:
            self.pinned = not wanted
            self.name_page()
            if error.status == 401:
                raise
            if self.current(turn):
                say(explain(error))
        finally:
            self.pinning = False
