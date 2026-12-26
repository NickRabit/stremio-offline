"""The pages against a made-up server, with a stand-in for Kodi."""

import threading
import time
import unittest

from . import fake_kodi

fake_kodi.install()

from lib.api import ApiError  # noqa: E402
from lib.browse import CataloguePage  # noqa: E402
from lib.library import LibrariesPage  # noqa: E402
from lib.sources import Search, enough  # noqa: E402
from lib import home, overlay, playing, session  # noqa: E402
from lib.title import TitlePage  # noqa: E402
from lib.title_row import TitleRowPage  # noqa: E402


class Card(overlay.Overlay):
    """The card after an episode; answers by itself as `next` and `still` say."""

    next = still = None
    asked = []

    def present_next(self, title, seconds):
        super().present_next(title, seconds)
        Card.asked.append(("next", title))
        if Card.next:
            self._send(Card.next)

    def present_still(self, title):
        super().present_still(title)
        Card.asked.append(("still", title))
        if Card.still:
            self._send("still", Card.still)


overlay.Overlay = Card


def until(true, seconds=3):
    end = time.time() + seconds
    while time.time() < end:
        if true():
            return True
        time.sleep(0.01)
    return False


def press(page, words):
    """OK on the side panel's row that says `words`, once it is there."""
    rows = lambda: [one.label for one in page.getControl(90).items] if page.side_open() else []
    assert until(lambda: words in rows()), (words, rows())
    page.getControl(90).at = rows().index(words)
    page.onClick(90)


class Session:
    def __init__(self, client):
        self.client, self.closing, self.busy, self.left, self.played = client, False, threading.Lock(), None, []
        self._windows, self.returns, self.writes = [], 0, threading.Lock()
        self.art_calls, self.shows = [], []
        self.art = type("Art", (), {"put": lambda own, item, kind, address: self._art(item, kind, address)})()

    def _art(self, item, kind, address):
        self.art_calls.append((item.label, kind, address))
        if address:
            item.setArt({kind: address})

    def show(self, page, xml, **about):
        self.shows.append((page, xml, about))
        return None

    def leave(self, result):
        self.left, self.closing = result, True

    def opening(self):
        return False

    def play(self, wanted, chosen, start=0, after=None, refused=None, alive=None):
        self.played.append((wanted, chosen, start))


