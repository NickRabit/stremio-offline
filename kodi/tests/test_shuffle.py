import threading
import unittest
from unittest import mock

from . import fake_kodi
from .test_pages import Card, Client, Session, press, until

from lib import playing, shuffle
from lib.api import ApiError, Client as RealClient
from lib.library import LibrariesPage
from lib.local import LocalPage
from lib.remote import RemoteLibraryPage

MENU = type("Action", (), {"getId": lambda self: 117})()


class TrackingSession(Session):
    def __init__(self, client):
        super().__init__(client)
        self.afters = []

    def play(self, wanted, chosen, start=0, after=None, refused=None, alive=None):
        super().play(wanted, chosen, start)
        self.afters.append(after)
        self.alive = alive


def file(path, **over):
    raw = {"kind": "file", "path": path, "label": path.rsplit("/", 1)[-1], "season": None, "episode": None,
           "match": "unmatched", "poster": "/" + path, "wide": "/wide/" + path}
    raw.update(over)
    return raw


def folder(path, name, **over):
    raw = {"kind": "folder", "path": path, "name": name, "match": "unmatched", "poster": "/" + path}
    raw.update(over)
    return raw


def item(own, kind, name, **more):
    made = {"id": own, "type": kind, "name": name}
    made.update(more)
    return made


def stream(own, library, item_id, media="ms1", **more):
    made = {"sourceId": own, "kind": "remote", "playable": True, "stableKey": "sk-" + own,
            "remoteItem": {"libraryId": library, "itemId": item_id, "mediaSourceId": media,
                           "progressKey": "remote:%s" % item_id}}
    made.update(more)
    return made


def local_page(client, path="Films", name="Films"):
    page = LocalPage(session=TrackingSession(client), card={"name": name, "page": ("local", path)})
    page.onInit()
    return page


def ready(page):
    return until(lambda: page.getProperty("state") == "ready" and not page._busy, 3)


def local_answers(**more):
    base = {
        "library": {"path": "Films", "items": [folder("Films/Shows", "Shows"), file("Films/a.mkv"), file("Films/b.mkv")],
                    "total": 3, "pending": False},
        "library_title": lambda path: {},
        "library_source": lambda path: {"sourceId": "src-" + path, "stableKey": "key-" + path},
        "start_shuffle": {"id": "run1", "item": {"path": "Films/a.mkv", "title": "First"},
                          "hasNext": True, "upcoming": {"title": "Second"}},
    }
    base.update(more)
    return base


def record_next(page, answer=True):
    calls = []

    def next_wanted(turn, words):
        calls.append((turn, words))
        return answer(turn, words) if callable(answer) else answer

    page.next_wanted = next_wanted
    return calls


class ShuffleApiTest(unittest.TestCase):
    def test_a_second_press_while_the_first_is_asked_starts_nothing(self):
        gate, asked = threading.Event(), []

        def begin(path):
            asked.append(path)
            gate.wait(3)
            return local_answers()["start_shuffle"]
        page = local_page(Client(**local_answers(start_shuffle=begin)))
        self.assertTrue(ready(page))
        page.onClick(22)
        page.onClick(22)
        gate.set()
        self.assertTrue(until(lambda: page.session.played and not page.shuffling))
        self.assertEqual(asked, ["Films"])

    def test_the_calls_use_the_servers_shuffle_routes(self):
        client = RealClient("http://nas:8090")
        calls = []
        client.json = lambda path, body=None, method=None, timeout=None: calls.append((path, body, method)) or {}
        client.start_shuffle("Shows")
        client.start_remote_shuffle("rlib")
        client.start_remote_shuffle("rlib", "folder")
        client.shuffle_next("a/b")
        client.delete_shuffle("a/b")
        self.assertEqual(calls, [
            ("/api/shuffle", {"path": "Shows"}, None),
            ("/api/shuffle", {"remote": {"libraryId": "rlib"}}, None),
            ("/api/shuffle", {"remote": {"libraryId": "rlib", "parentId": "folder"}}, None),
            ("/api/shuffle/a%2Fb/next", {}, None),
            ("/api/shuffle/a%2Fb", None, "DELETE"),
        ])


