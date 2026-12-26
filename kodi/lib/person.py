"""A person's filmography, with the text search and title page it leads to."""

import xbmc
import xbmcgui

from .api import ApiError
from .browse import LIST, GridPage
from .page import RETRY
from .shell import BACK, explain, list_item, say, tv, tv_count

SEARCH, SECTION, PORTRAIT = 21, 31, 60
ACTING, CREW = "acting", "crew"
JOBS = {
    "director": "detail_role_director",
    "writer": "detail_role_writer",
    "creator": "detail_role_creator",
    "novel": "detail_role_novel",
}


def _whole(value):
    return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else None


def _positive(value):
    if _whole(value) and value:
        return value
    try:
        number = int(str(value or ""))
    except ValueError:
        return None
    return number if number > 0 else None


def _name(raw, key):
    value = raw.get(key)
    return value.strip() if isinstance(value, str) else ""


def _initials(name):
    parts = name.split()
    return (parts[0][:1] + (parts[-1][:1] if len(parts) > 1 else "")).upper() if parts else ""


def _title(raw):
    if not isinstance(raw, dict):
        return None
    kind, own = raw.get("type"), _name(raw, "id")
    tmdb_id = _positive(raw.get("tmdbId"))
    if kind not in ("movie", "series") or not own or not tmdb_id:
        return None
    jobs = [tv(JOBS[one]) for one in raw.get("jobs") or [] if isinstance(one, str) and one in JOBS]
    pieces = (
        _name(raw, "year"),
        tv("person_series" if kind == "series" else "person_movie"),
        " · ".join(jobs),
        _name(raw, "character"),
        tv("person_in_library") if raw.get("inLibrary") is True else "",
    )
    poster = _name(raw, "poster") or _name(raw, "background")
    return {
        "key": "%s:%s" % (kind, own),
        "name": _name(raw, "name"),
        "under": " · ".join(one for one in pieces if one),
        "caption": " · ".join(one for one in pieces if one),
        "poster": poster,
        "wide": None,
        "percent": 0,
        "watched": False,
        "open": {"type": kind, "id": own},
        "year": _name(raw, "year"),
        "tmdbId": tmdb_id,
    }


def _sections(raw):
    found = []
    listed = raw.get("sections") if isinstance(raw, dict) else None
    for section in listed if isinstance(listed, list) else []:
        if not isinstance(section, dict) or section.get("key") not in (ACTING, CREW):
            continue
        titles = section.get("titles") if isinstance(section.get("titles"), list) else []
        cards = [made for made in (_title(one) for one in titles) if made]
        if cards:
            found.append({"key": section["key"], "cards": cards})
    return found[:2]


def _error_words(error):
    if error.key == "err.personLookupFailed":
        return tv("err_person_lookup_failed")
    if error.key == "err.personUnavailable":
        return tv("err_person_unavailable")
    return explain(error)


def _child(page):
    account = getattr(page, "_account", None)
    if isinstance(account, dict) and account.get("child") is True:
        return True
    account = getattr(getattr(page, "session", None), "account", None)
    return isinstance(account, dict) and account.get("child") is True


