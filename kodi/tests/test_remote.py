"""Jellyfin, Emby and Plex: the library, the title and one remote play."""

import re
import threading
import unittest
from unittest import mock

from .test_pages import Client, Session, press, until
from . import fake_kodi

from lib.api import ApiError  # noqa: E402
from lib import playing  # noqa: E402
from lib.playback import RemotePlay, Report  # noqa: E402
from lib.remote import RemoteLibraryPage  # noqa: E402
from lib.title import TitlePage  # noqa: E402

MOVE = type("Action", (), {"getId": lambda self: 4})()
PLAY_ID = re.compile(r"^[A-Za-z0-9_-]{8,64}$")


def library(provider="jellyfin", mode="titles", name="Movies"):
    found = {"id": "lib", "name": name, "provider": provider}
    if mode is not None:
        found["browseMode"] = mode
    return found


def item(own, kind, name, **more):
    made = {"id": own, "type": kind, "name": name}
    made.update(more)
    return made


def page_of(found, **more):
    card = {"name": more.pop("name", found.get("name") or ""), "page": ("remote-library", found)}
    if "parent" in more:
        card["parent"] = more["parent"]
    return card


class LibraryTest(unittest.TestCase):
    def open(self, found, answer, **more):
        page = RemoteLibraryPage(session=Session(Client(remote_page=answer)), card=page_of(found, **more))
        page.onInit()
        return page

    def test_cards_of_every_kind_and_an_empty_library(self):
        found = library()
        items = [
            item("m", "movie", "Movie", year=1999, poster="/m"),
            item("s", "series", "Series", year=2010, poster="/s"),
            item("sea", "season", "Season 1", poster="/sea"),
            item("e", "episode", "Pilot", season=1, episode=2, year=2010, poster="/e"),
            item("f", "folder", "Shows", poster="/f"),
            item("x", "music", "Nope"),
            {"type": "movie", "name": "No id"},
        ]
        page = self.open(found, {"items": items})
        self.assertTrue(until(lambda: page.getProperty("state") == "ready" and not page._busy))
        self.assertEqual(page.getProperty("heading"), "Movies")
        self.assertEqual((page.getProperty("lead"), page.getProperty("first")), ("Search", "All"))
        self.assertEqual(page.getFocusId(), 100)
        cards = page.cards
        self.assertEqual([one["id"] for one in cards], ["m", "s", "f"])
        self.assertEqual([one["under"] for one in cards], ["1999", "2010", ""])
        self.assertEqual([one["poster"] for one in cards], ["/m", "/s", "/f"])
        for one, own in zip(cards, ("m", "s")):
            self.assertEqual(one["page"], ("remote", "lib", own))
            self.assertNotIn("parent", one)
        self.assertEqual(cards[2]["page"], ("remote-library", found))
        self.assertIs(cards[2]["page"][1], found)
        self.assertEqual(cards[2]["parent"], "f")
        self.assertEqual([row.label for row in page.getControl(100).items], ["Movie", "Series", "Shows"])

        empty = self.open(found, {"items": []})
        self.assertTrue(until(lambda: empty.getProperty("state") == "ready" and not empty._busy))
        self.assertEqual((empty.getProperty("note"), empty.getFocusId(), empty.cards), ("Nothing to show in this library.", 23, []))

    def test_pages_follow_the_cursor_and_a_failed_page_is_kept(self):
        calls = []

        def answer(own, mode, parent, cursor, kind):
            calls.append((mode, parent, cursor))
            if cursor is None:
                return {"items": [item("t%d" % n, "movie", "T%d" % n, year=2000) for n in range(30)], "cursor": "c2"}
            if len(calls) == 2:
                raise ApiError(502, "x", "Down")
            return {"items": [item("t%d" % n, "movie", "T%d" % n, year=2000) for n in range(30, 34)]}

        page = self.open(library(), answer)
        self.assertTrue(until(lambda: len(page.cards) == 30 and not page._busy))
        self.assertEqual(calls, [("titles", None, None)])
        page.getControl(100).at = 29
        page.onAction(MOVE)
        self.assertTrue(until(lambda: len(calls) == 2 and not page._busy))
        self.assertEqual(len(page.cards), 30)
        self.assertEqual(page.getProperty("state"), "ready")
        page.getControl(100).at = 29
        page.onAction(MOVE)
        self.assertTrue(until(lambda: len(page.cards) == 34 and page.done and not page._busy))
        self.assertEqual(calls[2], ("titles", None, "c2"))

    def test_a_page_that_adds_nothing_new_is_passed_and_a_repeated_cursor_is_the_end(self):
        pages = [{"items": [item("t%d" % n, "movie", "T%d" % n) for n in range(5)], "cursor": "c"},
                 {"items": [item("t0", "movie", "T0"), item("t5", "movie", "T5")], "cursor": "d"},
                 {"items": [item("t5", "movie", "Again")], "cursor": "e"},
                 {"items": [item("t6", "movie", "Behind it")], "cursor": "e"},
                 {"items": [item("t7", "movie", "Too far")]}]
        page = self.open(library(), lambda *args: pages.pop(0))
        self.assertTrue(until(lambda: page.done and not page._busy))
        self.assertEqual([one["id"] for one in page.cards], ["t0", "t1", "t2", "t3", "t4", "t5", "t6"])
        self.assertEqual([one["id"] for one in pages[0]["items"]], ["t7"])

    def test_a_rejected_cursor_restarts_the_listing_without_it(self):
        calls = []

        def answer(own, mode, parent, cursor, kind):
            calls.append(cursor)
            if cursor is None:
                first = calls.count(None) == 1
                return {"items": [item("t%d" % n, "movie", "T%d" % n) for n in range(30)],
                        "cursor": "old" if first else "current"}
            if cursor == "old":
                raise ApiError(409, "library.staleCursor", "Stale")
            return {"items": [item("t%d" % n, "movie", "T%d" % n) for n in range(30, 34)]}

        page = self.open(library(), answer)
        self.assertTrue(until(lambda: len(page.cards) == 30 and not page._busy))
        page.getControl(100).at = 29
        page.onAction(MOVE)
        self.assertTrue(until(lambda: len(page.cards) == 34 and page.done and not page._busy))
        self.assertEqual(calls, [None, "old", None, "current"])

    def test_a_library_opens_as_titles_or_folders_and_a_folder_lists_what_is_in_it(self):
        for found, parent, mode in (
                (library(mode="folders"), None, "folders"), (library(mode=None), None, "titles"),
                (dict(library(mode=None), type="mixed"), None, "folders"),
                (library(provider="plex", mode="folders"), None, "titles"), (library(provider="plex"), "fld", "folders")):
            page = self.open(found, {"items": [item("m", "movie", "Movie")]}, parent=parent, name="Shows")
            self.assertTrue(until(lambda: page.getProperty("state") == "ready"))
            self.assertEqual((page.client.asked[-1], page.getProperty("heading")),
                             (("remote_page", "lib", mode, parent, None, None), "Shows" if parent else found["name"]))

    def test_the_type_is_chosen_in_the_side_panel_and_folders_stay(self):
        items = [item("f", "folder", "Inside"), item("m", "movie", "Movie"), item("s", "series", "Series"), item("e", "episode", "Pilot")]
        page = self.open(library(mode="folders"), {"items": items})
        self.assertTrue(until(lambda: len(page.cards) == 4))
        for words, kind, shown in (("Movies", "movie", ["f", "m"]), ("Series", "series", ["f", "s", "e"]), ("All", None, ["f", "m", "s", "e"])):
            page.onClick(21)
            press(page, words)
            self.assertTrue(until(lambda: [one["id"] for one in page.cards] == shown), words)
            self.assertEqual((page.client.asked[-1][-1], page.getProperty("first")), (kind, words))

    def test_a_folder_borrows_the_posters_of_what_is_inside(self):
        client = Client(remote_page={"items": [item("f", "folder", "Inside"), item("g", "folder", "Own", poster="/g")]},
                        remote_preview={"posters": ["/a", "/b"], "mosaic": "/mosaic?c=2&shape=wide&parent=f"})
        page = RemoteLibraryPage(session=Session(client), card=page_of(dict(library(mode="folders"), mosaic=True)))
        page.onInit()
        self.assertTrue(until(lambda: page.cards and page.cards[0]["poster"]))
        self.assertEqual([one["poster"] for one in page.cards], ["/mosaic?c=2&parent=f&shape=poster", "/g"])
        self.assertEqual([one for one in client.asked if one[0] == "remote_preview"], [("remote_preview", "lib", "f")])

    def test_a_failed_library_can_be_tried_again_and_a_lost_sign_in_leaves(self):
        answers = [ApiError(500, "x", "Down"), {"items": [item("m", "movie", "Movie", year=2001)]}]
        page = self.open(library(mode="folders"), lambda *args: answers.pop(0))
        self.assertTrue(until(lambda: page.getProperty("state") == "failed" and page.getFocusId() == 9))
        page.onClick(9)
        self.assertTrue(until(lambda: page.cards and page.getProperty("first") == "All" and not page._busy))
        self.assertEqual(page.client.asked[-1][1:], ("lib", "folders", None, None, None))

        gone = self.open(library(), ApiError(401, "x", "Out"))
        self.assertTrue(until(lambda: gone.session.left == "auth"))


