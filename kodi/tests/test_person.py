"""The person page, its title handoff and the preset search."""

import threading
import time
import unittest
from unittest import mock

from . import fake_kodi

fake_kodi.install()

from lib import person as person_module  # noqa: E402
from lib.api import ApiError  # noqa: E402
from lib.search import SearchPage  # noqa: E402
from lib.person import PersonPage, open_person  # noqa: E402
from lib.shell import BACK, tv  # noqa: E402
from lib.title import TitlePage  # noqa: E402


def until(true, seconds=3):
    end = time.time() + seconds
    while time.time() < end:
        if true():
            return True
        time.sleep(0.01)
    return False


class Client:
    def __init__(self, **answers):
        self.answers, self.asked = answers, []

    def __getattr__(self, name):
        def call(*args, **more):
            self.asked.append((name,) + args)
            answer = self.answers.get(name)
            answer = answer(*args, **more) if callable(answer) else answer
            if isinstance(answer, Exception):
                raise answer
            return answer
        return call


class Art:
    def __init__(self):
        self.calls = []

    def put(self, item, kind, address):
        self.calls.append((kind, address))
        item.setArt({kind: address})


class Session:
    def __init__(self, client, during=None):
        self.client, self.during, self.shown = client, during, []
        self.art, self.closing, self.left, self.account = Art(), False, None, None
        self.busy, self.writes = threading.Lock(), threading.Lock()
        self.covered = False

    def on_top(self, window):
        return not self.covered

    def show(self, kind, xml, **about):
        self.shown.append((kind, xml, about))
        if kind is PersonPage:
            page = kind(session=self, **about)
            self.page = page
            page.onInit()
            if self.during:
                self.during(page)
            return page.going
        return None

    def leave(self, result):
        self.left, self.closing = result, True


def person_title(kind, tmdb_id, title_id, name, **more):
    found = {"type": kind, "tmdbId": tmdb_id, "id": title_id, "name": name, "poster": "/poster"}
    found.update(more)
    return found


def filmography(**more):
    found = {
        "id": 138,
        "name": "Quentin Tarantino",
        "photo": "/photo",
        "knownFor": "acting",
        "total": 3,
        "sections": [
            {"key": "crew", "titles": [
                person_title("movie", 680, "tmdb:680", "Pulp Fiction", year="1994", jobs=["director", "writer", "unknown"], inLibrary=True),
            ]},
            {"key": "acting", "titles": [
                person_title("series", 2, "tt2", "Dawn", character="The Boss"),
            ]},
        ],
    }
    found.update(more)
    return found


