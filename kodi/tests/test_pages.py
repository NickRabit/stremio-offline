"""The pages against a made-up server, with a stand-in for Kodi."""

import threading
import time
import unittest

from . import fake_kodi

fake_kodi.install()

from lib.api import ApiError  # noqa: E402
from lib.title import TitlePage  # noqa: E402


def until(true, seconds=3):
    end = time.time() + seconds
    while time.time() < end:
        if true():
            return True
        time.sleep(0.01)
    return False


class Session:
    def __init__(self, client):
        self.client, self.closing, self.busy, self.left, self.played = client, False, threading.Lock(), None, []
        self._windows = []
        self.art = type("Art", (), {"put": lambda *args: None})()

    def leave(self, result):
        self.left, self.closing = result, True

    def play(self, wanted, chosen=None, start=None, after=None):
        self.played.append((wanted, chosen, start))


class Client:
    """Answers by method name; a value that is an error is raised."""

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


FILM = {"open": {"type": "movie", "id": "tt1"}, "name": "Film", "under": "2020", "poster": "/p", "wide": None}
SHOW = {"open": {"type": "series", "id": "tt2"}, "name": "Show", "under": "", "poster": "/p", "wide": None}
SOURCE = {"sourceId": "s1", "stableKey": "k1", "kind": "library", "playable": True, "title": "one"}


def title(card, **answers):
    ready = dict(meta={"name": "Name", "videos": [{"season": s, "episode": e} for s in (1, 2) for e in (1, 2, 3)]}, extras={"related": [{"type": "movie", "id": "tt9", "name": "R"}]},
                 film_series={"series": None}, positions=[], watched={"enabled": True, "watched": False, "episodes": []}, saved_titles=[], sources=[SOURCE], source_order="r")
    ready.update(answers)
    page = TitlePage(session=Session(Client(**ready)), card=card)
    page.onInit()
    return page


class TitlePageTest(unittest.TestCase):
    def setUp(self):
        fake_kodi.Dialog.said.clear()

    def settled(self, page):
        self.assertTrue(until(lambda: page.getProperty("state") == "ready" and page.getProperty("star") and page.shown), page.properties)

    def test_play_resumes_with_the_source_played_last(self):
        page = title(FILM, progress={"position": 600, "duration": 6000, "stableKey": "k2"}, sources=[SOURCE, {**SOURCE, "sourceId": "s2", "stableKey": "k2"}])
        self.settled(page)
        self.assertEqual(page.getProperty("play"), "Resume 10:00")
        page.onClick(21)
        self.assertTrue(until(lambda: page.session.played))
        wanted, chosen, start = page.session.played[0]
        self.assertEqual((wanted["progressKey"], chosen["id"], start), ("movie:tt1", "s2", 600))
        page.onClick(22)
        self.assertTrue(until(lambda: len(page.session.played) == 2))
        self.assertEqual(page.session.played[1][2], 0)

    def test_no_source_and_a_failed_answer_are_said_and_play_works_again(self):
        answers = [[], ApiError(502, "x", "Down"), [SOURCE]]
        page = title(FILM, sources=lambda *args: answers.pop(0))
        self.settled(page)
        for count in (1, 2):
            page.onClick(21)
            self.assertTrue(until(lambda: len(fake_kodi.Dialog.said) == count and page._starting_turn is None))
        page.onClick(21)
        self.assertTrue(until(lambda: page.session.played))
        self.assertEqual(fake_kodi.Progress.open, 0)

    def test_the_panel_opens_plays_and_gives_the_focus_back(self):
        page = title(FILM, sources=[{**SOURCE, "rules": {"r": {"status": "breaks", "rank": [1]}}}])
        self.settled(page)
        page.onClick(21)
        self.assertTrue(until(lambda: page.getFocusId() == 80))
        page.onClick(80)
        self.assertEqual((page.session.played[0][1]["id"], page.getFocusId(), page.getProperty("panel")), ("s1", 21, ""))

    def test_star_and_watched_change_at_once_and_go_back_when_refused(self):
        page = title(FILM, save_title={}, mark_watched=ApiError(500, "x", "No"))
        self.settled(page)
        page.onClick(24)
        self.assertEqual(page.getProperty("star"), "Remove from favourites")
        self.assertTrue(until(lambda: ("save_title", "movie", "tt1", "Name", "/p", True) in page.client.asked))
        page.onClick(25)
        self.assertTrue(until(lambda: fake_kodi.Dialog.said))
        self.assertEqual(page.getProperty("mark"), "Mark as watched")

    def test_a_series_offers_the_next_episode_and_moves_on(self):
        page = title(SHOW, watched={"enabled": True, "episodes": [], "floor": {"season": 1, "episode": 3}},
                     mark_watched={"enabled": True, "episodes": [], "floor": {"season": 2, "episode": 1}})
        self.settled(page)
        self.assertEqual(page.getProperty("next"), "S02E01")
        self.assertEqual((page.getControl(70).at, len(page.getControl(71).items)), (1, 3))
        page.onClick(25)
        self.assertTrue(until(lambda: page.getProperty("next") == "S02E02"))
        self.assertIn(("mark_watched", "series", "tt2", True), page.client.asked)
        page.getControl(70).at = 0
        page.setFocusId(70)
        page.onAction(type("Action", (), {"getId": lambda self: 1})())
        self.assertTrue(until(lambda: page.getControl(71).items[0].label == "S01E01"))
        page.getControl(71).at = 1
        page.onClick(71)
        self.assertTrue(until(lambda: page.session.played))
        self.assertEqual(page.session.played[0][0]["progressKey"], "series:tt2:1:2")

    def test_coming_back_reads_the_position_again(self):
        positions = [None, {"position": 90, "duration": 6000}]
        page = title(FILM, progress=lambda key: positions.pop(0) if len(positions) > 1 else positions[0])
        self.settled(page)
        page.onInit()
        self.assertTrue(until(lambda: page.getProperty("resume") == "1"))
        self.assertEqual(len(page.shown), 1)

    def test_a_film_that_ends_during_a_refresh_is_read_once_more(self):
        gate, reads = threading.Event(), []

        def progress(key):
            reads.append(key)
            if len(reads) == 2:
                gate.wait(3)
                return None
            return {"position": 90, "duration": 6000} if len(reads) > 2 else None

        page = title(FILM, progress=progress)
        self.settled(page)
        page.onInit()
        self.assertTrue(until(lambda: len(reads) == 2))
        page.played()
        gate.set()
        self.assertTrue(until(lambda: page.getProperty("resume") == "1"))

    def test_an_episode_outside_the_list_of_positions_resumes(self):
        page = title(SHOW, progress=lambda key: {"position": 300, "duration": 3000} if key == "series:tt2:1:2" else None)
        self.settled(page)
        page.getControl(71).at = 1
        page.onClick(71)
        self.assertTrue(until(lambda: page.session.played))
        self.assertEqual(page.session.played[0][2], 300)

    def test_a_failed_title_can_be_tried_again_and_a_lost_sign_in_leaves(self):
        answers = [ApiError(502, "x", "Down"), {"name": "Name"}]
        page = title(FILM, meta=lambda *args: answers.pop(0))
        self.assertTrue(until(lambda: page.getProperty("state") == "failed" and page.getFocusId() == 9))
        page.onClick(9)
        self.settled(page)
        page = title(FILM, extras=ApiError(401, "x", "Out"))
        self.assertTrue(until(lambda: page.session.left == "auth"))