class Client:
    """Answers by method name; a value that is an error is raised."""

    def __init__(self, **answers):
        self.answers, self.asked = answers, []

    def source_parts(self, *args):
        return [lambda: self.sources(*args[:2])]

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
        self.assertEqual((page.getProperty("play"), page.getProperty("watched")), ("Resume", "10 % watched"))
        page.onClick(21)
        self.assertTrue(until(lambda: page.session.played))
        wanted, chosen, start = page.session.played[0]
        self.assertEqual((wanted["progressKey"], chosen["id"], start), ("movie:tt1", "s2", 600))
        page.onClick(22)
        self.assertTrue(until(lambda: len(page.session.played) == 2))
        self.assertEqual(page.session.played[1][2], 0)

    def test_no_source_and_a_failed_answer_are_said_and_play_works_again(self):
        answers = [[], [], ApiError(502, "x", "Down"), [SOURCE]]
        page = title(FILM, sources=lambda *args: answers.pop(0))
        self.settled(page)
        for count in (1, 2):
            page.onClick(21)
            self.assertTrue(until(lambda: len(fake_kodi.Dialog.said) == count and page._starting is None))
        page.onClick(21)
        self.assertTrue(until(lambda: page.session.played))
        self.assertEqual(fake_kodi.Progress.open, 0)

    def test_the_panel_opens_and_a_choice_goes_back_to_play(self):
        page = title(FILM, sources=[{**SOURCE, "kind": "remote", "rules": {"r": {"status": "breaks", "rank": [1]}}}])
        self.settled(page)
        page.onClick(21)
        self.assertTrue(until(lambda: page.getFocusId() == 80), page.properties)
        page.onClick(80)
        self.assertEqual((page.session.played, page.getFocusId(), page.getProperty("panel")), ([], 21, ""))
        page.onClick(21)
        self.assertTrue(until(lambda: page.session.played))
        self.assertEqual(page.session.played[0][1]["id"], "s1")

    def test_star_and_watched_change_at_once_and_go_back_when_refused(self):
        page = title(FILM, save_title={}, mark_watched=ApiError(500, "x", "No"))
        self.settled(page)
        page.onClick(24)
        self.assertEqual(page.getProperty("starred"), "1")
        self.assertTrue(until(lambda: ("save_title", "movie", "tt1", "Name", "/p", True) in page.client.asked))
        page.onClick(25)
        self.assertTrue(until(lambda: fake_kodi.Dialog.said))
        self.assertEqual(page.getProperty("mark"), "Watched")

    def test_status_and_list_actions_call_the_server_for_the_title(self):
        page = title(FILM, me={"child": False}, title_status={"enabled": True, "status": None, "explicit": False},
                     saved_titles=[],
                     lists={"available": True, "lists": [{"id": "mine", "name": "Mine", "own": True}]},
                     lists_containing=[], add_to_list={},
                     save_title_status={"enabled": True, "status": "watching", "explicit": True})
        self.settled(page)
        self.assertTrue(until(lambda: page.getProperty("library") and page.getProperty("list") and page.getProperty("status")))

        page.onClick(28)
        press(page, "Watching")
        self.assertTrue(until(lambda: ("save_title_status", "movie", "tt1", "watching", "Name") in page.client.asked))
        self.assertTrue(until(lambda: page.getProperty("statusText") == "Watching"))

        page.onClick(27)
        press(page, "Mine")
        self.assertTrue(until(lambda: ("add_to_list", "mine", "movie", "tt1", "Name", {"kind": "catalog"}) in page.client.asked))
        self.assertTrue(until(lambda: page.getControl(90).items and page.getControl(90).items[0].properties.get("on") == "1"))

    def test_following_a_series_uses_the_panel_for_create_pause_resume_and_remove(self):
        current = {"id": "follow", "enabled": True, "type": "series", "metaId": "tt2"}
        page = title(
            SHOW, me={"child": False}, follow_by_meta=None, source_profiles=[], settings={}, libraries=[],
            follow=current, update_follow=lambda own, patch: {**current, **patch},
        )
        self.settled(page)
        self.assertTrue(until(lambda: page.getProperty("follow") and page.getProperty("followText") == "Follow"))
        page.onClick(29)
        press(page, "Only tell me about new episodes")
        self.assertTrue(until(lambda: any(call[0] == "follow" for call in page.client.asked)))
        self.assertTrue(until(lambda: page.getProperty("followText") == "Following"))
        page.client.answers["follow_by_meta"] = current

        page.onClick(29)
        press(page, "Pause following · Off")
        self.assertTrue(until(lambda: ("update_follow", "follow", {"enabled": False}) in page.client.asked))
        self.assertTrue(until(lambda: page.getProperty("followText") == "Paused"))

        press(page, "Pause following · On")
        self.assertTrue(until(lambda: len([call for call in page.client.asked if call[0] == "update_follow"]) == 2))
        page.close_side()
        page.onClick(29)
        press(page, "Unfollow")
        press(page, "Unfollow")
        self.assertTrue(until(lambda: ("unfollow", "follow") in page.client.asked))
        self.assertTrue(until(lambda: page.getProperty("followText") == "Follow"))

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
        self.assertEqual((page.getProperty("next"), page.getFocusId(), page.session.played), ("S01E02", 21, []))
        page.onClick(21)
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
        self.assertTrue(until(lambda: page.getProperty("play") == "Resume" and page.getProperty("resume")))
        page.onClick(21)
        self.assertTrue(until(lambda: page.session.played))
        self.assertEqual(page.session.played[0][2], 300)

    def pick(self, page, at):
        page.getControl(71).at = at
        page.onClick(71)

    def test_the_sources_are_those_of_the_chosen_episode(self):
        asked = []

        def sources(kind, own):
            asked.append(own)
            return [{**SOURCE, "sourceId": own + name, "stableKey": name} for name in "ab"]
        page = title(SHOW, sources=sources)
        self.settled(page)
        self.assertTrue(until(lambda: asked == ["tt2:1:1"]))
        self.pick(page, 2)
        self.assertTrue(until(lambda: asked == ["tt2:1:1", "tt2:1:3"]))
        self.assertEqual((page.getProperty("play"), page.getProperty("next")), ("Play", "S01E03"))
        page.onClick(23)
        self.assertTrue(until(lambda: page.getFocusId() == 80 and len(page.sources) == 2))
        self.assertEqual(page.getProperty("panelFor"), "S01E03")
        page.getControl(80).at = 1
        page.onClick(80)
        page.onClick(21)
        self.assertTrue(until(lambda: page.session.played))
        wanted, chosen, _ = page.session.played[0]
        self.assertEqual((wanted["progressKey"], chosen["id"]), ("series:tt2:1:3", "tt2:1:3b"))
        self.assertEqual(len(asked), 2)

    def test_the_chosen_episode_stays_until_it_is_watched(self):
        page = title(SHOW)
        self.settled(page)
        self.pick(page, 1)
        page.onInit()
        self.assertTrue(until(lambda: page._refreshing_turn is None))
        self.assertEqual(page.getProperty("next"), "S01E02")
        page.client.answers["watched"] = {"enabled": True, "episodes": [{"season": 1, "episode": 2, "watched": True}],
                                          "pointer": {"season": 1, "episode": 2}}
        page.played(False)
        self.assertTrue(until(lambda: page.getProperty("next") == "S01E03"))

    def test_another_episode_chosen_during_the_search_stops_the_start(self):
        gate = threading.Event()
        page = title(SHOW, sources=lambda kind, own: gate.wait(3) and [SOURCE])
        self.settled(page)
        page.onClick(21)
        self.pick(page, 2)
        page.onClick(21)
        gate.set()
        self.assertTrue(until(lambda: page.session.played))
        time.sleep(0.1)
        self.assertEqual([one[0]["progressKey"] for one in page.session.played], ["series:tt2:1:3"])

    def test_another_episode_chosen_under_the_panel_closes_it(self):
        gate = threading.Event()
        page = title(SHOW, sources=lambda kind, own: gate.wait(3) and [SOURCE])
        self.settled(page)
        page.onClick(23)
        self.assertTrue(until(lambda: page.getProperty("panel") == "1"))
        self.pick(page, 2)
        gate.set()
        time.sleep(0.1)
        self.assertEqual((page.getProperty("panel"), page.getFocusId()), ("", 21))
        page.onClick(23)
        self.assertTrue(until(lambda: page.getFocusId() == 80))
        self.assertEqual(page.getProperty("panelFor"), "S01E03")

    def test_a_late_position_does_not_replace_a_newer_one(self):
        gate, asked = threading.Event(), []

        def progress(key):
            asked.append(key)
            if len(asked) == 1:
                gate.wait(3)
                return {"position": 0, "duration": 3000}
            return {"position": 300, "duration": 3000}
        page = title(SHOW, progress=progress)
        self.settled(page)
        self.pick(page, 1)
        self.assertTrue(until(lambda: len(asked) == 1))
        self.pick(page, 1)
        self.assertTrue(until(lambda: page.getProperty("play") == "Resume"))
        gate.set()
        time.sleep(0.1)
        self.assertEqual(page._position("series:tt2:1:2")["position"], 300)
        self.assertEqual(page.getProperty("play"), "Resume")

    def test_a_position_read_before_a_refresh_does_not_replace_the_one_after_it(self):
        gate, asked = threading.Event(), []

        def progress(key):
            asked.append(key)
            if len(asked) == 1:
                gate.wait(3)
                return None
            return {"position": 300, "duration": 3000}
        page = title(SHOW, progress=progress)
        self.settled(page)
        self.pick(page, 1)
        self.assertTrue(until(lambda: len(asked) == 1))
        page.onInit()
        self.assertTrue(until(lambda: page.getProperty("play") == "Resume"))
        gate.set()
        time.sleep(0.1)
        self.assertEqual(page._picked_position["position"], 300)

    def test_an_episode_that_ended_does_not_resume_from_the_old_place(self):
        at = {"position": 300, "duration": 3000}
        page = title(SHOW, progress=lambda key: dict(at) if key == "series:tt2:2:3" else None,
                     watched={"enabled": True, "episodes": [], "floor": {"season": 2, "episode": 2}})
        self.settled(page)
        self.pick(page, 2)
        self.assertTrue(until(lambda: page.getProperty("play") == "Resume"))
        page.onClick(21)
        self.assertTrue(until(lambda: page.session.played))
        at["position"] = 2990
        page.played(True)
        self.assertTrue(until(lambda: (page.getProperty("play"), page.getProperty("next")) == ("Play", "S02E03")), page.properties)

    def test_an_episode_that_ended_leads_to_the_next_one_until_nobody_answers(self):
        Card.next, Card.still, Card.asked = None, "stop", []
        offers = [{**SOURCE, "kind": "remote", "sourceId": "x", "stableKey": "x", "addonKey": "other"},
                  {**SOURCE, "kind": "remote", "sourceId": "y", "stableKey": "y", "addonKey": "a"}]
        page = title(SHOW, sources=[{**offers[1], "stableKey": "k1"}], still_watching=3)
        self.settled(page)
        page.onClick(21)
        self.assertTrue(until(lambda: len(page.session.played) == 1))
        page.client.answers["sources"] = offers
        for count in (2, 3):
            page.played(True)
            self.assertTrue(until(lambda: len(page.session.played) == count))
        self.assertEqual([one[0]["progressKey"][-3:] + one[1]["id"] for one in page.session.played], ["1:1y", "1:2y", "1:3y"])
        page.played(True)
        self.assertTrue(until(lambda: Card.asked[-1][0] == "still"))
        time.sleep(0.1)
        self.assertEqual(len(page.session.played), 3)
        Card.still = "continue"
        page.played(True)
        self.assertTrue(until(lambda: len(page.session.played) == 4))
        self.assertEqual(page.session.played[3][0]["progressKey"], "series:tt2:2:1")

    def test_after_the_last_episode_the_offered_next_file_plays(self):
        own_file = {**SOURCE, "localPath": "Show/s02e03.mkv"}
        page = title(SHOW, still_watching=0, sources=[own_file],
                     positions=[{"key": "series:tt2:2:3", "position": 300, "duration": 3000}],
                     library_next=lambda own: {"path": "Show/extra.mkv", "title": "Extra"},
                     library_source=lambda path: {"sourceId": path, "stableKey": path},
                     library_title={}, save_progress={})
        self.settled(page)
        page.onClick(21)
        self.assertTrue(until(lambda: len(page.session.played) == 1))
        self.assertEqual(page.session.played[0][0]["nextSource"], "s1")
        page.session.watch_result = {"kind": "next", "automatic": False}
        page.played(True)
        self.assertTrue(until(lambda: len(page.session.played) == 2))
        self.assertEqual(page.session.played[1][0]["progressKey"], "file:Show/extra.mkv")

    def test_a_next_episode_the_person_chose_starts_the_count_again(self):
        page = title(SHOW, still_watching=3)
        self.settled(page)
        page.in_row = 2
        page.onClick(21)
        self.assertTrue(until(lambda: len(page.session.played) == 1))
        page.session.watch_result = {"kind": "next", "automatic": False}
        page.played(True)
        self.assertTrue(until(lambda: len(page.session.played) == 2))
        self.assertEqual(page.in_row, 0)

    def test_a_next_episode_chosen_before_the_end_skips_the_old_prompt(self):
        page = title(SHOW, still_watching=3)
        self.settled(page)
        page.onClick(21)
        self.assertTrue(until(lambda: len(page.session.played) == 1))
        page.session.watch_result = {"kind": "next", "automatic": True}
        page.played(True)
        self.assertTrue(until(lambda: len(page.session.played) == 2))
        self.assertEqual((page.session.played[1][0]["progressKey"], page.in_row, page.side_open()),
                         ("series:tt2:1:2", 1, False))

    def test_a_declined_pre_end_offer_does_not_ask_again_at_the_end(self):
        page = title(SHOW)
        self.settled(page)
        page.onClick(21)
        self.assertTrue(until(lambda: len(page.session.played) == 1))
        page.session.watch_result = {"kind": "decline", "automatic": False}
        page.played(True)
        self.assertTrue(until(lambda: page._refreshing_turn is None))
        self.assertEqual((len(page.session.played), page.side_open()), (1, False))

    def test_a_stopped_episode_or_a_cancelled_countdown_starts_nothing(self):
        page = title(SHOW, still_watching=0)
        self.settled(page)
        page.client.answers["positions"] = [{"key": "series:tt2:2:2", "position": 300, "duration": 3000}]
        page.onClick(21)
        self.assertTrue(until(lambda: page.session.played))
        page.played(False)
        Card.next, Card.asked = "back", []
        page.played(True)
        self.assertTrue(until(lambda: Card.asked))
        time.sleep(0.1)
        Card.next = None
        self.assertEqual(len(page.session.played), 1)
        self.assertEqual((page.getProperty("next"), page.getProperty("play")), ("S01E02", "Play"))

    def test_a_failed_title_can_be_tried_again_and_a_lost_sign_in_leaves(self):
        answers = [ApiError(502, "x", "Down"), {"name": "Name"}]
        page = title(FILM, meta=lambda *args: answers.pop(0))
        self.assertTrue(until(lambda: page.getProperty("state") == "failed" and page.getFocusId() == 9))
        page.onClick(9)
        self.settled(page)
        page = title(FILM, extras=ApiError(401, "x", "Out"))
        self.assertTrue(until(lambda: page.session.left == "auth"))

    def test_episode_ratings_load_for_each_season_and_stay_on_their_cards(self):
        videos = [
            {"season": 1, "episode": 1, "name": "One", "released": "2026-01-01", "thumbnail": "/one"},
            {"season": 2, "episode": 1, "name": "Later", "released": "2027-02-02", "thumbnail": "/two"},
        ]
        asked = []

        def ratings(title_id, season):
            asked.append((title_id, season))
            value = 8.1 if season == 1 else 9.2
            return {
                "episodes": [{"episode": 1, "airDate": "2026-01-01" if season == 1 else "2027-02-02",
                              "tmdbEpisodeId": season, "rating": value, "votes": 100}],
                "seasonAirDates": [{"episode": 1, "airDate": "2026-01-01" if season == 1 else "2027-02-02"}],
                "episodeNumbers": [1],
            }

        page = title(SHOW, meta={"name": "Name", "videos": videos}, extras={}, settings={"hideSpoilers": False},
                     season_ratings=ratings)
        self.assertTrue(until(lambda: page.getProperty("state") == "ready"), page.properties)
        self.assertTrue(until(lambda: page.getControl(71).items[0].properties.get("rating") == "★ 8.1"),
                        page.getControl(71).items[0].properties)
        page.getControl(70).at = 1
        page.setFocusId(70)
        page.onAction(type("Action", (), {"getId": lambda self: 1})())
        self.assertTrue(until(lambda: page.getControl(71).items[0].properties.get("rating") == "★ 9.2"),
                        page.getControl(71).items[0].properties)
        self.assertEqual(asked, [("tt2", 1), ("tt2", 2)])

    def test_season_posters_replace_text_tabs_when_any_season_has_one(self):
        videos = [{"season": 1, "episode": 1, "name": "One"}, {"season": 2, "episode": 1, "name": "Two"}]
        page = title(SHOW, meta={"name": "Name", "videos": videos},
                     extras={"seasons": [{"season": 1, "poster": "/season-one"}, {"season": 2}]})
        self.assertTrue(until(lambda: page.getProperty("state") == "ready"), page.properties)
        self.assertTrue(until(lambda: page.getProperty("seasonPosters") == "1" and page.getControl(74).items),
                        page.properties)
        self.assertEqual(page.getControl(74).items[0].art, {"card": "/season-one"})
        self.assertEqual(page.getControl(74).items[1].properties["number"], "2")
        self.assertEqual(page.getControl(75).items[0].label, "S01E01")
        self.assertIn(("Season 1", "card", "/season-one"), page.session.art_calls)

    def test_season_posters_that_come_late_keep_the_remote_on_the_episodes(self):
        page = title(SHOW, meta={"name": "Name", "videos": [{"season": 1, "episode": 1, "name": "One"}]}, extras={})
        self.assertTrue(until(lambda: page.getProperty("state") == "ready" and page.getControl(71).items), page.properties)
        page.setFocusId(71)
        page.extras = {"seasons": [{"season": 1, "poster": "/season-one"}]}
        fill = page._fill_seasons

        def hidden(*args, **about):  # Kodi drops the focus of a row that has just been hidden.
            page.setFocusId(0)
            fill(*args, **about)

        page._fill_seasons = hidden
        page._apply_season_posters()
        self.assertEqual(page.getFocusId(), 75)

    def test_hidden_spoilers_cover_unwatched_episode_art_and_hide_its_rating(self):
        videos = [
            {"season": 1, "episode": number, "name": "Part %d" % number, "released": "2026-01-0%d" % number,
             "thumbnail": "/episode-%d" % number}
            for number in (1, 2, 3)
        ]
        rating = {
            "episodes": [{"episode": number, "airDate": "2026-01-0%d" % number, "rating": 8.0 + number / 10}
                         for number in (1, 2, 3)],
            "seasonAirDates": [{"episode": number, "airDate": "2026-01-0%d" % number} for number in (1, 2, 3)],
            "episodeNumbers": [1, 2, 3],
        }
        page = title(
            SHOW, meta={"name": "Name", "videos": videos}, extras={}, settings={"hideSpoilers": True},
            watched={"enabled": True, "episodes": [{"season": 1, "episode": 1, "watched": True}],
                     "floor": {"season": 1, "episode": 1}},
            positions=[{"key": "series:tt2:1:2", "position": 300, "duration": 3000}],
            season_ratings=rating)
        self.assertTrue(until(lambda: page.getProperty("state") == "ready"), page.properties)
        self.assertTrue(until(lambda: page.getControl(71).items[0].properties.get("rating") == "★ 8.1"),
                        [one.properties for one in page.getControl(71).items])
        items = page.getControl(71).items
        self.assertEqual([item.art.get("card") for item in items], ["/episode-1", "/episode-2", None])
        self.assertNotIn("spoiler", items[0].properties)
        self.assertNotIn("spoiler", items[1].properties)
        self.assertEqual((items[2].properties.get("spoiler"), items[2].properties.get("blank")), ("1", "1"))
        self.assertNotIn("rating", items[2].properties)
        played = [address for label, _, address in page.session.art_calls if label.startswith("S01")]
        self.assertEqual(set(played), {"/episode-1", "/episode-2"})

    def test_related_and_addon_rows_end_in_the_tvs_show_all_card(self):
        more = {"addon": "a", "type": "movie", "catalog": "studio-acme", "extra": {"studio": "Acme"}}
        extras = {
            "related": [{"type": "movie", "id": "r1", "name": "Related"}],
            "relatedMore": {"addon": "a", "type": "movie", "catalog": "related", "extra": {"genre": "Drama"}},
            "rows": [{"kind": "studio", "name": "Acme", "items": [{"type": "movie", "id": "r2", "name": "Made"}],
                      "more": more}],
        }
        page = title(FILM, extras=extras)
        self.settled(page)
        self.assertEqual([card["name"] for card in page.shown[0]["cards"]], ["Related", "Show all"])
        self.assertEqual([card["name"] for card in page.shown[1]["cards"]], ["Made", "Show all"])
        self.assertEqual(page.getProperty("row1"), "Studio: Acme")
        for control in (100, 101):
            grid = page.getControl(control)
            grid.at = len(grid.items) - 1
            page.onClick(control)
        self.assertEqual([entry[0] for entry in page.session.shows], [TitleRowPage, TitleRowPage])
        self.assertEqual(page.session.shows[1][2]["row"]["more"], more)

    def test_an_empty_addon_row_waits_for_focus_then_loads_and_retries(self):
        more = {"addon": "a", "type": "movie", "catalog": "studio-acme", "extra": {"studio": "Acme"}}
        extras = {"rows": [{"kind": "studio", "name": "Acme", "items": [], "more": more}]}
        calls = []

        def catalogue(*args, **more):
            calls.append((args, more))
            if len(calls) == 1:
                raise ApiError(502, "x", "Down")
            return [{"type": "movie", "id": "tt1", "name": "Current"},
                    {"type": "movie", "id": "r1", "name": "One", "poster": "/one"}]

        page = title(FILM, extras=extras, catalogue=catalogue)
        self.settled(page)
        self.assertEqual(calls, [])
        self.assertTrue(page.shown[0]["cards"][0]["blank"])
        page.onFocus(100)
        self.assertTrue(until(lambda: page.shown[0]["cards"][0]["name"] == "Try again"), page.shown)
        self.assertEqual(page.getProperty("row0.note"), "These titles could not be loaded.")
        page.onClick(100)
        self.assertTrue(until(lambda: page.shown[0]["cards"][0]["name"] == "One" and not page._row_slots[0]["status"] == "loading"),
                        page.shown)
        self.assertEqual(calls[0], (("a", "movie", "studio-acme", 0), {"extra": {"studio": "Acme"}}))
        self.assertEqual([card["name"] for card in page.shown[0]["cards"]], ["One", "Show all"])
        self.assertEqual(page.getProperty("row0.note"), "")

    def test_play_with_nothing_that_fits_opens_the_sources_with_their_reasons_and_no_default(self):
        big = {**SOURCE, "kind": "remote", "rules": {"best": {"status": "breaks", "rank": [1], "reasons": ["size"]}}}
        rules = [{"id": "best", "nameKey": "rules.preset.best"}]
        page = title(FILM, source_order="best", source_profiles=rules, sources=[big, {**big, "sourceId": "s2", "stableKey": "k2"}])
        self.settled(page)
        page.onClick(21)
        self.assertTrue(until(lambda: page.getProperty("panelState") == "ready"))
        self.assertTrue(page.getProperty("filterSort"))
        rows = [page.getControl(80).getListItem(at) for at in range(2)]
        self.assertEqual([one.properties.get("mark", "") for one in rows], ["", ""])
        self.assertTrue(all(one.properties.get("note") for one in rows))

    def test_will_play_names_the_source_the_accounts_order_will_start(self):
        local = {**SOURCE, "sourceId": "local", "stableKey": "local", "kind": "library",
                 "libraryName": "Local files", "rules": {"best": {"status": "breaks", "rank": [1]}},
                 "behaviorHints": {"videoSize": 2_000_000_000}}
        addon = {**SOURCE, "sourceId": "addon", "stableKey": "addon", "kind": "remote", "addonName": "Alpha",
                 "rules": {"best": {"status": "meets", "rank": [0]}},
                 "behaviorHints": {"videoSize": 1_500_000_000}}
        page = title(FILM, source_order="best", sources=[local, addon])
        self.settled(page)
        self.assertTrue(until(lambda: page.getProperty("willPlay") == "Alpha · 1.5 GB"), page.properties)

    def test_lost_sign_in_stops_rating_and_lazy_row_reads(self):
        page = title(SHOW, meta={"name": "Name", "videos": [{"season": 1, "episode": 1}]}, extras={},
                     season_ratings=ApiError(401, "err.notSignedIn", "Out"))
        self.assertTrue(until(lambda: page.session.left == "auth"))

        more = {"addon": "a", "type": "movie", "catalog": "studio-acme", "extra": {"studio": "Acme"}}
        page = title(FILM, extras={"rows": [{"kind": "studio", "name": "Acme", "items": [], "more": more}]},
                     catalogue=ApiError(401, "err.notSignedIn", "Out"))
        self.settled(page)
        page.onFocus(100)
        self.assertTrue(until(lambda: page.session.left == "auth"))