class PersonPage(GridPage):
    """The TV person page: portrait, filmography sections and a text-search escape."""

    WIDE = False

    def __init__(self, *args, **about):
        person = about.pop("person", {})
        self.person = dict(person) if isinstance(person, dict) else {}
        self.from_title = str(about.pop("from_title", "") or "")
        super().__init__(*args, **about)
        self.sections = []
        self.active = 0
        self.name = _name(self.person, "name")
        self.opening = None
        self.fallback = False
        self.going = None

    def start(self):
        turn = self.fresh()
        self.setProperty("shape", "poster")
        with self.lock:
            self._clear()
            self.sections = []
            self.active = 0
            self.opening = None
            self.fallback = False
            self.going = None
        self.getControl(PORTRAIT).reset()
        for name in ("problem", "note", "name", "initials", "count", "picked", "section0", "section1"):
            self.clearProperty(name)
        self.setProperty("back", tv("person_back_to") % self.from_title if self.from_title else "")
        self.setProperty("search", tv("person_search_as_text") % self.name if self.name else "")
        self.setProperty("state", "loading")
        self._claim()
        self.work(self._load)
        return turn

    def _load(self, turn):
        try:
            try:
                answer = self.client.person(self.person.get("id"))
            except ApiError as error:
                if error.status == 401:
                    raise
                if not self.current(turn):
                    return
                if error.key == "err.personUnavailable":
                    self._unavailable(turn)
                else:
                    self.failed(_error_words(error))
                return
            if not self.current(turn):
                return
            if not isinstance(answer, dict):
                self.failed(tv("err_person_lookup_failed"))
                return
            sections = _sections(answer)
            with self.lock:
                if not self.current(turn):
                    return
                self.sections = sections
                self.active = 0
                self._show_person(answer)
                self._show_sections()
                if sections:
                    self._show_cards()
                    self.setProperty("state", "ready")
                else:
                    self.setProperty("state", "empty")
            if sections:
                self.focus_list()
            else:
                self.setFocusId(SEARCH)
        finally:
            self._release(turn)

    def _show_person(self, answer):
        shown = _name(answer, "name") or self.name
        self.name = shown
        photo = _name(answer, "photo") or _name(self.person, "photo")
        initials = _name(self.person, "initials") or _initials(shown)
        total = _whole(answer.get("total")) or 0
        known = _name(answer, "knownFor") or ACTING
        category = tv("person_acting" if known == ACTING else "person_crew")
        self.setProperty("initials", initials)
        self.setProperty("name", shown)
        self.setProperty("count", "%s · %s" % (category, tv_count("lists_count", total)))
        self.setProperty("search", tv("person_search_as_text") % shown if shown else "")
        item = list_item("")
        control = self.getControl(PORTRAIT)
        control.reset()
        control.addItems([item])
        self.session.art.put(item, "card", photo)

    def _show_sections(self):
        for at in range(2):
            section = self.sections[at] if at < len(self.sections) else None
            prop = "section%d" % at
            if section:
                self.setProperty(prop, tv("person_acting" if section["key"] == ACTING else "person_crew"))
            else:
                self.clearProperty(prop)
        self.active = min(self.active, len(self.sections) - 1) if self.sections else 0
        self.pick("picked", str(self.active) if self.sections else "", (31, 32), 31 + self.active if self.sections else None)

    def _show_cards(self, select=None):
        cards = self.sections[self.active]["cards"] if self.sections else []
        for card in cards:
            card["under"] = tv("person_opening") if card["key"] == self.opening else card["caption"]
        at = self._selected() if select is None else select
        self._refill(cards, at if at is not None and at >= 0 else 0)

    def _unavailable(self, turn):
        if not self.current(turn) or self.fallback:
            return
        self.fallback = True
        self.setProperty("state", "ready")
        self._leave_search()

    def _wake(self, turn, card):
        """Presses OK on `card`, so the worker never opens a window itself. Whoever has moved on is left alone."""
        xbmc.sleep(50)
        if (self.current(turn) and self.session.on_top(self) and self.getFocusId() == LIST
                and self._selected_card() is card):
            xbmc.executebuiltin("Action(Select)")

    def _leave_search(self):
        if not self.name:
            return
        self.going = {"search": self.name, "notice": tv("err_person_unavailable") if self.fallback else ""}
        self.close()

    def _selected_card(self):
        with self.lock:
            at = self._selected()
            return self.cards[at] if 0 <= at < len(self.cards) else None

    def _open(self, card):
        with self.lock:
            if not card or self.opening:
                return
            opened = card.get("open") or {}
            own = str(opened.get("id") or "")
            direct = own.startswith("tt") or card.get("resolved")
            resolving = own.startswith("tmdb:") and card.get("tmdbId")
            if not direct and not resolving:
                return
            if resolving and not direct:
                self.opening = card["key"]
                self._show_cards()
        if direct:
            if card.get("imdb") == "none":
                say(tv("person_no_imdb"))
            self.open_card(card)
            return
        self.work(self._resolve_title, card)

    def _resolve_title(self, turn, card):
        try:
            answer = self.client.person_title(card["open"]["type"], card["tmdbId"])
        except ApiError as error:
            if error.status == 401:
                raise
            if self.current(turn):
                self._title_failed(turn, card["key"], _error_words(error))
            return
        if not self.current(turn):
            return
        own = _name(answer, "id") if isinstance(answer, dict) else ""
        if not own:
            self._title_failed(turn, card["key"], tv("err_person_lookup_failed"))
            return
        with self.lock:
            if not self.current(turn) or self.opening != card["key"]:
                return
            card["open"]["id"] = own
            card["imdb"] = _name(answer, "imdb")
            card["resolved"] = True
            self.opening = None
            self._show_cards()
        self._wake(turn, card)

    def _title_failed(self, turn, key, words):
        with self.lock:
            if not self.current(turn) or self.opening != key:
                return
            self.opening = None
            self._show_cards()
        if self.current(turn):
            say(words)

    def _choose(self, at):
        if self.opening or not 0 <= at < len(self.sections) or at == self.active:
            return
        with self.lock:
            self.active = at
            self._show_sections()
            self._show_cards(0)
        self.setFocusId(LIST)

    def clicked(self, control):
        if control == RETRY:
            self.retry()
        elif control == SEARCH:
            self._leave_search()
        elif control in (SECTION, SECTION + 1):
            self._choose(control - SECTION)
        elif control == LIST:
            self._open(self._selected_card())

    def acted(self, action):
        if action.getId() in BACK:
            self.close()

    def retry(self):
        self.start()

    def top_button(self):
        return SECTION + self.active if self.sections else SEARCH

    def content(self):
        self.setFocusId(LIST if self.cards else self.top_button())