def movie_item(**more):
    return item("m1", "movie", "Remote Film", year=1999, overview="About the film", poster="/p", fanart="/f",
                durationTicks=90 * 60 * 10_000_000, genres=["Drama"], **more)


def stream(own, item_id, media, **rules):
    made = {"sourceId": own, "kind": "remote", "playable": True, "title": own,
            "remoteItem": {"libraryId": "lib", "itemId": item_id, "mediaSourceId": media, "progressKey": "remote:%s" % item_id}}
    if rules:
        made["rules"] = rules
    return made


class TitleTest(unittest.TestCase):
    def setUp(self):
        fake_kodi.Dialog.said.clear()

    def open(self, card, **answers):
        page = TitlePage(session=Session(Client(**answers)), card=card)
        page.onInit()
        return page

    def ready(self, page):
        self.assertTrue(until(lambda: page.getProperty("state") == "ready" and page.getProperty("star")), page.properties)

    def test_a_film_resumes_the_first_source_and_keeps_its_own_text(self):
        streams = [stream("s1", "m1", "ms1", addon={"status": "breaks", "rank": [9]}),
                   stream("s2", "m1", "ms2", addon={"status": "meets", "rank": [0]})]
        page = self.open({"name": "Card", "poster": "/c", "page": ("remote", "lib", "m1")},
                         remote_item=movie_item(), remote_state={"position": 600, "duration": 6000, "watched": False, "favorite": True},
                         remote_sources=streams, extras={"related": [{"type": "movie", "id": "tt8", "name": "Other"}]})
        self.ready(page)
        self.assertEqual(page.getProperty("name"), "Remote Film")
        self.assertEqual(page.getProperty("about"), "About the film")
        self.assertIn("1 h 30 min", page.getProperty("facts"))
        self.assertEqual((page.getProperty("play"), page.getProperty("starred"), page.getProperty("eyebrow")), ("Resume", "1", "MOVIE"))
        self.assertNotIn(("film_series", "m1"), page.real.asked)
        page.onClick(21)
        self.assertTrue(until(lambda: page.session.played))
        wanted, chosen, start = page.session.played[0]
        self.assertEqual(wanted["target"], ("remote", "lib", "m1"))
        self.assertEqual(chosen["id"], "s1")
        self.assertEqual(chosen["remote"], streams[0]["remoteItem"])
        self.assertEqual(start, 600)
        self.assertIn(("remote_sources", "lib", "m1"), page.real.asked)

    def test_a_watched_film_starts_at_the_beginning_and_a_refusal_reverts(self):
        def save(library_id, item_id, patch):
            if "watched" in patch:
                raise ApiError(500, "x", "No")
            return dict(patch, position=0, duration=0)

        page = self.open({"name": "Card", "page": ("remote", "lib", "m1")}, remote_item=movie_item(),
                         remote_state={"position": 600, "duration": 6000, "watched": True, "favorite": False},
                         remote_sources=[stream("s1", "m1", "ms1")], save_remote_state=save)
        self.ready(page)
        self.assertEqual(page.getProperty("play"), "Play")
        page.onClick(21)
        self.assertTrue(until(lambda: page.session.played))
        self.assertEqual(page.session.played[0][2], 0)
        page.onClick(24)
        self.assertTrue(until(lambda: ("save_remote_state", "lib", "m1", {"favorite": True}) in page.real.asked))
        page.onClick(25)
        self.assertTrue(until(lambda: fake_kodi.Dialog.said == ["Something went wrong (500)"]))
        self.assertEqual(page.getProperty("mark"), "Unwatched")
        self.assertIn(("save_remote_state", "lib", "m1", {"position": 0, "duration": 0, "final": True, "watched": False}), page.real.asked)

    def test_a_series_opened_on_an_episode_or_a_season_and_the_next_one(self):
        episodes = [item("e%d" % number, "episode", "Part %d" % number, season=1, episode=number, premiereDate="2020-01-0%d" % number)
                    for number in (1, 2, 3)]
        episodes.append(item("e9", "episode", "Later", season=2, episode=1, premiereDate="2020-02-01"))
        series = item("show", "series", "Show", overview="About the show", poster="/s", year=2020)
        asked = []

        def remote_item(library_id, item_id):
            if item_id == "show":
                return series
            found = next(one for one in episodes if one["id"] == item_id)
            return dict(found, seriesId="show")

        def remote_state(library_id, item_id):
            asked.append(item_id)
            if item_id == "show":
                return {"favorite": False, "watched": False, "position": 0, "duration": 0}
            return {"position": 0, "duration": 1000, "watched": item_id == "e1", "updatedAt": "2020-01-0%s" % item_id[-1:]}

        def remote_sources(library_id, item_id):
            return [stream("src-" + item_id, item_id, "m-" + item_id)]

        def save(library_id, item_id, patch):
            if "favorite" in patch:
                raise ApiError(500, "x", "No")
            return dict(patch)

        card = {"name": "Part 2", "page": ("remote", "lib", "e2")}
        page = self.open(card, remote_item=remote_item, remote_episodes={"items": episodes}, remote_state=remote_state,
                         remote_sources=remote_sources, save_remote_state=save)
        self.ready(page)
        self.assertTrue(until(lambda: page._rows_done))
        self.assertEqual(page.getProperty("name"), "Show")
        self.assertEqual(page.getProperty("about"), "About the show")
        self.assertEqual(page.getProperty("next"), "S01E02 · Part 2")
        self.assertEqual(set(asked), {"show", "e1", "e2", "e3"})
        self.assertFalse(any(call[0] == "extras" for call in page.real.asked))
        self.assertEqual(page.shown, [])
        page.onClick(21)
        self.assertTrue(until(lambda: page.session.played))
        self.assertEqual(page.session.played[0][0]["target"], ("remote", "lib", "e2"))
        self.assertEqual(page.session.played[0][1]["remote"]["itemId"], "e2")
        page.played(True)
        self.assertTrue(until(lambda: len(page.session.played) == 2))
        self.assertEqual(page.session.played[1][0]["target"], ("remote", "lib", "e3"))
        self.assertEqual(page.session.played[1][1]["remote"]["mediaSourceId"], "m-e3")

        marked = self.open(card, remote_item=remote_item, remote_episodes={"items": episodes}, remote_state=remote_state,
                           remote_sources=remote_sources, save_remote_state=save)
        self.ready(marked)
        marked.onClick(25)
        self.assertTrue(until(lambda: ("save_remote_state", "lib", "e2", {"watched": True}) in marked.real.asked))
        marked.onClick(24)
        self.assertTrue(until(lambda: ("save_remote_state", "lib", "show", {"favorite": True}) in marked.real.asked and fake_kodi.Dialog.said))
        self.assertEqual(marked.getProperty("starred"), "")
        self.assertNotIn(("save_remote_state", "lib", "e2", {"favorite": True}), marked.real.asked)

        def season_item(library_id, item_id):
            if item_id == "show":
                return series
            return item("sea", "season", "Season 1", seriesId="show", season=1)

        season = self.open({"name": "Season 1", "page": ("remote", "lib", "sea")}, remote_item=season_item,
                           remote_episodes={"items": episodes}, remote_state=remote_state, remote_sources=remote_sources)
        self.ready(season)
        self.assertEqual(season.getProperty("next"), "S01E02 · Part 2")

    def test_a_series_opens_where_the_account_is_and_what_ended_counts_as_watched(self):
        episodes = [item("e%d%d" % (season, number), "episode", "Part", season=season, episode=number) for season in (1, 2, 3) for number in (1, 2)]
        done = {"e11": 990, "e31": 990}
        asked = []

        def remote_state(library_id, item_id):
            asked.append(item_id)
            return {"favorite": False, "watched": False, "position": done.get(item_id, 0), "duration": 1000, "updatedAt": "2020"}

        def opened(cards):
            page = self.open({"name": "Show", "page": ("remote", "lib", "show")}, remote_item=item("show", "series", "Show"),
                             remote_episodes={"items": episodes}, remote_state=remote_state, remote_resume=cards)
            self.ready(page)
            return page.getProperty("next")
        self.assertEqual(opened([]), "S01E02 · Part")
        del asked[:]
        done["e32"] = 300
        other = {"kind": "remote", "libraryId": "other", "itemId": "e21"}
        self.assertEqual(opened([other, {"kind": "remote", "libraryId": "lib", "itemId": "e32"}]), "S03E02 · Part")
        self.assertEqual(set(asked), {"show", "e31", "e32"})

    def test_a_failed_earlier_state_does_not_replace_the_episode_under_way(self):
        episodes = [item("e1", "episode", "One", season=1, episode=1),
                    item("e2", "episode", "Two", season=1, episode=2)]

        def remote_state(library_id, item_id):
            if item_id == "e1":
                raise ApiError(503, "x", "Away")
            return {"position": 300, "duration": 1000, "watched": False}

        page = self.open({"name": "Show", "page": ("remote", "lib", "show")},
                         remote_item=item("show", "series", "Show"),
                         remote_episodes={"items": episodes}, remote_state=remote_state,
                         remote_resume=[{"libraryId": "lib", "itemId": "e2", "season": 1, "episode": 2}])
        self.ready(page)
        self.assertEqual(page.getProperty("next"), "S01E02 · Two")

    def test_a_chosen_episode_brings_its_own_sources_and_its_position_is_read_again(self):
        episodes = [item("e%d%d" % (season, number), "episode", "Part", season=season, episode=number) for season in (1, 2) for number in (1, 2)]
        at = {"e12": 0}

        def remote_state(library_id, item_id):
            place = at.get(item_id, 0)
            if isinstance(place, ApiError):
                raise place
            return {"position": 0 if place is True else place, "duration": 1000, "watched": place is True}

        page = self.open({"name": "Show", "page": ("remote", "lib", "show")}, remote_item=item("show", "series", "Show"),
                         remote_episodes={"items": episodes}, remote_state=remote_state, remote_resume={"items": []},
                         remote_sources=lambda library_id, item_id: [stream(name + item_id, item_id, name + item_id) for name in "ab"])
        self.ready(page)
        page.getControl(71).at = 1
        page.onClick(71)
        self.assertEqual((page.getProperty("play"), page.getFocusId(), page.session.played), ("Play", 21, []))
        page.onClick(23)
        self.assertTrue(until(lambda: page.getFocusId() == 80 and len(page.sources) == 2))
        page.getControl(80).at = 1
        wanted = page.sources[1]["id"]
        page.onClick(80)
        page.onClick(21)
        self.assertTrue(until(lambda: page.session.played))
        self.assertEqual((page.session.played[0][0]["target"], page.session.played[0][1]["id"]), (("remote", "lib", "e12"), wanted))
        page.getControl(70).at = 1
        page.setFocusId(70)
        page.work(page._season_changed)
        self.assertTrue(until(lambda: page._season_shown == 2))
        at["e12"] = 300
        page.played()
        self.assertTrue(until(lambda: page.getProperty("play") == "Resume"), page.properties)
        self.assertEqual(page.getProperty("next"), "S01E02 · Part")
        at["e12"] = ApiError(502, "x", "Down")
        page.played()
        self.assertTrue(until(lambda: page._refreshing_turn is None))
        self.assertEqual(page.getProperty("play"), "Resume")
        at["e12"] = True
        page.played()
        self.assertTrue(until(lambda: page.getProperty("next") == "S02E01 · Part"), page.properties)

    def test_a_film_whose_position_cannot_be_read_does_not_open(self):
        def remote_state(library_id, item_id):
            raise ApiError(503, "x", "Away")
        page = self.open({"name": "Movie", "page": ("remote", "lib", "m1")}, remote_item=item("m1", "movie", "Movie"), remote_state=remote_state)
        self.assertTrue(until(lambda: page.getProperty("state") == "failed"))

    def test_states_are_fetched_six_at_a_time_for_the_season_on_screen(self):
        episodes = [item("e%d" % number, "episode", "Part %d" % number, season=1, episode=number) for number in range(1, 9)]
        episodes.append(item("later", "episode", "Later", season=2, episode=1))
        asked, inflight, peak = [], [], [0]
        lock, gate = threading.Lock(), threading.Event()

        def remote_state(library_id, item_id):
            asked.append(item_id)
            if item_id == "show":
                return {"favorite": True, "watched": False, "position": 0, "duration": 0}
            with lock:
                inflight.append(item_id)
                peak[0] = max(peak[0], len(inflight))
                if len(inflight) >= 6:
                    gate.set()
            gate.wait(2)
            with lock:
                inflight.remove(item_id)
            updated = "9" if item_id == "e3" else "1"
            return {"position": 100 if item_id == "e3" else 0, "duration": 1000, "watched": False, "updatedAt": "2020-01-0" + updated}

        page = self.open({"name": "Show", "page": ("remote", "lib", "show")},
                         remote_item=item("show", "series", "Show", poster="/s"), remote_episodes={"items": episodes}, remote_state=remote_state)
        self.ready(page)
        self.assertEqual(peak[0], 6)
        self.assertEqual(page.getProperty("next"), "S01E03 · Part 3")
        self.assertEqual(set(asked), {"show"} | {"e%d" % number for number in range(1, 9)})
        self.assertNotIn("later", asked)
        page.getControl(70).at = 1
        page.setFocusId(70)
        page.onAction(type("Action", (), {"getId": lambda self: 1})())
        self.assertTrue(until(lambda: "later" in asked))
        self.assertLessEqual(peak[0], 6)