def film(number):
    return {"type": "movie", "id": "tt%d" % number, "name": "Film %d" % number}


MOVE = type("Action", (), {"getId": lambda self: 4})()


class BrowsePagesTest(unittest.TestCase):
    def test_a_catalogue_grows_until_it_ends(self):
        def catalogue(addon, kind, own, skip, genre):
            return [film(n) for n in range(skip, min(skip + 40, 100))]

        page = CataloguePage(session=Session(Client(
            catalogues=[{"addonKey": "a", "addonName": "A", "type": "movie", "id": "c", "name": "C", "extra": [{"name": "skip"}]}], catalogue=catalogue)))
        page.onInit()
        self.assertTrue(until(lambda: len(page.cards) == 40 and not page._busy))
        grid = page.getControl(100)
        for count in (80, 100):
            grid.at = len(page.cards) - 1
            page.onAction(MOVE)
            self.assertTrue(until(lambda: len(page.cards) == count and not page._busy))
        self.assertEqual([item.label for item in grid.items], ["Film %d" % n for n in range(100)])
        grid.at = 99
        page.onAction(MOVE)
        self.assertTrue(until(lambda: page.done and not page._busy))

    def test_a_row_named_by_a_picture_alone_is_still_shown(self):
        page = home.Home.__new__(home.Home)
        page.properties, page.fill_row = {}, lambda index, row: None
        page.show_row(0, {"id": "a", "title": "\U0001F3AC", "wide": False, "cards": []})
        self.assertEqual(page.getProperty("row0"), " ")

    def test_only_shown_texts_lose_their_pictures(self):
        page = home.Home.__new__(home.Home)
        page.properties = {}
        page.setProperty("hero.text", "\U0001F3AC A film")
        page.setProperty("hero.art", "/profile\U0001F3AC/art/1.jpg")
        self.assertEqual((page.getProperty("hero.text"), page.getProperty("hero.art")), ("A film", "/profile\U0001F3AC/art/1.jpg"))

    def test_films_and_series_of_one_addon_are_told_apart_and_a_row_opens_its_own(self):
        raws = [{"addonKey": "a", "addonName": "A", "type": kind, "id": "top", "name": "Popular"} for kind in ("movie", "series")]
        page = CataloguePage(session=Session(Client(catalogues=raws, catalogue=[film(1)])), catalogue=("a", "series", "top"))
        page.onInit()
        self.assertTrue(until(lambda: page.cards and not page._busy))
        self.assertEqual((page.getProperty("first"), page.client.asked[-1][:3]), ("A · Popular (series)", ("catalogue", "a", "series")))

    def test_the_catalogue_and_its_genre_are_chosen_in_the_side_panel(self):
        raws = [{"addonKey": "a", "addonName": "A", "type": "movie", "id": "top", "name": "Popular", "extra": [{"name": "genre", "options": ["Comedy", "Own"]}]},
                {"addonKey": "a", "addonName": "A", "type": "series", "id": "top", "name": "Popular"}]
        page = CataloguePage(session=Session(Client(catalogues=raws, catalogue=[film(1)])))
        page.onInit()
        self.assertTrue(until(lambda: page.cards and not page._busy))
        self.assertEqual((page.getProperty("lead"), page.getProperty("second")), ("Search", "All"))
        page.onClick(22)
        self.assertEqual([one.label for one in page.getControl(90).items], ["All", "Comedy", "Own"])
        press(page, "Own")
        self.assertTrue(until(lambda: page.getProperty("second") == "Own" and page.cards and not page._busy))
        page.onClick(21)
        self.assertEqual([(one.label, one.label2) for one in page.getControl(90).items], [("Popular (movie)", "A"), ("Popular (series)", "A")])
        press(page, "Popular (series)")
        self.assertTrue(until(lambda: page.client.asked[-1][2] == "series" and page.cards))