class PersonPageTest(unittest.TestCase):
    def setUp(self):
        fake_kodi.Dialog.said.clear()
        fake_kodi.Dialog.answers[:] = []

    def page(self, answer, **about):
        client = Client(person=answer)
        session = Session(client)
        args = {"id": 138, "name": "Quentin Tarantino", "photo": "/photo", "initials": "QT", "under": ""}
        page = PersonPage(session=session, person=args, from_title="Parent Film", **about)
        page.onInit()
        return page, session, client

    def ready(self, page):
        self.assertTrue(until(lambda: page.getProperty("state") == "ready" and not page._busy), page.properties)

    def test_the_header_sections_and_card_captions_follow_the_tv(self):
        page, session, _ = self.page(filmography())
        self.ready(page)
        self.assertEqual(page.getProperty("back"), "Back to Parent Film")
        self.assertEqual(page.getProperty("name"), "Quentin Tarantino")
        self.assertEqual(page.getProperty("initials"), "QT")
        self.assertEqual(page.getProperty("count"), "Acting · 3 titles")
        self.assertEqual(page.getProperty("search"), "Search for “Quentin Tarantino” as text")
        self.assertEqual((page.getProperty("section0"), page.getProperty("section1"), page.getProperty("picked")),
                         ("Directing and writing", "Acting", "0"))
        self.assertEqual([item.label for item in page.getControl(100).items], ["Pulp Fiction"])
        self.assertEqual(page.getControl(100).items[0].label2, "1994 · Film · Director · Writer · In your library")
        self.assertEqual(page.getControl(60).items[0].art, {"card": "/photo"})
        self.assertIn(("card", "/photo"), session.art.calls)

        page.onClick(32)
        self.assertTrue(until(lambda: page.active == 1 and page.cards[0]["name"] == "Dawn"))
        self.assertEqual(page.getProperty("picked"), "1")
        self.assertEqual(page.cards[0]["under"], "Series · The Boss")
        self.assertEqual([item.label for item in page.getControl(100).items], ["Dawn"])

    def test_an_empty_filmography_keeps_the_header_and_the_search_way_out(self):
        page, _, _ = self.page(filmography(total=0, sections=[]))
        self.assertTrue(until(lambda: page.getProperty("state") == "empty" and not page._busy))
        self.assertEqual((page.getProperty("name"), page.getProperty("count"), page.getFocusId()),
                         ("Quentin Tarantino", "Acting · 0 titles", 21))
        self.assertEqual(page.cards, [])

    def test_imdb_titles_open_directly_and_tmdb_ones_resolve_before_the_ui_opens_them(self):
        found = filmography(sections=[{"key": "acting", "titles": [
            person_title("movie", 10, "tt10", "First"),
            person_title("movie", 20, "tmdb:20", "Second"),
        ]}])
        page, session, client = self.page(found)
        self.ready(page)
        client.answers["person_title"] = {"id": "tt20"}
        builtins = []
        with mock.patch.object(person_module.xbmc, "executebuiltin", side_effect=builtins.append):
            page.getControl(100).at = 0
            page.onClick(100)
            self.assertEqual(len(session.shown), 1)
            self.assertIs(session.shown[0][0], TitlePage)
            self.assertEqual(session.shown[0][2]["card"]["open"], {"type": "movie", "id": "tt10"})

            page.getControl(100).at = 1
            page.onClick(100)
            self.assertTrue(until(lambda: builtins == ["Action(Select)"] and page.opening is None))
            self.assertEqual(len(session.shown), 1)
            self.assertIn(("person_title", "movie", 20), client.asked)

            page.onClick(page.getFocusId())
            self.assertEqual(len(session.shown), 2)
            self.assertEqual(session.shown[1][2]["card"]["open"], {"type": "movie", "id": "tt20"})

    def test_a_found_title_opens_nothing_once_the_person_has_moved_on(self):
        found = filmography(sections=[{"key": "acting", "titles": [
            person_title("movie", 20, "tmdb:20", "First"), person_title("movie", 10, "tt10", "Second"),
        ]}])

        def other_card(page, session):
            page.getControl(100).at = 1

        def other_button(page, session):
            page.setFocusId(21)

        def other_window(page, session):
            session.covered = True

        for move in (other_card, other_button, other_window):
            gate, builtins = threading.Event(), []
            session = Session(Client(person=found, person_title=lambda *_: gate.wait(3) and {"id": "tt20"}))
            page = PersonPage(session=session, person={"id": 138, "name": "Quentin Tarantino"})
            page.onInit()
            self.ready(page)
            page.setFocusId(100)
            with mock.patch.object(person_module.xbmc, "executebuiltin", side_effect=builtins.append):
                page.onClick(100)
                move(page, session)
                where = page.getFocusId(), page.getControl(100).at
                gate.set()
                self.assertTrue(until(lambda: page.cards[0].get("resolved") and page.opening is None))
                time.sleep(0.1)
            self.assertEqual((builtins, where), ([], (page.getFocusId(), page.getControl(100).at)), move.__name__)

    def test_a_title_without_imdb_shows_the_tv_note(self):
        found = filmography(sections=[{"key": "acting", "titles": [
            person_title("movie", 21, "tmdb:21", "No Identifier"),
        ]}])
        page, session, client = self.page(found)
        self.ready(page)
        client.answers["person_title"] = {"id": "tmdb:21", "imdb": "none"}
        builtins = []
        with mock.patch.object(person_module.xbmc, "executebuiltin", side_effect=builtins.append):
            page.onClick(100)
            self.assertTrue(until(lambda: builtins == ["Action(Select)"] and page.opening is None))
            page.onClick(page.getFocusId())
        self.assertEqual(fake_kodi.Dialog.said[-1], tv("person_no_imdb"))
        self.assertEqual(session.shown[-1][2]["card"]["open"], {"type": "movie", "id": "tmdb:21"})

    def test_a_failed_person_answer_shows_the_tv_words_and_retries(self):
        answers = [ApiError(502, "err.personLookupFailed", "Down"), filmography()]
        client = Client(person=lambda own: answers.pop(0))
        session = Session(client)
        page = PersonPage(session=session, person={"id": 138, "name": "Quentin Tarantino"}, from_title="Parent Film")
        page.onInit()
        self.assertTrue(until(lambda: page.getProperty("state") == "failed" and not page._busy))
        self.assertEqual(page.getProperty("problem"), tv("err_person_lookup_failed"))
        self.assertEqual(page.getFocusId(), 9)

        page.onClick(9)
        self.ready(page)
        self.assertEqual(len(client.asked), 2)

    def test_a_title_lookup_failure_is_said_and_leaves_the_grid_ready(self):
        found = filmography(sections=[{"key": "acting", "titles": [
            person_title("movie", 30, "tmdb:30", "Broken"),
        ]}])
        client = Client(person=found, person_title=ApiError(502, "err.personLookupFailed", "Down"))
        page = PersonPage(session=Session(client), person={"id": 138, "name": "Quentin Tarantino"})
        page.onInit()
        self.ready(page)
        builtins = []
        with mock.patch.object(person_module.xbmc, "executebuiltin", side_effect=builtins.append):
            page.onClick(100)
            self.assertTrue(until(lambda: page.opening is None and fake_kodi.Dialog.said))
        self.assertEqual(fake_kodi.Dialog.said[-1], tv("err_person_lookup_failed"))
        self.assertEqual((page.getProperty("state"), builtins), ("ready", []))
        self.assertEqual(page.cards[0]["under"], "Film")

    def test_a_401_is_left_to_the_page_worker(self):
        page, session, _ = self.page(ApiError(401, "err.notSignedIn", "Signed out"))
        self.assertTrue(until(lambda: session.left == "auth"))
        self.assertNotEqual(page.getProperty("state"), "failed")

    def test_a_person_answer_that_arrives_after_back_is_ignored(self):
        gate, asked, done = threading.Event(), threading.Event(), threading.Event()

        def person(own):
            asked.set()
            try:
                gate.wait(3)
                return filmography()
            finally:
                done.set()

        client = Client(person=person)
        page = PersonPage(session=Session(client), person={"id": 138, "name": "Quentin Tarantino"})
        page.onInit()
        self.assertTrue(asked.wait(3))
        page.close()
        gate.set()
        self.assertTrue(done.wait(3))
        self.assertTrue(until(lambda: not page._busy))
        self.assertEqual((page.getProperty("state"), page.getProperty("name"), page.cards), ("loading", "", []))

    def test_a_late_title_answer_does_not_open_a_page_that_left(self):
        found = filmography(sections=[{"key": "acting", "titles": [
            person_title("movie", 31, "tmdb:31", "Late"),
        ]}])
        gate, asked, done = threading.Event(), threading.Event(), threading.Event()

        def resolve(kind, tmdb_id):
            asked.set()
            try:
                gate.wait(3)
                return {"id": "tt31"}
            finally:
                done.set()

        client = Client(person=found, person_title=resolve)
        page = PersonPage(session=Session(client), person={"id": 138, "name": "Quentin Tarantino"})
        page.onInit()
        self.ready(page)
        builtins, finished = [], threading.Event()
        resolve_title = page._resolve_title

        def worker(turn, card):
            try:
                return resolve_title(turn, card)
            finally:
                finished.set()

        with mock.patch.object(person_module.xbmc, "executebuiltin", side_effect=builtins.append), \
                mock.patch.object(page, "_resolve_title", side_effect=worker):
            page.onClick(100)
            self.assertTrue(asked.wait(3))
            self.assertEqual(page.getControl(100).items[0].label2, tv("person_opening"))
            page.close()
            gate.set()
            self.assertTrue(done.wait(3))
            self.assertTrue(finished.wait(3))
        self.assertEqual(builtins, [])
        self.assertEqual(page.cards[0]["open"], {"type": "movie", "id": "tmdb:31"})
        self.assertFalse(page.cards[0].get("resolved"))