class LibraryTitleTest(unittest.TestCase):
    """A title from a library is the catalogue's title, with every source and its own version first."""

    ADDON = {"sourceId": "web", "stableKey": "web", "addonKey": "a", "kind": "remote", "playable": True, "title": "web"}

    def open(self, card, autoplay=False, **answers):
        ready = dict(meta={"name": "Name", "videos": [{"season": 1, "episode": n} for n in (1, 2, 3)]}, watched={"enabled": True, "episodes": []},
                     positions=[], saved_titles=[], source_order="addon", still_watching=0)
        ready.update(answers)
        page = TitlePage(session=Session(Client(**ready)), card=card, autoplay=autoplay)
        page.onInit()
        self.assertTrue(until(lambda: page.getProperty("state") == "ready"), page.properties)
        return page

    def played(self, page, count=1):
        # The page takes the next press only after the start itself has ended.
        self.assertTrue(until(lambda: len(page.session.played) == count and page._starting is None))
        card, chosen, start = page.session.played[-1]
        return card["target"], chosen["id"], start

    def test_a_film_of_a_server_offers_every_source_and_starts_its_own(self):
        local = {**self.ADDON, "sourceId": "file", "stableKey": "f", "kind": "library", "localPath": "a.mkv"}
        asked = []
        page = self.open({"name": "Card", "page": ("remote", "lib", "m1")}, remote_item=movie_item(providerIds={"imdb": "tt9"}),
                         sources=lambda *args: asked.append(args) or [self.ADDON, local, stream("other", "m2", "x"), stream("own", "m1", "ms1")],
                         remote_state={"position": 600, "duration": 6000, "watched": False})
        self.assertEqual((page.kind, page.title_id, page.getProperty("name")), ("movie", "tt9", "Name"))
        self.assertEqual((page.getProperty("play"), page.getProperty("watched")), ("Resume", "10 % watched"))
        self.assertTrue(until(lambda: page.getProperty("count") == "Sources · 4"))
        page.onClick(21)
        self.assertEqual(self.played(page), (("title", "movie", "tt9"), "own", 600))
        self.assertEqual(asked, [("movie", "tt9")])

    def test_the_place_of_the_title_itself_wins_and_so_does_its_source(self):
        page = self.open({"name": "Card", "page": ("remote", "lib", "m1")}, remote_item=movie_item(providerIds={"tmdb": 7}), sources=[stream("own", "m1", "ms1"), self.ADDON],
                         progress={"position": 900, "duration": 6000, "stableKey": "web"}, remote_state={"position": 600, "duration": 6000})
        self.assertEqual(page.title_id, "tmdb:7")
        page.onClick(21)
        self.assertEqual(self.played(page), (("title", "movie", "tmdb:7"), "web", 900))

    def test_a_servers_version_chosen_for_a_title_goes_on_where_that_server_left_it(self):
        states = {"position": 700, "duration": 6000, "watched": False, "mediaSourceId": "ms1"}
        page = self.open({"open": {"type": "movie", "id": "tt9"}, "name": "Card"}, sources=[self.ADDON, stream("own", "m1", "ms1")], remote_state=lambda *own: states)
        page.onClick(23)
        self.assertTrue(until(lambda: len(page.sources) == 2 and page.getFocusId() == 80))
        page.getControl(80).at = [one["id"] for one in page.sources].index("own")
        page.onClick(80)
        page.onClick(21)
        self.assertEqual(self.played(page), (("title", "movie", "tt9"), "own", 700))
        page.client.answers["remote_state"] = ApiError(502, "x", "Down")
        fake_kodi.Dialog.said.clear()
        page.onClick(23)
        self.assertTrue(until(lambda: page.getProperty("panel") and len(page.sources) == 2 and page.getFocusId() == 80 and page._panel_target))
        page.getControl(80).at = [one["id"] for one in page.sources].index("own")
        page.onClick(80)
        page.onClick(21)
        self.assertTrue(until(lambda: fake_kodi.Dialog.said))
        self.assertEqual(len(page.session.played), 1)

    def test_an_episode_of_a_server_opens_its_series_and_the_next_one_stays_there(self):
        items = {"e2": item("e2", "episode", "Two", season=1, episode=2, seriesId="show"), "show": item("show", "series", "Show", providerIds={"imdb": "tt2"})}
        page = self.open({"name": "Two", "page": ("remote", "lib", "e2")}, remote_item=lambda library_id, own: items[own],
                         sources=lambda kind, own: [self.ADDON, stream("s" + own, "e" + own[-1], "m")])
        self.assertEqual((page.title_id, page.getProperty("next")), ("tt2", "S01E02"))
        page.onClick(21)
        self.assertEqual(self.played(page), (("title", "series", "tt2:1:2"), "stt2:1:2", 0))
        page.played(True)
        self.assertEqual(self.played(page, 2), (("title", "series", "tt2:1:3"), "stt2:1:3", 0))

    def test_a_series_opens_on_the_episode_under_way_on_its_server(self):
        under_way = {"libraryId": "lib", "itemId": "e3", "season": 1, "episode": 3, "updatedAt": "2026-02", "identity": {"type": "series", "id": "tt2"}}
        for mine, wanted in (([], "S01E03"), ([{"key": "series:tt2:1:2", "position": 300, "duration": 3000, "updatedAt": "2026-03"}], "S01E02")):
            page = self.open({"name": "Show", "page": ("remote", "lib", "show")}, remote_item=item("show", "series", "Show", providerIds={"imdb": "tt2"}),
                             remote_resume=[under_way], positions=mine)
            self.assertEqual(page.getProperty("next"), wanted)

    def test_a_child_without_the_catalogue_and_a_catalogue_that_is_down_get_the_servers_own_page(self):
        found = dict(remote_item=movie_item(providerIds={"imdb": "tt9"}), remote_state={"position": 0, "duration": 0}, remote_sources=[stream("own", "m1", "ms1")])
        for more in ({"me": {"child": True, "catalogue": False}}, {"meta": ApiError(502, "x", "Down")}):
            page = self.open({"name": "Card", "page": ("remote", "lib", "m1")}, **dict(found, **more))
            self.assertEqual((page.title_id, page.getProperty("name")), ("m1", "Remote Film"))
            page.onClick(21)
            self.assertEqual(self.played(page), (("remote", "lib", "m1"), "own", 0))
        page = self.open({"name": "Card", "page": ("remote", "lib", "m1")}, me={"child": True, "catalogue": True}, **found)
        self.assertEqual(page.title_id, "tt9")

    def test_our_file_opens_its_title_and_starts_by_itself_when_asked(self):
        ours = {**self.ADDON, "sourceId": "file", "stableKey": "f", "kind": "library", "localPath": "Show/2.mkv"}
        page = self.open({"name": "File", "page": ("file", "Show/2.mkv")}, autoplay=True, library_title={"type": "series", "id": "tt2", "videoId": "tt2:1:2"},
                         sources=[{**self.ADDON, "sourceId": "a"}, {**ours, "sourceId": "better", "localPath": "Else/2.mkv"}, ours])
        self.assertEqual(self.played(page), (("title", "series", "tt2:1:2"), "file", 0))

    def test_a_file_nobody_knows_has_the_same_page_and_leads_to_the_next_file(self):
        names = {"a": "b", "b": None}
        page = self.open({"name": "Holiday", "page": ("file", "a")}, library_title={}, progress=lambda key: {"position": 60, "duration": 600} if key == "file:a" else None,
                         library_source=lambda path: {"sourceId": path, "stableKey": path}, save_progress={},
                         library_next=lambda own: {"path": names[own], "title": "Second"} if names[own] else None)
        self.assertEqual((page.getProperty("name"), page.getProperty("play"), page.getProperty("star")), ("Holiday", "Resume", ""))
        page.onClick(21)
        self.assertEqual(self.played(page), (("file", "a"), "a", 60))
        page.played(True)
        self.assertEqual(self.played(page, 2), (("file", "b"), "b", 0))
        self.assertEqual((page.getProperty("name"), page.session.played[1][0]["progressKey"]), ("Second", "file:b"))
        page.played(True)
        self.assertTrue(until(lambda: ("library_next", "b") in page.real.asked))
        # The server has nowhere to keep that such a file was watched, so the page does not offer it.
        self.assertEqual(page.getProperty("mark"), "")