class PlayingTest(unittest.TestCase):
    def follow(self, conditions, at=10, back=None):
        """Runs `watch` over a film; every step says which conditions hold, and the last one ends the film."""
        steps, ticks = list(conditions), []

        class Player:
            stopped = False

            def isPlayingVideo(self):
                return bool(steps) and not self.stopped

            isPlaying = isPlayingVideo

            def getPlayingFile(self):
                return "film"

            def getTime(self):
                return at

            def getTotalTime(self):
                return at * 10

            def stop(self):
                self.stopped = True

        player, real = Player(), playing.xbmc.getCondVisibility
        playing.xbmc.getCondVisibility = lambda what: bool(steps) and any(one in what for one in steps[0])
        own = Session(None)

        def step(seconds):
            if steps:
                steps.pop(0)
            own.returns += len(steps) == back

        playing.monitor.waitForAbort = step
        report = type("Report", (), {"tick": lambda self, *args: ticks.append(args)})()
        try:
            self.assertTrue(playing.watch(own, player, "film", report, time.time(), {"mode": "direct"}, {}))
        finally:
            playing.xbmc.getCondVisibility = real
            del playing.monitor.waitForAbort
        return player.stopped

    def test_leaving_the_picture_stops_the_film(self):
        self.assertTrue(self.follow([["fullscreenvideo"], ["fullscreenvideo"], ["-"], ["-"], ["-"]]))

    def test_leaving_before_the_first_frame_stops_it_too(self):
        self.assertTrue(self.follow([["-"], ["fullscreenvideo"], ["-"], ["-"], ["-"]], at=0))

    def test_a_picture_left_too_fast_to_be_seen_stops_the_film_too(self):
        self.assertTrue(self.follow([["-"]] * 6, at=0, back=4))
        self.assertFalse(self.follow([["-"]] * 6))

    def test_the_screen_saver_a_blink_and_a_film_not_yet_on_screen_do_not(self):
        self.assertFalse(self.follow([["-"], ["-"], ["-"], ["fullscreenvideo"], ["-"], ["fullscreenvideo"], ["ScreenSaverActive"], ["ScreenSaverActive"], ["ScreenSaverActive"], ["fullscreenvideo"]]))