class LocalShuffleTest(unittest.TestCase):
    def setUp(self):
        fake_kodi.Dialog.said.clear()
        fake_kodi.Dialog.answers[:] = []
        Card.next = Card.still = None

    def test_the_button_starts_a_random_file_from_the_folder(self):
        client = Client(**local_answers())
        page = local_page(client)
        self.assertTrue(ready(page))
        self.assertEqual(page.getProperty("second"), "Play random")
        page.onClick(22)
        self.assertTrue(until(lambda: page.session.played))
        self.assertIn(("start_shuffle", "Films"), client.asked)
        self.assertIn(("library_source", "Films/a.mkv"), client.asked)
        card, chosen, start = page.session.played[0]
        self.assertEqual((card["target"], card["name"], card["progressKey"], card["shuffle"], card["series"]),
                         (("file", "Films/a.mkv"), "First", "file:Films/a.mkv", True, None))
        self.assertEqual((chosen["id"], chosen["local"], chosen["path"], start), ("src-Films/a.mkv", True, "Films/a.mkv", 0))
        self.assertEqual((page.shuffle_run["id"], page.getProperty("next"), page.in_row), ("run1", "Second", 0))

    def test_a_start_still_being_prepared_ends_with_its_page(self):
        page = local_page(Client(**local_answers()))
        self.assertTrue(ready(page))
        page.onClick(22)
        self.assertTrue(until(lambda: page.session.played))
        self.assertTrue(page.session.alive())
        page.close()
        self.assertFalse(page.session.alive())

    def test_the_button_is_not_put_over_a_taken_second_slot(self):
        page = local_page(Client(**local_answers(library={"path": "", "items": [file("a.mkv")], "total": 1, "pending": False})), path="")
        self.assertTrue(ready(page))
        self.assertEqual(page.getProperty("second"), "")
        page.setProperty("second", "Filter")
        shuffle.toolbar(page)
        self.assertEqual(page.getProperty("second"), "Filter")
        self.assertFalse(shuffle.click(page, 22))

    def test_menu_on_a_folder_offers_and_starts_play_random(self):
        client = Client(**local_answers(start_shuffle={"id": "run1", "item": {"path": "Films/Shows/a.mkv", "title": "First"}}))
        page = local_page(client)
        self.assertTrue(ready(page))
        page.setFocusId(100)
        page.getControl(100).at = 0
        page.onAction(MENU)
        self.assertTrue(page.side_open())
        self.assertEqual(page.getProperty("side.title"), "Shows")
        self.assertEqual([one.label for one in page.getControl(90).items], ["Play random"])
        press(page, "Play random")
        self.assertTrue(until(lambda: page.session.played))
        self.assertIn(("start_shuffle", "Films/Shows"), client.asked)

    def test_menu_on_a_file_starts_the_folder_on_screen(self):
        client = Client(**local_answers(library={"path": "Films/Shows", "items": [file("Films/Shows/a.mkv")], "total": 1, "pending": False}))
        page = local_page(client, path="Films/Shows", name="Shows")
        self.assertTrue(ready(page))
        page.setFocusId(100)
        page.getControl(100).at = 0
        page.onAction(MENU)
        self.assertEqual(page.getProperty("side.title"), "Shows")
        press(page, "Play random")
        self.assertTrue(until(lambda: page.session.played))
        self.assertIn(("start_shuffle", "Films/Shows"), client.asked)

    def test_menu_on_a_file_at_the_single_library_root_shuffles_the_root(self):
        client = Client(**local_answers(library={"path": "", "items": [file("a.mkv")], "total": 1, "pending": False}))
        page = local_page(client, path="", name="Your library")
        self.assertTrue(ready(page))
        self.assertEqual(page.getProperty("second"), "")
        page.setFocusId(100)
        page.getControl(100).at = 0
        page.onAction(MENU)
        self.assertEqual(page.getProperty("side.title"), "Your library")
        press(page, "Play random")
        self.assertTrue(until(lambda: page.session.played))
        self.assertIn(("start_shuffle", ""), client.asked)

    def test_a_bound_folder_card_shuffles_its_own_folder(self):
        rows = [folder("Films/Heat", "Heat folder", match="matched", titleType="movie", titleId="tt1", catalogName="Heat")]
        client = Client(**local_answers(library={"path": "Films", "items": rows, "total": 1, "pending": False},
                                       start_shuffle={"id": "run1", "item": {"path": "Films/Heat/Heat.mkv", "title": "Heat"}}))
        page = local_page(client)
        self.assertTrue(ready(page))
        page.setFocusId(100)
        page.getControl(100).at = 0
        page.onAction(MENU)
        self.assertEqual(page.getProperty("side.title"), "Heat")
        press(page, "Play random")
        self.assertTrue(until(lambda: page.session.played))
        self.assertIn(("start_shuffle", "Films/Heat"), client.asked)

    def test_a_film_collection_offers_no_random_play(self):
        collection = {"kind": "series", "path": "Films/Saga", "seriesId": 7, "name": "Saga",
                      "filmCount": 3, "posters": ["/one", "/two"]}
        client = Client(**local_answers(library={"path": "Films", "items": [collection], "total": 1, "pending": False}))
        page = local_page(client)
        self.assertTrue(ready(page))
        page.setFocusId(100)
        page.getControl(100).at = 0
        page.onAction(MENU)
        labels = [one.label for one in page.getControl(90).items] if page.side_open() else []
        self.assertNotIn("Play random", labels)
        self.assertNotIn("start_shuffle", [call[0] for call in client.asked])

        inside = LocalPage(session=TrackingSession(client), card={"name": "Saga", "page": ("local", "Films"), "group": 7})
        inside.onInit()
        self.assertTrue(ready(inside))
        self.assertEqual(inside.getProperty("second"), "")

    def test_a_late_start_answer_after_close_plays_nothing(self):
        gate, started = threading.Event(), threading.Event()

        def start(path):
            started.set()
            gate.wait(3)
            return {"id": "late", "item": {"path": "Films/a.mkv", "title": "First"}}

        client = Client(**local_answers(start_shuffle=start))
        page = local_page(client)
        self.assertTrue(ready(page))
        page.onClick(22)
        self.assertTrue(until(started.is_set))
        page.close()
        gate.set()
        self.assertTrue(until(lambda: ("delete_shuffle", "late") in client.asked))
        self.assertEqual((page.session.played, page.shuffle_run), ([], None))

    def test_a_late_start_answer_after_refresh_plays_nothing(self):
        gate, started = threading.Event(), threading.Event()

        def start(path):
            started.set()
            gate.wait(3)
            return {"id": "late", "item": {"path": "Films/a.mkv", "title": "First"}}

        client = Client(**local_answers(start_shuffle=start))
        page = local_page(client)
        self.assertTrue(ready(page))
        page.onClick(22)
        self.assertTrue(until(started.is_set))
        page.retry()
        gate.set()
        self.assertTrue(until(lambda: ("delete_shuffle", "late") in client.asked))
        self.assertEqual((page.session.played, page.shuffle_run), ([], None))

    def test_empty_no_permission_and_network_failures_say_the_tvs_words(self):
        for error, said in ((ApiError(404, "x", "No"), "Nothing to play here."),
                            (ApiError(410, "x", "Gone"), "Nothing to play here."),
                            (ApiError(403, "x", "No"), "The library could not be loaded."),
                            (ApiError(0, "x", "Down"), "The library could not be loaded.")):
            fake_kodi.Dialog.said.clear()
            page = local_page(Client(**local_answers(start_shuffle=error)))
            self.assertTrue(ready(page))
            page.onClick(22)
            self.assertTrue(until(lambda: fake_kodi.Dialog.said), error)
            self.assertEqual(fake_kodi.Dialog.said, [said])

    def test_a_missing_item_says_there_is_nothing_to_play(self):
        page = local_page(Client(**local_answers(start_shuffle={"id": "run1", "item": {}})))
        self.assertTrue(ready(page))
        page.onClick(22)
        self.assertTrue(until(lambda: fake_kodi.Dialog.said))
        self.assertEqual(fake_kodi.Dialog.said, ["Nothing to play here."])

    def test_a_source_that_cannot_be_read_on_start_says_the_library_could_not_be_loaded(self):
        client = Client(**local_answers(library_source=ApiError(0, "x", "Down")))
        page = local_page(client)
        self.assertTrue(ready(page))
        page.onClick(22)
        self.assertTrue(until(lambda: fake_kodi.Dialog.said))
        self.assertEqual(fake_kodi.Dialog.said, ["The library could not be loaded."])
        self.assertTrue(until(lambda: ("delete_shuffle", "run1") in client.asked))
        self.assertIsNone(page.shuffle_run)

    def test_a_lost_sign_in_leaves(self):
        page = local_page(Client(**local_answers(start_shuffle=ApiError(401, "x", "Out"))))
        self.assertTrue(ready(page))
        page.onClick(22)
        self.assertTrue(until(lambda: page.session.left))
        self.assertEqual(page.session.left, "auth")

    def test_a_finished_film_announces_and_plays_the_next_one(self):
        client = Client(**local_answers(shuffle_next={"item": {"path": "Films/b.mkv", "title": "Second"},
                                                      "hasNext": True, "upcoming": {"title": "Third"}}))
        page = local_page(client)
        self.assertTrue(ready(page))
        page.onClick(22)
        self.assertTrue(until(lambda: len(page.session.played) == 1))
        calls = record_next(page)
        page.session.afters[0](True)
        self.assertTrue(until(lambda: len(page.session.played) == 2))
        self.assertEqual(calls, [(page.turn, "Second")])
        self.assertIn(("shuffle_next", "run1"), client.asked)
        card, chosen, start = page.session.played[1]
        self.assertEqual((card["target"], card["name"], card["progressKey"], card["shuffle"], start),
                         (("file", "Films/b.mkv"), "Second", "file:Films/b.mkv", True, 0))
        self.assertEqual(chosen["id"], "src-Films/b.mkv")
        self.assertEqual(page.getProperty("next"), "Third")

    def test_stopping_ends_the_row_and_deletes_the_run(self):
        client = Client(**local_answers())
        page = local_page(client)
        self.assertTrue(ready(page))
        page.onClick(22)
        self.assertTrue(until(lambda: len(page.session.played) == 1))
        page.session.afters[0](False)
        self.assertTrue(until(lambda: ("delete_shuffle", "run1") in client.asked))
        self.assertEqual((page.shuffle_run, page.getProperty("next"), page.in_row, len(page.session.played)), (None, "", 0, 1))

    def test_page_played_continues_or_stops_the_current_run(self):
        client = Client(**local_answers(shuffle_next={"item": {"path": "Films/b.mkv", "title": "Second"}}))
        page = local_page(client)
        self.assertTrue(ready(page))
        page.onClick(22)
        self.assertTrue(until(lambda: len(page.session.played) == 1))
        record_next(page)
        page.played(True)
        self.assertTrue(until(lambda: len(page.session.played) == 2))
        page.played(False)
        self.assertTrue(until(lambda: ("delete_shuffle", "run1") in client.asked))
        self.assertIsNone(page.shuffle_run)

    def test_a_next_file_chosen_before_the_end_continues_without_another_prompt(self):
        client = Client(**local_answers(still_watching=3, shuffle_next={
            "item": {"path": "Films/b.mkv", "title": "Second"}}))
        page = local_page(client)
        self.assertTrue(ready(page))
        page.onClick(22)
        self.assertTrue(until(lambda: len(page.session.played) == 1))
        page.session.watch_result = {"kind": "next", "automatic": True}
        page.played(True)
        self.assertTrue(until(lambda: len(page.session.played) == 2))
        self.assertEqual((page.in_row, page.side_open()), (1, False))

    def test_what_was_chosen_over_the_picture_is_kept_when_the_film_ends(self):
        for kind, films in (("next", 2), ("decline", 1)):
            client = Client(**local_answers(shuffle_next={"item": {"path": "Films/b.mkv", "title": "Second"}}))
            page = local_page(client)
            self.assertTrue(ready(page))
            page.onClick(22)
            self.assertTrue(until(lambda: len(page.session.played) == 1))
            calls = record_next(page)
            page.session.watch_result = {"kind": kind, "automatic": False}
            page.session.afters[0](True)
            self.assertTrue(until(lambda: len(page.session.played) == films
                                  and (kind == "next" or ("delete_shuffle", "run1") in client.asked)))
            self.assertEqual(calls, [])

    def test_still_watching_no_or_a_cancelled_countdown_ends_the_row(self):
        for use_prompt in (True, False):
            Card.next, Card.still, Card.asked = "back", "stop", []
            try:
                client = Client(**local_answers(still_watching=1 if use_prompt else 0,
                                                shuffle_next={"item": {"path": "Films/b.mkv", "title": "Second"}}))
                page = local_page(client)
                self.assertTrue(ready(page))
                page.onClick(22)
                self.assertTrue(until(lambda: len(page.session.played) == 1))
                page.played(True)
                self.assertTrue(until(lambda: ("delete_shuffle", "run1") in client.asked))
                self.assertEqual(Card.asked, [("still" if use_prompt else "next", "Second")])
                self.assertEqual((len(page.session.played), page.shuffle_run), (1, None))
            finally:
                Card.next = Card.still = None

    def test_an_exhausted_run_ends_and_deletes_its_session(self):
        client = Client(**local_answers(shuffle_next={"item": None, "exhausted": True}))
        page = local_page(client)
        self.assertTrue(ready(page))
        page.onClick(22)
        self.assertTrue(until(lambda: len(page.session.played) == 1))
        record_next(page)
        page.played(True)
        self.assertTrue(until(lambda: ("delete_shuffle", "run1") in client.asked))
        self.assertEqual((len(page.session.played), page.shuffle_run, page.getProperty("next")), (1, None, ""))

    def test_a_gone_or_failing_next_ends_the_row(self):
        for error, said in ((ApiError(404, "x", "Gone"), ""), (ApiError(502, "x", "Down"), "Something went wrong (502)")):
            fake_kodi.Dialog.said.clear()
            client = Client(**local_answers(shuffle_next=error))
            page = local_page(client)
            self.assertTrue(ready(page))
            page.onClick(22)
            self.assertTrue(until(lambda: len(page.session.played) == 1))
            record_next(page)
            page.played(True)
            self.assertTrue(until(lambda: page.shuffle_run is None and (not said or fake_kodi.Dialog.said)))
            self.assertEqual(len(page.session.played), 1)
            self.assertEqual(fake_kodi.Dialog.said, [said] if said else [])

    def test_a_failed_next_source_or_lost_sign_in_finishes_the_row(self):
        client = Client(**local_answers(shuffle_next={"item": {"path": "Films/b.mkv", "title": "Second"}}))
        page = local_page(client)
        self.assertTrue(ready(page))
        page.onClick(22)
        self.assertTrue(until(lambda: len(page.session.played) == 1))
        record_next(page)
        client.answers["library_source"] = lambda path: ApiError(502, "x", "Down") if path == "Films/b.mkv" else {"sourceId": "src-" + path}
        page.played(True)
        self.assertTrue(until(lambda: fake_kodi.Dialog.said))
        self.assertEqual(fake_kodi.Dialog.said, ["Something went wrong (502)"])
        self.assertTrue(until(lambda: ("delete_shuffle", "run1") in client.asked))
        self.assertEqual((len(page.session.played), page.shuffle_run), (1, None))

        fake_kodi.Dialog.said.clear()
        client = Client(**local_answers(shuffle_next=ApiError(401, "x", "Out")))
        page = local_page(client)
        self.assertTrue(ready(page))
        page.onClick(22)
        self.assertTrue(until(lambda: len(page.session.played) == 1))
        record_next(page)
        page.played(True)
        self.assertTrue(until(lambda: page.session.left))
        self.assertEqual(page.session.left, "auth")

    def test_a_failed_delete_still_clears_and_a_lost_sign_in_leaves(self):
        client = Client(**local_answers(delete_shuffle=ApiError(401, "x", "Out")))
        page = local_page(client)
        self.assertTrue(ready(page))
        page.onClick(22)
        self.assertTrue(until(lambda: len(page.session.played) == 1))
        page.played(False)
        self.assertTrue(until(lambda: page.session.left))
        self.assertEqual((page.session.left, page.shuffle_run), ("auth", None))