class Told:
    def __init__(self):
        self.calls = []

    def ping(self, playback, paused):
        self.calls.append(("ping", paused))

    def save_progress(self, body):
        self.calls.append(("save", body["position"], body.get("final", False)))

    def stop(self, playback):
        self.calls.append(("stop",))


class PlayTest(unittest.TestCase):
    def test_a_servers_version_of_a_title_saves_under_the_title_and_tells_its_server(self):
        client = Client(play={"id": "p", "url": "/v", "mode": "direct"}, subtitles=[], url="http://x/v")
        client.answers["url"] = lambda path: "http://x" + path
        own = Session(client)
        remote = {"libraryId": "lib", "itemId": "m1", "mediaSourceId": "ms1", "progressKey": "remote:x"}
        card = {"name": "Film", "under": "", "target": ("title", "movie", "tt9"), "progressKey": "movie:tt9", "series": None}
        chosen = {"id": "s", "remote": remote, "local": False, "path": None, "stableKey": "k", "addonKey": None}
        for chosen, saved, told in ((chosen, {"remote": {name: remote[name] for name in ("libraryId", "itemId", "mediaSourceId")}}, 3),
                                    (dict(chosen, remote=None, local=True, path="a.mkv"), {"path": "a.mkv"}, 0)):
            del client.asked[:]

            def watch(session, player, address, report, asked, opened, settings):
                report.tick(asked, 100, 1000, False)
                return True
            with mock.patch.object(playing, "watch", watch), mock.patch.object(playing, "Film", mock.MagicMock()), mock.patch.object(playing, "audio_settings", lambda: {}), \
                    mock.patch.object(playing.xbmcgui, "ListItem", mock.MagicMock()):
                playing.play(own, card, chosen)
            bodies = [call[1] for call in client.asked if call[0] == "save_progress"]
            self.assertTrue(bodies and all(dict(one, **saved) == one and one["key"] == "movie:tt9" for one in bodies), bodies)
            self.assertEqual([call[0] for call in client.asked].count("remote_playing"), told)
            self.assertFalse(any(call[0] == "save_remote_state" for call in client.asked))