class SessionTest(unittest.TestCase):
    def test_a_lost_sign_in_waits_while_another_account_signs_in(self):
        own = session.Session(None, None)
        own.handing = True
        own.leave("auth")
        self.assertFalse(own.closing)
        own.leave("profile")
        self.assertEqual((own.closing, own.result), (True, "profile"))

    def test_a_new_film_takes_over_and_one_that_opens_is_left_alone(self):
        real, gate, begun, over = session.play, threading.Event(), [], []

        def play(own, wanted, chosen, start, alive=None):
            begun.append(wanted)
            gate.wait(3)
            gate.clear()
            return wanted == "b"

        session.play = play
        session.xbmc.Player = type("Player", (), {"stop": lambda self: gate.set()})
        try:
            own = session.Session(None, None)
            own.play("a", None, after=over.append)
            self.assertTrue(until(own.opening))
            own.play("ignored", None)
            own.film = "address"
            own.play("b", None, after=over.append)
            self.assertTrue(until(lambda: begun == ["a", "b"]))
            gate.set()
            self.assertTrue(until(lambda: over == [False, True] and not own.busy.locked()))
            own.play("b", None, after=over.append)
            self.assertTrue(until(own.opening))
            own.film = "address"
            own.play("a", None, after=over.append)
            self.assertTrue(until(lambda: over[2:] == [False]))
            gate.set()
            self.assertTrue(until(lambda: over[2:] == [False, False]))
        finally:
            session.play, session.xbmc.Player = real, object


    def test_a_source_that_did_not_start_is_told_and_offers_the_others(self):
        real, told, over = (session.play, session.say), [], []

        def play(*args):
            raise session.Refused()
        session.play, session.say = play, told.append
        try:
            own = session.Session(None, None)
            own.play("a", None, after=over.append, refused=lambda: over.append("others"))
            self.assertTrue(until(lambda: over == ["others", False]))
            self.assertEqual((len(told), own.busy.locked()), (1, False))
        finally:
            session.play, session.say = real