class RemoteShuffleTest(unittest.TestCase):
    def setUp(self):
        fake_kodi.Dialog.said.clear()
        fake_kodi.Dialog.answers[:] = []

    def answers(self, **more):
        base = {
            "remote_page": {"items": [item("m1", "movie", "Random")]},
            "start_remote_shuffle": {"id": "r1", "item": {"title": "Random", "remote": {"libraryId": "rlib", "itemId": "m1"}},
                                     "hasNext": True, "upcoming": {"title": "Next"}},
            "remote_sources": lambda library, item_id: [stream("rs-" + item_id, library, item_id)],
            "remote_item": lambda library, item_id: item("m1", "movie", "Random", providerIds={"imdb": "tt42"})
            if item_id == "m1" else {},
            "shuffle_next": {"item": {"title": "Second", "remote": {"libraryId": "rlib", "itemId": "m2"}}, "upcoming": {"title": "Third"}},
            "delete_shuffle": {},
        }
        base.update(more)
        return base

    def open(self, client, found=None, parent=None):
        found = found or {"id": "rlib", "name": "Movies"}
        card = {"name": found.get("name") or "", "page": ("remote-library", found)}
        if parent is not None:
            card["parent"] = parent
        page = RemoteLibraryPage(session=TrackingSession(client), card=card)
        page.onInit()
        return page

    def test_the_button_starts_a_random_remote_title_and_saves_under_its_identity(self):
        client = Client(**self.answers())
        page = self.open(client)
        self.assertTrue(ready(page))
        self.assertEqual(page.getProperty("second"), "Play random")
        page.onClick(22)
        self.assertTrue(until(lambda: page.session.played))
        self.assertIn(("start_remote_shuffle", "rlib", None), client.asked)
        self.assertIn(("remote_sources", "rlib", "m1"), client.asked)
        card, chosen, start = page.session.played[0]
        self.assertEqual((card["target"], card["progressKey"], card["name"], card["shuffle"], start),
                         (("title", "movie", "tt42"), "movie:tt42", "Random", False, 0))
        self.assertEqual((chosen["id"], chosen["remote"]["mediaSourceId"]), ("rs-m1", "ms1"))
        self.assertEqual(page.shuffle_run["id"], "r1")

    def test_a_title_no_catalogue_knows_stays_on_the_remote_item(self):
        client = Client(**self.answers(remote_item=lambda library, item_id: {}))
        page = self.open(client)
        self.assertTrue(ready(page))
        page.onClick(22)
        self.assertTrue(until(lambda: page.session.played))
        card, chosen, _ = page.session.played[0]
        self.assertEqual((card["target"], card["progressKey"], card["shuffle"]),
                         (("remote", "rlib", "m1"), None, False))
        self.assertEqual(chosen["id"], "rs-m1")

    def test_a_remote_episode_saves_under_its_series_and_episode(self):
        episodes = {"e1": item("e1", "episode", "Part", seriesId="s1", season=1, episode=2),
                    "s1": item("s1", "series", "Show", providerIds={"imdb": "tt5"})}
        client = Client(**self.answers(
            start_remote_shuffle={"id": "r1", "item": {"title": "Show · S1 · E2 Part", "remote": {"libraryId": "rlib", "itemId": "e1"}}},
            remote_item=lambda library, item_id: episodes[item_id]))
        page = self.open(client)
        self.assertTrue(ready(page))
        page.onClick(22)
        self.assertTrue(until(lambda: page.session.played))
        card, chosen, _ = page.session.played[0]
        self.assertEqual((card["target"], card["progressKey"], card["series"]),
                         (("title", "series", "tt5:1:2"), "series:tt5:1:2",
                          {"id": "tt5", "name": "Show", "season": 1, "episode": 2}))
        self.assertEqual(chosen["id"], "rs-e1")

    def test_the_folder_on_screen_and_a_folder_card_both_start_their_folder(self):
        client = Client(**self.answers(remote_page={"items": [item("f1", "folder", "Folder")]}))
        inside = self.open(client, parent="f0")
        self.assertTrue(ready(inside))
        inside.onClick(22)
        self.assertTrue(until(lambda: inside.session.played))
        self.assertIn(("start_remote_shuffle", "rlib", "f0"), client.asked)

        client = Client(**self.answers(remote_page={"items": [item("f1", "folder", "Folder")]}))
        page = self.open(client)
        self.assertTrue(ready(page))
        page.setFocusId(100)
        page.getControl(100).at = 0
        page.onAction(MENU)
        self.assertEqual(page.getProperty("side.title"), "Folder")
        press(page, "Play random")
        self.assertTrue(until(lambda: page.session.played))
        self.assertIn(("start_remote_shuffle", "rlib", "f1"), client.asked)

    def test_a_late_remote_answer_is_dropped(self):
        gate, started = threading.Event(), threading.Event()

        def start(library, parent=None):
            started.set()
            gate.wait(3)
            return {"id": "late", "item": {"title": "Random", "remote": {"libraryId": "rlib", "itemId": "m1"}}}

        client = Client(**self.answers(start_remote_shuffle=start))
        page = self.open(client)
        self.assertTrue(ready(page))
        page.onClick(22)
        self.assertTrue(until(started.is_set))
        page.close()
        gate.set()
        self.assertTrue(until(lambda: ("delete_shuffle", "late") in client.asked))
        self.assertEqual((page.session.played, page.shuffle_run), ([], None))

    def test_remote_failures_say_the_tvs_words(self):
        for error, said in ((ApiError(404, "x", "No"), "Nothing to play here."),
                            (ApiError(403, "x", "No"), "The media library could not be loaded."),
                            (ApiError(0, "x", "Down"), "The media library could not be loaded.")):
            fake_kodi.Dialog.said.clear()
            page = self.open(Client(**self.answers(start_remote_shuffle=error)))
            self.assertTrue(ready(page))
            page.onClick(22)
            self.assertTrue(until(lambda: fake_kodi.Dialog.said), error)
            self.assertEqual(fake_kodi.Dialog.said, [said])

    def test_a_source_that_cannot_be_read_on_start_says_the_media_library_could_not_be_loaded(self):
        client = Client(**self.answers(remote_sources=ApiError(0, "x", "Down")))
        page = self.open(client)
        self.assertTrue(ready(page))
        page.onClick(22)
        self.assertTrue(until(lambda: fake_kodi.Dialog.said))
        self.assertEqual(fake_kodi.Dialog.said, ["The media library could not be loaded."])
        self.assertTrue(until(lambda: ("delete_shuffle", "r1") in client.asked))
        self.assertIsNone(page.shuffle_run)

    def test_a_remote_lost_sign_in_leaves(self):
        page = self.open(Client(**self.answers(start_remote_shuffle=ApiError(401, "x", "Out"))))
        self.assertTrue(ready(page))
        page.onClick(22)
        self.assertTrue(until(lambda: page.session.left))
        self.assertEqual(page.session.left, "auth")

    def test_a_remote_run_continues_and_stopping_deletes_it(self):
        client = Client(**self.answers())
        page = self.open(client)
        self.assertTrue(ready(page))
        page.onClick(22)
        self.assertTrue(until(lambda: len(page.session.played) == 1))
        calls = record_next(page)
        page.session.afters[0](True)
        self.assertTrue(until(lambda: len(page.session.played) == 2))
        self.assertEqual(calls, [(page.turn, "Next")])
        self.assertIn(("shuffle_next", "r1"), client.asked)
        self.assertIn(("remote_sources", "rlib", "m2"), client.asked)
        card, chosen, start = page.session.played[1]
        self.assertEqual((card["name"], card["target"], start), ("Second", ("remote", "rlib", "m2"), 0))
        self.assertEqual(chosen["id"], "rs-m2")
        self.assertEqual(page.getProperty("next"), "Third")
        page.session.afters[1](False)
        self.assertTrue(until(lambda: ("delete_shuffle", "r1") in client.asked))
        self.assertEqual((page.shuffle_run, len(page.session.played)), (None, 2))


