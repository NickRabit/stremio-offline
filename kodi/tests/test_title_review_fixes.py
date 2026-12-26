"""Regression cases for the confirmed title-page review findings."""

import threading
import time
import unittest

from . import fake_kodi
from .test_pages import FILM, SHOW, SOURCE, Client, Session, press, title, until
from .test_remote import item, movie_item, stream

from lib import model  # noqa: E402
from lib.api import ApiError, Client as ApiClient  # noqa: E402
from lib.title import TitlePage  # noqa: E402


class TitleReviewFixTest(unittest.TestCase):
    def setUp(self):
        fake_kodi.Dialog.said.clear()

    def open(self, card, **answers):
        page = TitlePage(session=Session(Client(**answers)), card=card)
        page.onInit()
        if not until(lambda: page.getProperty("state") == "ready"):
            self.fail((page.properties, page.session.client.asked, fake_kodi.Dialog.said))
        return page

    def test_an_account_without_the_catalogue_plays_with_no_rules(self):
        class Server(ApiClient):
            status = 403

            def json(self, path, body=None, method=None, timeout=None, rotate=False):
                if path == "/api/source-profiles":
                    raise ApiError(self.status, "err.restrictedArea", "Restricted")
                return {"streamSort": "addon"}

        client = Server("http://box:8090")
        self.assertEqual((client.source_order(), client.source_profiles()), ("addon", []))
        client.status = 502
        with self.assertRaises(ApiError):
            client.source_order()

    def test_a_position_that_names_no_version_belongs_to_whichever_plays(self):
        remote = {"libraryId": "l", "itemId": "i", "mediaSourceId": "v"}
        source = {"id": "s", "stableKey": "", "remote": remote}
        for named, start in ((None, 600), ("v", 600), ("other", None)):
            position = {"position": 600, "duration": 6000, "mediaSourceId": named}
            self.assertEqual((model.source_position(position, source) or {}).get("position"), start)

    def test_failed_progress_read_is_retried_and_from_start_still_works(self):
        reads = []

        def progress(key):
            reads.append(key)
            if len(reads) < 3:
                raise ApiError(503, "unavailable", "Away")
            return {"position": 1200, "duration": 6000}

        page = title(FILM, progress=progress)
        self.assertTrue(until(lambda: page.getProperty("state") == "ready"))
        page.onClick(21)
        self.assertTrue(until(lambda: fake_kodi.Dialog.said and page._starting is None))
        self.assertEqual(page.session.played, [])
        self.assertEqual(len(reads), 2)

        page.onClick(21)
        self.assertTrue(until(lambda: page.session.played))
        self.assertEqual(page.session.played[0][2], 1200)

        page = title(FILM, progress=lambda key: (_ for _ in ()).throw(ApiError(503, "unavailable", "Away")))
        self.assertTrue(until(lambda: page.getProperty("state") == "ready"))
        page.onClick(22)
        self.assertTrue(until(lambda: page.session.played))
        self.assertEqual(page.session.played[0][2], 0)

    def test_failed_remote_episode_state_does_not_become_zero(self):
        episodes = [item("e1", "episode", "One", season=1, episode=1),
                    item("e2", "episode", "Two", season=1, episode=2)]

        def remote_state(library_id, item_id):
            if item_id == "e2":
                raise ApiError(503, "unavailable", "Away")
            return {"position": 0, "duration": 1000, "watched": False}

        page = self.open(
            {"name": "Show", "page": ("remote", "lib", "show")},
            remote_item=item("show", "series", "Show"), remote_episodes={"items": episodes},
            remote_state=remote_state, remote_resume=[], remote_sources=lambda *own: [stream("s", own[1], "ms")],
        )
        page.getControl(71).at = 1
        page.onClick(71)
        page.onClick(21)
        self.assertTrue(until(lambda: fake_kodi.Dialog.said and page._starting is None))
        self.assertEqual(page.session.played, [])

    def test_remote_resume_selects_the_version_it_names_and_falls_back_at_zero(self):
        versions = [stream("a", "m1", "A"), stream("b", "m1", "B")]
        state = {"position": 600, "duration": 6000, "watched": False, "mediaSourceId": "B"}
        page = self.open({"name": "Film", "page": ("remote", "lib", "m1")}, remote_item=movie_item(),
                         remote_state=state, remote_sources=versions)
        page.onClick(21)
        self.assertTrue(until(lambda: page.session.played))
        self.assertEqual((page.session.played[0][1]["id"], page.session.played[0][2]), ("b", 600))

        page = self.open({"name": "Film", "page": ("remote", "lib", "m1")}, remote_item=movie_item(),
                         remote_state=state, remote_sources=versions[:1])
        page.onClick(21)
        self.assertTrue(until(lambda: page.session.played))
        self.assertEqual((page.session.played[0][1]["id"], page.session.played[0][2]), ("a", 0))

        page = self.open({"name": "Film", "page": ("remote", "lib", "m1")}, remote_item=movie_item(),
                         remote_state=state, remote_sources=versions)
        page.onClick(23)
        self.assertTrue(until(lambda: page.getFocusId() == 80 and len(page.sources) == 2))
        page.getControl(80).at = [one["id"] for one in page.sources].index("a")
        page.onClick(80)
        self.assertEqual(page.getProperty("play"), "Play")
        page.onClick(21)
        self.assertTrue(until(lambda: page.session.played))
        self.assertEqual((page.session.played[0][1]["id"], page.session.played[0][2]), ("a", 0))

    def test_delayed_remote_state_does_not_start_old_episode(self):
        asked, gate = threading.Event(), threading.Event()

        def remote_state(library_id, item_id):
            asked.set()
            self.assertTrue(gate.wait(3))
            return {"position": 300, "duration": 6000, "watched": False, "mediaSourceId": "v1"}

        remote = {"sourceId": "remote", "kind": "remote", "playable": True, "title": "Remote",
                  "remoteItem": {"libraryId": "lib", "itemId": "m1", "mediaSourceId": "v1"}}
        page = title(SHOW, sources=[remote], positions=[], progress=lambda key: None,
                     remote_state=remote_state, source_order="addon")
        self.assertTrue(until(lambda: page.getProperty("state") == "ready"))
        page.onClick(21)
        self.assertTrue(asked.wait(3))
        page.getControl(71).at = 1
        page.onClick(71)
        gate.set()
        time.sleep(0.15)
        self.assertEqual(page.session.played, [])

    def test_addon_results_keep_server_order_when_answers_arrive_first(self):
        b_done = threading.Event()

        class Server(ApiClient):
            def __init__(self):
                super().__init__("http://box:8090")

            def json(self, path, body=None, method=None, timeout=None, rotate=False):
                if path == "/api/local-streams/movie/tt1":
                    return []
                if path == "/api/remote-libraries":
                    return {"libraries": []}
                if path == "/api/stream-sources/movie/tt1":
                    return [{"key": "a", "name": "Alpha"}, {"key": "b", "name": "Beta"}]
                if path.endswith("addon=a"):
                    if not b_done.wait(3):
                        return []
                    return [{"sourceId": "a", "kind": "remote", "playable": True, "title": "A", "addonKey": "a"}]
                if path.endswith("addon=b"):
                    return [{"sourceId": "b", "kind": "remote", "playable": True, "title": "B", "addonKey": "b"}]
                self.fail(path)

        server = Server()
        # Let B finish before A, then inspect the fully settled result.
        original_json = server.json

        def answer(path, body=None, method=None, timeout=None, rotate=False):
            if path.endswith("addon=b"):
                b_done.set()
            return original_json(path, body, method, timeout, rotate)

        server.json = answer
        from lib.sources import Search
        search = Search(server.source_parts("movie", "tt1"))
        self.assertTrue(until(lambda: search.done))
        sources = model.arrange(search.wait(0), "addon")
        self.assertEqual([one["id"] for one in sources], ["a", "b"])
        self.assertEqual(model.choose(sources, {}, {})["id"], "a")

    def test_filters_reset_when_episode_target_changes(self):
        def sources(kind, own):
            languages = ["cs", "en"] if own.endswith(":1") else ["en"]
            return [{**SOURCE, "sourceId": "%s-%s" % (own, language), "stableKey": "%s-%s" % (own, language),
                     "audioLanguages": [language]} for language in languages]

        page = title(SHOW, sources=sources, source_order="best", source_profiles=[])
        self.assertTrue(until(lambda: page.getProperty("state") == "ready"))
        page.onClick(23)
        self.assertTrue(until(lambda: page.getProperty("panelState") == "ready" and len(page.sources) == 2))
        page.onClick(83)
        press(page, "CZ")
        self.assertEqual([one["id"] for one in page.sources], ["tt2:1:1-cs"])
        page._close_panel()
        page.getControl(71).at = 1
        page.onClick(71)
        page.onClick(23)
        self.assertTrue(until(lambda: page.getProperty("panelState") == "ready" and page.sources))
        self.assertEqual([one["id"] for one in page.sources], ["tt2:1:2-en"])

    def test_remote_series_menu_offers_only_episode_watch_action(self):
        episodes = [item("e1", "episode", "One", season=1, episode=1),
                    item("e2", "episode", "Two", season=1, episode=2)]
        page = self.open(
            {"name": "Show", "page": ("remote", "lib", "show")},
            remote_item=item("show", "series", "Show"), remote_episodes={"items": episodes},
            remote_state=lambda library_id, item_id: {"position": 0, "duration": 1000, "watched": False},
            remote_sources=lambda *own: [stream("s", own[1], "ms")],
            mark_watched={"enabled": True, "episodes": [], "watched": False},
        )
        page.getControl(71).at = 1
        page.setFocusId(71)
        page.onAction(type("Action", (), {"getId": lambda self: 117})())
        self.assertEqual([one.label for one in page.getControl(90).items], ["S01E02 · Watched"])
        page.onAction(type("Action", (), {"getId": lambda self: 2})())

    def test_watched_and_status_action_errors_leave_for_auth(self):
        for action in ("watched", "status"):
            page = title(
                SHOW if action == "watched" else FILM,
                me={"child": False},
                title_status={"enabled": True, "status": None, "explicit": False},
                save_title_status=ApiError(401, "expired", "Expired"),
                mark_watched=ApiError(401, "expired", "Expired"),
            )
            self.assertTrue(until(lambda: page.getProperty("state") == "ready"))
            if action == "watched":
                page.setFocusId(71)
                page.onAction(type("Action", (), {"getId": lambda self: 117})())
                press(page, "S01E01 · Watched")
            else:
                page.onClick(28)
                press(page, "Watching")
            self.assertTrue(until(lambda: page.session.left == "auth"))
            self.assertNotIn("TypeError", page.getProperty("problem"))

    def test_standalone_file_does_not_offer_watched_mark(self):
        page = title({"name": "Holiday", "page": ("file", "a")}, library_title={},
                     progress={"position": 60, "duration": 600},
                     library_source=lambda path: {"sourceId": path, "stableKey": path}, save_progress={})
        self.assertTrue(until(lambda: page.getProperty("state") == "ready"))
        self.assertEqual(page.getProperty("mark"), "")
        page.onClick(25)
        self.assertFalse(any(one[0] == "save_progress" for one in page.real.asked))

    def test_missing_requested_episode_is_unavailable_not_a_crash(self):
        card = {"name": "Show", "open": {"type": "series", "id": "tt2", "season": 1, "episode": 2}}
        for videos in ([], [{"season": 1, "episode": 1, "released": "2030-01-01"}]):
            page = title(card, meta={"name": "Name", "videos": videos})
            self.assertTrue(until(lambda: page.getProperty("state") == "failed"))
            self.assertEqual(page.getProperty("problem"), "This episode is not available")
            self.assertEqual(page.getFocusId(), 9)

    def test_ten_nested_details_replace_current_instead_of_stopping(self):
        page = title(FILM)
        self.assertTrue(until(lambda: page.getProperty("state") == "ready" and page.shown))
        page.session._windows.append(page)
        for _ in range(9):
            page.session._windows.append(TitlePage.__new__(TitlePage))
        target = {**FILM, "open": {"type": "movie", "id": "tt9"}, "name": "Next"}
        loaded = []
        page.load = lambda: loaded.append(dict(page.card))
        page._open_related(target)
        self.assertEqual(page.session.shows, [])
        self.assertEqual(loaded, [target])

        page.session._windows.extend(TitlePage.__new__(TitlePage) for _ in range(15))
        loaded.clear()
        page._open_related({**target, "name": "Later"})
        self.assertEqual(page.session.shows, [])
        self.assertEqual(loaded[-1]["name"], "Later")


if __name__ == "__main__":
    unittest.main()