class PersonNavigationTest(unittest.TestCase):
    def setUp(self):
        fake_kodi.Dialog.said.clear()
        fake_kodi.Dialog.answers[:] = []

    def title_page(self, session, people):
        page = TitlePage(session=session, card={"name": "Parent Film"})
        page.meta = {"name": "Parent Film"}
        page.people = list(people)
        page.getControl(72).addItems([fake_kodi.ListItem(one["name"]) for one in people])
        page.getControl(72).at = 1
        page.setFocusId(72)
        return page

    def test_back_returns_to_the_same_person_on_the_title(self):
        person = {"id": 138, "name": "Quentin Tarantino", "photo": "/photo", "initials": "QT", "under": "Director"}
        other = {"id": 2, "name": "Someone Else", "photo": "", "initials": "SE", "under": "Actor"}
        reused = []
        session = Session(Client(person=filmography()))
        title = self.title_page(session, [other, person])

        def during(page):
            self.assertTrue(until(lambda: page.getProperty("state") == "ready" and not page._busy))
            title.people = [person, other]
            reused.append(title.people[0])
            page.onAction(type("Action", (), {"getId": lambda self: BACK[0]})())

        session.during = during
        open_person(title, person)
        self.assertEqual((title.getFocusId(), title.getControl(72).getSelectedPosition()), (72, 0))
        self.assertIs(title.people[title.getControl(72).getSelectedPosition()], reused[0])

    def test_the_search_button_replaces_the_person_with_a_preset_search(self):
        person = {"id": 138, "name": "Quentin Tarantino", "photo": "/photo", "initials": "QT", "under": "Director"}
        session = Session(Client(person=filmography()))
        title = self.title_page(session, [{"id": 1, "name": "Other"}, person])

        def during(page):
            self.assertTrue(until(lambda: page.getProperty("state") == "ready" and not page._busy))
            page.onClick(21)

        session.during = during
        open_person(title, person)
        self.assertIs(session.shown[0][0], PersonPage)
        self.assertEqual(session.shown[0][2]["from_title"], "Parent Film")
        self.assertIs(session.shown[1][0], SearchPage)
        self.assertEqual(session.shown[1][2], {"query": "Quentin Tarantino", "inside": True})
        self.assertEqual(fake_kodi.Dialog.said, [])
        self.assertEqual((title.getFocusId(), title.getControl(72).getSelectedPosition()), (72, 1))

    def test_an_unavailable_person_falls_back_to_search_with_a_tv_notice(self):
        person = {"id": 138, "name": "Quentin Tarantino", "photo": "/photo", "initials": "QT", "under": "Director"}
        builtins = []
        session = Session(Client(person=ApiError(404, "err.personUnavailable", "Missing")))
        title = self.title_page(session, [{"id": 1, "name": "Other"}, person])

        def during(page):
            self.assertTrue(until(lambda: page.gone))

        session.during = during
        with mock.patch.object(person_module.xbmc, "executebuiltin", side_effect=builtins.append):
            open_person(title, person)
        self.assertIs(session.shown[0][0], PersonPage)
        self.assertIs(session.shown[1][0], SearchPage)
        self.assertEqual(session.shown[1][2], {"query": "Quentin Tarantino", "inside": True})
        self.assertEqual(fake_kodi.Dialog.said, [tv("err_person_unavailable")])
        self.assertEqual((title.getFocusId(), title.getControl(72).getSelectedPosition()), (72, 1))

    def test_a_person_without_id_opens_search_with_the_name(self):
        person = {"id": None, "name": "Ada Lovelace", "photo": "", "initials": "AL", "under": "Actor"}
        session = Session(Client())
        title = self.title_page(session, [{"id": 1, "name": "Other"}, person])
        open_person(title, person)
        self.assertEqual(session.shown, [(SearchPage, "stremio-search.xml", {"query": "Ada Lovelace", "inside": True})])
        self.assertEqual((title.getFocusId(), title.getControl(72).getSelectedPosition()), (72, 1))

    def test_a_child_account_does_not_open_people(self):
        person = {"id": 138, "name": "Quentin Tarantino"}
        session = Session(Client())
        title = self.title_page(session, [{"id": 1, "name": "Other"}, person])
        title._account = {"child": True}
        open_person(title, person)
        self.assertEqual(session.shown, [])


if __name__ == "__main__":
    unittest.main()