class LibrariesMenuTest(unittest.TestCase):
    def setUp(self):
        fake_kodi.Dialog.said.clear()

    def test_menu_on_local_and_remote_libraries_offers_play_random(self):
        root = {"path": "", "items": [{"kind": "library", "name": "Films", "path": "lib_1", "enabled": True}], "total": 1}
        servers = [{"id": "rlib", "name": "Server", "enabled": True, "order": 1}]
        client = Client(library=root, remote_libraries=servers,
                        library_source=lambda path: {"sourceId": "src", "stableKey": "k"},
                        start_shuffle={"id": "run1", "item": {"path": "a.mkv", "title": "First"}},
                        start_remote_shuffle={"id": "r2", "item": {"title": "Random", "remote": {"libraryId": "rlib", "itemId": "m1"}}},
                        remote_sources=[stream("rs1", "rlib", "m1")], remote_item={}, delete_shuffle={})
        page = LibrariesPage(session=TrackingSession(client))
        page.onInit()
        self.assertTrue(until(lambda: page.getProperty("state") == "ready" and len(page.cards) == 2))
        self.assertEqual(page.getProperty("second"), "")

        page.setFocusId(100)
        page.getControl(100).at = 0
        page.onAction(MENU)
        self.assertEqual(page.getProperty("side.title"), "Films")
        press(page, "Play random")
        self.assertTrue(until(lambda: page.session.played))
        self.assertIn(("start_shuffle", "lib_1"), client.asked)

        page.setFocusId(100)
        page.getControl(100).at = 1
        page.onAction(MENU)
        self.assertEqual(page.getProperty("side.title"), "Server")
        press(page, "Play random")
        self.assertTrue(until(lambda: len(page.session.played) == 2))
        self.assertIn(("start_remote_shuffle", "rlib", None), client.asked)
        self.assertEqual(page.session.played[1][0]["target"], ("remote", "rlib", "m1"))

    def test_a_single_library_card_shuffles_the_server_root(self):
        root = {"path": "", "items": [file("a.mkv")], "total": 1}
        client = Client(library=root, remote_libraries=[], library_source=lambda path: {"sourceId": "src", "stableKey": "k"},
                        start_shuffle={"id": "run1", "item": {"path": "a.mkv", "title": "First"}})
        page = LibrariesPage(session=TrackingSession(client))
        page.onInit()
        self.assertTrue(until(lambda: page.getProperty("state") == "ready" and len(page.cards) == 1))
        page.setFocusId(100)
        page.getControl(100).at = 0
        page.onAction(MENU)
        self.assertEqual(page.getProperty("side.title"), "Your library")
        press(page, "Play random")
        self.assertTrue(until(lambda: page.session.played))
        self.assertIn(("start_shuffle", ""), client.asked)