def _restore_title(page, person, at):
    if getattr(page.session, "closing", False):
        return
    people = getattr(page, "people", [])

    def matches(one):
        return (isinstance(one, dict) and one.get("id") == person.get("id") and one.get("name") == person.get("name")
                and one.get("under") == person.get("under"))

    valid = isinstance(at, int) and not isinstance(at, bool) and 0 <= at < len(people)
    same = at if valid and matches(people[at]) else next((index for index, one in enumerate(people) if matches(one)), None)
    if same is None:
        same = next((index for index, one in enumerate(people)
                     if isinstance(one, dict) and one.get("id") == person.get("id") and one.get("name") == person.get("name")), None)
    control = page.getControl(page.PEOPLE)
    if same is not None or valid:
        control.selectItem(same if same is not None else at)
    page.setFocusId(page.PEOPLE)


def _open_search(page, query, notice=""):
    from .search import SearchPage
    if notice:
        say(notice)
    page.session.show(SearchPage, SearchPage.SKIN, query=query, inside=True)


def open_person(page, person):
    """Open a person from a title, or start a text search when the person has no id."""
    if _child(page):
        return
    person = dict(person) if isinstance(person, dict) else {}
    name, own = _name(person, "name"), _positive(person.get("id"))
    at = page.getControl(page.PEOPLE).getSelectedPosition()
    if not own:
        if name:
            _open_search(page, name)
        _restore_title(page, person, at)
        return
    meta = getattr(page, "meta", None)
    from_title = _name(meta, "name") if isinstance(meta, dict) else ""
    from_title = from_title or str(getattr(page, "card_name", "") or "")
    leaving = page.session.show(PersonPage, "stremio-person.xml", person=person, from_title=from_title)
    if isinstance(leaving, dict) and leaving.get("search"):
        _open_search(page, str(leaving["search"]), str(leaving.get("notice") or ""))
    _restore_title(page, person, at)