def fail(status):
    raise ApiError(status, "x", "No")


class SourcesTest(unittest.TestCase):
    def test_all_are_asked_at_once_and_a_failure_hides_nothing(self):
        gate = threading.Event()
        search = Search([lambda: [lambda: gate.wait(3) and [1], lambda: [2]], lambda: fail(502)])
        self.assertTrue(until(lambda: search.raws == [2]))
        self.assertFalse(search.done)
        gate.set()
        self.assertTrue(until(lambda: search.done))
        self.assertEqual(search.wait(0), [2, 1])
        self.assertFalse(search.usable)

    def test_nothing_found_and_an_ended_sign_in_are_told(self):
        for parts in ([lambda: fail(502)], [lambda: [1], lambda: fail(401)]):
            search = Search(parts)
            self.assertTrue(until(lambda: search.done))
            with self.assertRaises(ApiError):
                search.wait(0)

    def test_play_waits_for_the_slow_ones_unless_a_good_source_is_here(self):
        def one(fits, key="k"):
            return {"fits": fits, "stableKey": key}
        search = Search([lambda: []])
        self.assertTrue(enough(search, [one(None)], "k"))
        self.assertFalse(enough(search, [one("meets")], None))
        search.at -= 6
        self.assertTrue(enough(search, [one("meets")], None))
        self.assertFalse(enough(search, [one(None), one("unverified")], "other"))

    def test_the_search_begins_with_the_page_and_the_panel_fills_as_answers_come(self):
        gate = threading.Event()
        client = Client(meta={"name": "Name"}, extras={}, film_series={}, positions=[], watched={}, saved_titles=[], source_order="r")
        asked = []

        def parts(*args):
            asked.append(args)
            return [lambda: [SOURCE], lambda: gate.wait(3) and [{**SOURCE, "sourceId": "s2"}]]
        client.answers["source_order"] = "addon"
        client.source_parts = parts
        page = TitlePage(session=Session(client), card=FILM)
        page.onInit()
        self.assertTrue(until(lambda: page.getProperty("state") == "ready"))
        self.assertEqual(asked, [("movie", "tt1", "Name", None)])
        page.onClick(23)
        self.assertTrue(until(lambda: page.getFocusId() == 80))
        self.assertEqual(([one["id"] for one in page.sources], page.getProperty("panelMore")), (["s1"], "1"))
        gate.set()
        self.assertTrue(until(lambda: [one["id"] for one in page.sources] == ["s1", "s2"] and not page.getProperty("panelMore")))
        page.onClick(80)
        page.onClick(21)
        self.assertTrue(until(lambda: page.session.played))
        self.assertEqual(len(asked), 1)

    def test_a_refused_source_opens_the_list_of_the_others(self):
        client = Client(meta={"name": "Name"}, extras={}, film_series={}, positions=[], watched={}, saved_titles=[], source_order="addon")
        client.source_parts = lambda *args: [lambda: [SOURCE]]
        page = TitlePage(session=Session(client), card=FILM)
        page.onInit()
        self.assertTrue(until(lambda: page.getProperty("state") == "ready"))
        page._play_refused()
        self.assertTrue(until(lambda: page.getFocusId() == 80))

    def test_a_star_waits_for_the_one_before(self):
        gate, saved = threading.Event(), []
        client = Client(meta={"name": "Name"}, extras={}, film_series={}, positions=[], watched={}, saved_titles=[], source_order="addon")
        client.source_parts = lambda *args: [lambda: [SOURCE]]
        client.save_title = lambda *args: saved.append(args[-1]) or gate.wait(3)
        page = TitlePage(session=Session(client), card=FILM)
        page.onInit()
        self.assertTrue(until(lambda: page.getProperty("star")))
        page.onClick(24)
        page.onClick(24)
        gate.set()
        self.assertTrue(until(lambda: not page._writing.locked()))
        page.onClick(24)
        self.assertTrue(until(lambda: len(saved) == 2 and not page._writing.locked()))
        self.assertEqual(saved, [True, False])

    def test_a_place_without_a_length_is_worth_going_back_to(self):
        page = TitlePage(session=Session(Client()), card=FILM)
        self.assertEqual([page._resumable({"position": at, "duration": length}) for at, length in ((29, 0), (30, 0), (900, None), (95, 100), (90, 100))],
                         [False, True, True, False, True])

    def test_the_first_source_stays_chosen_when_another_arrives_above_it(self):
        gate = threading.Event()
        client = Client(meta={"name": "Name"}, extras={}, film_series={}, positions=[], watched={}, saved_titles=[], source_order="best")
        earlier = {**SOURCE, "rules": {"best": {"status": "unverified", "rank": [1]}}}
        later = {**SOURCE, "sourceId": "s2", "stableKey": "k2", "rules": {"best": {"status": "breaks", "rank": [0]}}}
        client.source_parts = lambda *args: [lambda: [earlier], lambda: gate.wait(3) and [later]]

        page = TitlePage(session=Session(client), card=FILM)
        page.onInit()
        self.assertTrue(until(lambda: page.getProperty("state") == "ready"))
        page.onClick(23)
        self.assertTrue(until(lambda: page.getFocusId() == 80 and [one["id"] for one in page.sources] == ["s1"]))
        gate.set()
        self.assertTrue(until(lambda: [one["id"] for one in page.sources] == ["s2", "s1"] and not page.getProperty("panelMore")))
        self.assertEqual(page.getControl(80).getSelectedPosition(), 1)
        page.onClick(80)
        page.onClick(21)
        self.assertTrue(until(lambda: page.session.played))
        self.assertEqual(page.session.played[0][1]["id"], "s1")

    def test_source_filters_narrow_and_reorder_the_panel(self):
        local = {**SOURCE, "sourceId": "local", "stableKey": "local", "audioLanguages": ["en"],
                 "behaviorHints": {"videoSize": 1_000_000_000}}
        remote = {**SOURCE, "sourceId": "remote", "stableKey": "remote", "kind": "remote",
                  "addonName": "", "remoteItem": {"libraryId": "lib", "itemId": "m1"}, "audioLanguages": ["en"],
                  "behaviorHints": {"videoSize": 2_000_000_000}}
        addon = {**SOURCE, "sourceId": "addon", "stableKey": "addon", "kind": "remote",
                 "addonName": "Alpha", "audioLanguages": ["cs"], "behaviorHints": {"videoSize": 3_000_000_000}}
        client = Client(meta={"name": "Name"}, extras={}, film_series={}, positions=[], watched={}, saved_titles=[],
                        source_order="best", source_profiles=[{"id": "best", "nameKey": "rules.preset.best"}], sources=[local, remote, addon])
        page = TitlePage(session=Session(client), card=FILM)
        page.onInit()
        self.assertTrue(until(lambda: page.getProperty("state") == "ready"))
        page.onClick(23)
        self.assertTrue(until(lambda: page.getFocusId() == 80 and len(page.sources) == 3),
                        (page.properties, page.sources, fake_kodi.Dialog.said))
        self.assertEqual(page.getProperty("filterSort"), "Best quality")
        self.assertTrue(page.getProperty("filterAddon"))
        page.onClick(81)
        press(page, "Largest first")
        self.assertEqual([one["id"] for one in page.sources], ["addon", "remote", "local"])
        page.onClick(82)
        press(page, "Alpha")
        self.assertEqual([one["id"] for one in page.sources], ["addon"])
        self.assertEqual(page.getProperty("filterCount"), "1 of 3")
        page.onClick(82)
        press(page, "Local files")
        self.assertEqual([one["id"] for one in page.sources], ["local"])
        page.onClick(82)
        press(page, "Alpha")
        self.assertEqual([one["id"] for one in page.sources], ["addon"])