class PlayingShuffleTest(unittest.TestCase):
    def test_a_shuffled_file_saves_progress_with_the_shuffle_flag(self):
        for shuffled, expected in ((True, True), (False, False)):
            client = Client(play={"id": "p", "url": "/v", "mode": "direct"}, subtitles=[], url=lambda path: "http://x" + path)
            own = Session(client)
            card = {"name": "Film", "under": "", "target": ("file", "a.mkv"), "progressKey": "file:a.mkv", "series": None}
            if shuffled:
                card["shuffle"] = True
            chosen = {"id": "s", "remote": None, "local": True, "path": "a.mkv", "stableKey": "k", "addonKey": None}

            def watch(session, player, address, report, asked, opened, settings):
                report.tick(asked, 100, 1000, False)
                return True

            with mock.patch.object(playing, "watch", watch), mock.patch.object(playing, "Film", mock.MagicMock()), \
                    mock.patch.object(playing, "audio_settings", lambda: {}), mock.patch.object(playing.xbmcgui, "ListItem", mock.MagicMock()):
                playing.play(own, card, chosen)
            bodies = [call[1] for call in client.asked if call[0] == "save_progress"]
            self.assertTrue(bodies)
            self.assertTrue(all(body.get("shuffle") is True for body in bodies) if expected else all("shuffle" not in body for body in bodies), bodies)


class SessionAfterTest(unittest.TestCase):
    def test_a_play_that_breaks_still_reports_the_film_did_not_end(self):
        from lib import session as session_module
        seen, own = [], session_module.Session(None, None)

        def broken(*args):
            raise RuntimeError("broken")

        with mock.patch.object(session_module, "play", broken):
            own.play("card", "chosen", after=seen.append)
            self.assertTrue(until(lambda: seen == [False] and not own.busy.locked()))


if __name__ == "__main__":
    unittest.main()