class ReportTest(unittest.TestCase):
    def test_a_catalogue_film_sends_what_it_sent_before(self):
        told = Told()
        report = Report(told, "p", {"key": "movie:tt1"}, start=1200)
        report.tick(0, 0, 6000, False)
        report.finish()
        self.assertEqual(told.calls, [("stop",)])

        told = Told()
        report = Report(told, "p", {"key": "movie:tt1"}, start=1200)
        for now in range(0, 32):
            report.tick(now, 1200 + now, 6000, False)
        self.assertEqual([call for call in told.calls if call[0] == "save"], [("save", 1210, False), ("save", 1220, False), ("save", 1230, False)])
        self.assertEqual(told.calls.count(("ping", False)), 1)

        class Broken(Told):
            def save_progress(self, body):
                raise RuntimeError()

        told = Broken()
        report = Report(told, "p", {"key": "movie:tt1"})
        report.tick(0, 10, 6000, False)
        with self.assertRaises(RuntimeError):
            report.finish()
        self.assertEqual(told.calls[-1], ("stop",))

    def test_a_remote_play_from_start_to_stop_never_saves_a_zero(self):
        saved, playing = [], []

        class Client:
            def save_remote_state(self, library_id, item_id, patch):
                saved.append((library_id, item_id, patch))

            def remote_playing(self, library_id, item_id, report):
                playing.append((library_id, item_id, report))

            def ping(self, playback, paused):
                return None

            def stop(self, playback):
                return None

        client = Client()
        play = RemotePlay("lib", "it", "ms", 1200)
        report = Report(client, "p", {"title": "Film"}, start=1200, play=play)
        for now in range(0, 20):
            report.tick(now, 0, 6000, False)
        report.finish()
        self.assertEqual(saved, [])
        self.assertEqual([one[2]["event"] for one in playing], ["start", "stop"])
        self.assertTrue(all(one[2]["position"] == 1200 for one in playing))

        saved[:], playing[:] = [], []
        play = RemotePlay("lib", "it", "ms", 100)
        report = Report(client, "p", {"title": "Film"}, start=100, play=play)
        for now in range(0, 36):
            report.tick(now, 100 + now, 6000, False)
        report.tick(36, 136, 6000, True)
        for now in range(37, 60):
            report.tick(now, 136, 6000, True)
        report.finish()
        self.assertEqual([patch["position"] for _, _, patch in saved], [110.0, 120.0, 130.0, 136.0, 136.0])
        self.assertEqual([patch.get("final", False) for _, _, patch in saved], [False, False, False, False, True])
        self.assertTrue(all(patch["duration"] == 6000.0 and patch["mediaSourceId"] == "ms" and "key" not in patch for _, _, patch in saved))
        self.assertEqual(saved[-1][2]["final"], True)
        events = [body["event"] for _, _, body in playing]
        self.assertEqual(events, ["start", "progress", "progress", "progress", "progress", "progress", "stop"])
        self.assertEqual([body["position"] for _, _, body in playing], [100, 110, 120, 130, 136, 136, 136])
        self.assertEqual([body["paused"] for _, _, body in playing], [False, False, False, False, True, True, True])
        self.assertTrue(all(body["mediaSourceId"] == "ms" and body["playId"] == play.play_id and PLAY_ID.match(body["playId"]) for _, _, body in playing))
        report.finish()
        self.assertEqual([body["event"] for _, _, body in playing].count("stop"), 1)

    def test_a_failed_report_does_not_disturb_the_film(self):
        class Client:
            def __init__(self, error):
                self.error, self.stops, self.lost_saves = error, 0, []

            def save_remote_state(self, library_id, item_id, patch):
                self.lost_saves.append(patch)

            def remote_playing(self, library_id, item_id, report):
                raise self.error

            def ping(self, playback, paused):
                return None

            def stop(self, playback):
                self.stops += 1

        for error in (ApiError(401, "x", "no"), RuntimeError("no")):
            client = Client(error)
            report = Report(client, "p", {"title": "Film"}, start=50, play=RemotePlay("lib", "it", "ms", 50))
            report.play.open(client, 0, True)
            report.tick(0, 50, 6000, False)
            report.tick(10, 60, 6000, False)
            report.finish()
            self.assertFalse(report.lost)
            self.assertEqual(client.stops, 1)
            self.assertTrue(client.lost_saves)
            self.assertEqual(client.lost_saves[-1]["final"], True)