class LibrariesTest(unittest.TestCase):
    OWN = {"path": "", "items": [{"kind": "library", "libraryId": "lib_1", "name": "Films", "path": "lib_1", "fileCount": 5, "enabled": True},
                                 {"kind": "library", "libraryId": "lib_2", "name": "Off", "path": "lib_2", "enabled": False}]}
    SERVERS = [{"id": "r1", "name": "Shows", "provider": "plex", "enabled": True, "order": 1}]

    def test_both_kinds_are_listed_and_one_that_fails_does_not_hide_the_other(self):
        for answers, names in (((self.OWN, self.SERVERS), ["Films", "Shows"]), ((ApiError(500, "x", "No"), self.SERVERS), ["Shows"]), ((self.OWN, ApiError(0, "x", "No")), ["Films"])):
            page = LibrariesPage(session=Session(Client(library=answers[0], remote_libraries=answers[1])))
            page.onInit()
            self.assertTrue(until(lambda: page.getProperty("state") == "ready" and page.getFocusId() == 100))
            self.assertEqual([card["name"] for card in page.cards], names)
        self.assertEqual((page.getProperty("shape"), page.cards[0]["under"], page.cards[0]["count"]), ("tile", "5 files", "5"))

    def test_the_only_library_gets_a_tile_with_its_own_name(self):
        content = {"path": "", "items": [{"kind": "folder", "name": "A", "path": "A", "fileCount": 3, "mosaic": "/mosaic?v=1"}, {"kind": "file", "name": "b.mkv", "path": "b.mkv"}]}
        page = LibrariesPage(session=Session(Client(library=content, libraries=[{"id": "lib_1", "name": "Home films"}], remote_libraries=[])))
        page.onInit()
        self.assertTrue(until(lambda: page.cards))
        card = page.cards[0]
        self.assertEqual((card["name"], card["under"], card["poster"], card["page"], card["library"]), ("Home films", "4 files", "/mosaic?v=1&shape=poster", ("local", ""), "lib_1"))

    def test_the_buttons_narrow_the_libraries(self):
        page = LibrariesPage(session=Session(Client(library=self.OWN, remote_libraries=self.SERVERS)))
        page.onInit()
        self.assertTrue(until(lambda: page.getProperty("state") == "ready"))
        for control, names in ((32, ["Films"]), (33, ["Shows"]), (31, ["Films", "Shows"])):
            page.onClick(control)
            self.assertEqual(([card["name"] for card in page.cards], page.getProperty("picked")), (names, str(control - 31)))

    def test_none_and_a_failure_are_told_apart(self):
        page = LibrariesPage(session=Session(Client(library={"path": "", "items": []}, remote_libraries=[])))
        page.onInit()
        self.assertTrue(until(lambda: page.getProperty("note") == "No library is available" and page.getFocusId() == 31))
        page = LibrariesPage(session=Session(Client(library=ApiError(0, "x", "No"), remote_libraries=ApiError(0, "x", "No"))))
        page.onInit()
        self.assertTrue(until(lambda: page.getProperty("state") == "failed"))
