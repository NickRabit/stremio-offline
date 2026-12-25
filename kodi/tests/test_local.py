import threading
import time
import unittest
from unittest import mock

from .test_pages import Client, Session, until

from lib import local as local_module
from lib import local_model
from lib.api import ApiError
from lib.local import LocalPage


MOVE = type("Action", (), {"getId": lambda self: 4})()
KEYS = {"name", "under", "poster", "wide", "position", "duration", "percent", "open", "page", "target",
        "progressKey", "series", "addonKey", "stableKey"}


def file(path, **over):
    raw = {
        "kind": "file", "path": path, "label": path.rsplit("/", 1)[-1], "season": None, "episode": None,
        "match": "unmatched", "poster": "/" + path, "wide": "/wide/" + path,
    }
    raw.update(over)
    return raw


def folder(path, name, **over):
    raw = {"kind": "folder", "path": path, "name": name, "match": "unmatched", "poster": "/" + path}
    raw.update(over)
    return raw


def group(path="Films", **over):
    raw = {"kind": "series", "path": path, "seriesId": 7, "name": "Saga", "filmCount": 3,
           "posters": ["/one", "/two"]}
    raw.update(over)
    return raw


def page(client, name="Films", path="Films", group_id=None):
    card = {"name": name, "page": ("local", path)}
    if group_id is not None:
        card["group"] = group_id
    return LocalPage(session=Session(client), card=card)


class LocalModelTest(unittest.TestCase):
    def test_folder_file_and_group_cards_have_the_shared_shape(self):
        film = folder("Films/Heat", "Heat folder", match="matched", type="movie", id="tt1",
                      catalogName="Heat", year="1995", poster="/heat.jpg")
        made = local_model.card(film)
        self.assertTrue(KEYS <= set(made))
        self.assertEqual((made["name"], made["under"], made["poster"], made["wide"]), ("Heat", "1995", "/heat.jpg", "/heat.jpg"))
        self.assertEqual(made["open"], {"type": "movie", "id": "tt1"})
        self.assertIsNone(made["page"])
        self.assertIsNone(made["target"])
        self.assertIsNone(made["progressKey"])
        self.assertEqual(local_model.card(film, title={"type": "movie", "id": "tt1", "name": "Bound"})["name"], "Bound")

        playing = file("Films/Film.MKV", label="Film.MKV", season=1, episode=2,
                       progress={"position": 470, "duration": 500}, poster="/film.jpg")
        made = local_model.card(playing)
        self.assertTrue(KEYS <= set(made))
        self.assertEqual((made["name"], made["under"], made["percent"], made["watched"]), ("Film", "S01E02", 94, True))
        self.assertEqual((made["position"], made["duration"]), (470, 500))
        self.assertEqual(made["target"], ("file", "Films/Film.MKV"))
        self.assertEqual(made["progressKey"], "file:Films/Film.MKV")
        self.assertEqual((made["series"], made["addonKey"], made["stableKey"]), (None, None, None))

        mosaic = local_model.card(folder("Films/Collection", "Collection", mosaic="/mosaic", poster="/fallback"))
        self.assertEqual((mosaic["poster"], mosaic["wide"], mosaic["page"]), ("/mosaic", "/mosaic", ("local", "Films/Collection")))

        films = local_model.card(group(), "%d films")
        self.assertTrue(KEYS <= set(films))
        self.assertEqual((films["name"], films["under"], films["poster"]), ("Saga", "3 films", "/one"))
        self.assertEqual((films["page"], films["group"]), (("local", "Films"), 7))
        self.assertIsNone(films["target"])

    def test_folder_file_and_group_actions_follow_the_binding(self):
        bound_series = folder("Shows/Dark/S01", "Season 1", match="matched", type="series", id="tt2")
        self.assertEqual(local_model.card(bound_series, nested=True)["page"], ("local", "Shows/Dark/S01"))
        self.assertIsNone(local_model.card(bound_series, nested=True)["open"])

        bound_movie = file("Films/Heat/Heat.mkv", match="matched", titleType="movie", catalogName="Heat")
        made = local_model.card(bound_movie, title={"type": "movie", "id": "tt1", "name": "Heat"})
        self.assertEqual(made["open"], {"type": "movie", "id": "tt1"})
        self.assertIsNone(made["target"])
        self.assertEqual(made["name"], "Heat")

        bound_episode = file("Shows/Dark/E01.mkv", match="matched", titleType="series", catalogName="Pilot", season=1, episode=1)
        made = local_model.card(bound_episode)
        self.assertEqual(made["name"], "Pilot")
        self.assertIsNone(made["open"])
        self.assertEqual(made["target"], ("file", "Shows/Dark/E01.mkv"))
        self.assertEqual(made["progressKey"], "file:Shows/Dark/E01.mkv")

    def test_missing_and_odd_values_are_safe(self):
        for bad in (None, {}, [], {"kind": "unknown", "path": "x"}, {"kind": "folder"},
                    {"kind": "file", "path": False}, {"kind": "series", "path": "x", "seriesId": True}):
            self.assertIsNone(local_model.card(bad), bad)
        made = local_model.card({"kind": "file", "path": "x", "label": "x.mp4", "season": True, "episode": 2,
                                 "year": 2020, "progress": {"position": float("nan"), "duration": True}})
        self.assertEqual((made["name"], made["under"], made["position"], made["duration"], made["percent"], made["watched"]),
                         ("x", "2020", 0, 0, 0, False))
        made = local_model.card({"kind": "file", "path": "x", "name": "Title.mkv",
                                 "progress": {"position": 100, "duration": 100}})
        self.assertEqual((made["name"], made["percent"], made["watched"]), ("Title", 100, True))
        made = local_model.card({"kind": "series", "path": "x", "seriesId": 1, "name": 4, "filmCount": "many", "posters": "bad"},
                                "%d films")
        self.assertEqual((made["name"], made["under"], made["poster"]), ("", "0 films", None))
        self.assertEqual(local_model.cards(None), [])
        self.assertEqual(len(local_model.cards([None, file("x/a.mkv")])), 1)


class LocalPageTest(unittest.TestCase):
    def test_pages_load_at_the_end_of_the_grid_and_refresh_starts_over(self):
        items = {0: [file("Films/%02d.mkv" % n) for n in range(60)],
                 60: [file("Films/%02d.mkv" % n) for n in range(60, 120)],
                 120: [file("Films/%02d.mkv" % n) for n in range(120, 140)]}
        client = Client(library=lambda path, skip, series: {"path": path, "items": items[skip], "total": 140, "pending": False})
        own = page(client)
        own.onInit()
        self.assertTrue(until(lambda: own.getProperty("state") == "ready" and len(own.cards) == 60))
        self.assertEqual((own.getProperty("heading"), own.getProperty("first"), own.getFocusId()), ("Films", "Refresh", 100))
        self.assertEqual(client.asked, [("library", "Films", 0, None)])

        own.getControl(100).at = 32
        own.onAction(MOVE)
        time.sleep(0.05)
        self.assertEqual(len(client.asked), 1)
        own.getControl(100).at = 33
        own.onAction(MOVE)
        self.assertTrue(until(lambda: len(own.cards) == 120 and not own._busy))
        self.assertEqual(client.asked[-1], ("library", "Films", 60, None))

        own.getControl(100).at = 119
        own.onAction(MOVE)
        self.assertTrue(until(lambda: len(own.cards) == 140 and not own._busy))
        self.assertEqual(client.asked[-1], ("library", "Films", 120, None))
        self.assertTrue(own.done)
        own.getControl(100).at = 139
        own.onAction(MOVE)
        time.sleep(0.05)
        self.assertEqual(len(client.asked), 3)

        own.onClick(21)
        self.assertTrue(until(lambda: own.getProperty("state") == "ready" and len(own.cards) == 60))
        self.assertEqual(client.asked[-1], ("library", "Films", 0, None))
        self.assertEqual(own.getFocusId(), 100)

    def test_a_failed_later_page_is_retried_on_the_next_move(self):
        attempts = {"more": 0}

        def library(path, skip, series):
            if skip == 60:
                attempts["more"] += 1
                if attempts["more"] == 1:
                    return ApiError(502, "x", "Down")
                return {"path": path, "items": [file("Films/more.mkv")], "total": 61, "pending": False}
            return {"path": path, "items": [file("Films/%02d.mkv" % n) for n in range(60)], "total": 61, "pending": False}

        own = page(Client(library=library))
        own.onInit()
        self.assertTrue(until(lambda: len(own.cards) == 60 and not own._busy))
        own.getControl(100).at = 59
        own.onAction(MOVE)
        self.assertTrue(until(lambda: attempts["more"] == 1 and not own._busy))
        self.assertEqual((len(own.cards), own.getProperty("state")), (60, "ready"))
        own.onAction(MOVE)
        self.assertTrue(until(lambda: len(own.cards) == 61 and not own._busy))
        self.assertEqual(attempts["more"], 2)
        self.assertTrue(own.done)

    def test_empty_unreachable_and_a_first_failure_are_told_apart(self):
        for answer, note in (
                ({"path": "Films", "items": [], "total": 0, "pending": False}, "The library is empty"),
                ({"path": "Films", "items": [], "total": 0, "pending": False, "unreachable": True},
                 "The library is not available now")):
            own = page(Client(library=answer))
            own.onInit()
            self.assertTrue(until(lambda: own.getProperty("state") == "ready"))
            self.assertEqual((own.getProperty("note"), own.getFocusId()), (note, 21))

        answers = [ApiError(502, "x", "Down"), {"path": "Films", "items": [file("Films/a.mkv")], "total": 1, "pending": False}]
        client = Client(library=lambda *args: answers.pop(0))
        own = page(client)
        own.onInit()
        self.assertTrue(until(lambda: own.getProperty("state") == "failed" and own.getFocusId() == 9))
        self.assertEqual(own.getProperty("note"), "")
        own.onClick(9)
        self.assertTrue(until(lambda: own.getProperty("state") == "ready" and len(own.cards) == 1 and own.getFocusId() == 100))
        self.assertEqual(len(client.asked), 2)

    def test_bound_folders_open_titles_seasons_stay_folders_and_files_play(self):
        rows = [
            folder("Films/Heat", "Heat folder", match="matched", titleType="movie", year="1995"),
            folder("Shows/Dark", "Dark", match="matched", titleType="series", year="2017"),
            folder("Shows/Dark/S01", "Season 1", match="matched", titleType="series"),
            folder("Other", "Other"),
            folder("Collection", "Collection", mosaic="/mosaic", posters=["/a", "/b"]),
            file("Films/Heat/Heat.mkv", match="matched", titleType="movie"),
            file("Shows/Dark/S01/E01.mkv", match="matched", titleType="series", catalogName="Pilot", season=1, episode=1),
            file("Other/Loose.mkv", label="Loose.MKV"),
        ]
        titles = {
            "Films/Heat": {"type": "movie", "id": "tt1", "name": "Heat"},
            "Shows/Dark": {"type": "series", "id": "tt2", "name": "Dark"},
            "Shows/Dark/S01": {"type": "series", "id": "tt2", "name": "Dark"},
            "Films/Heat/Heat.mkv": {"type": "movie", "id": "tt1", "name": "Heat"},
        }
        client = Client(library={"path": "Films", "items": rows, "total": len(rows), "pending": False},
                        library_title=lambda path: titles.get(path, {}))
        own = page(client)
        own.onInit()
        self.assertTrue(until(lambda: own.getProperty("state") == "ready" and len(own.cards) == len(rows)))
        cards = own.cards
        self.assertEqual(cards[0]["open"], {"type": "movie", "id": "tt1"})
        self.assertEqual((cards[0]["name"], cards[0]["under"]), ("Heat", "1995"))
        self.assertEqual(cards[1]["open"], {"type": "series", "id": "tt2"})
        self.assertEqual(cards[2]["page"], ("local", "Shows/Dark/S01"))
        self.assertIsNone(cards[2]["open"])
        self.assertEqual(cards[3]["page"], ("local", "Other"))
        self.assertEqual((cards[4]["page"], cards[4]["poster"]), (("local", "Collection"), "/mosaic"))
        self.assertEqual(cards[5]["open"], {"type": "movie", "id": "tt1"})
        self.assertIsNone(cards[5]["target"])
        self.assertEqual((cards[6]["name"], cards[6]["under"], cards[6]["target"]),
                         ("Pilot", "S01E01", ("file", "Shows/Dark/S01/E01.mkv")))
        self.assertEqual((cards[7]["name"], cards[7]["target"], cards[7]["progressKey"]),
                         ("Loose", ("file", "Other/Loose.mkv"), "file:Other/Loose.mkv"))
        looked = {call[1] for call in client.asked if call[0] == "library_title"}
        self.assertEqual(looked, {"Films/Heat", "Shows/Dark", "Shows", "Shows/Dark/S01", "Films/Heat/Heat.mkv"})

        shown = []
        own.session.show = lambda kind, xml, **about: shown.append((kind, xml, about))
        own.in_row = 4
        own.getControl(100).at = 0
        own.onClick(100)
        self.assertEqual((own.in_row, shown[-1][1], shown[-1][2]["card"]["open"]),
                         (0, "stremio-title.xml", {"type": "movie", "id": "tt1"}))
        own.getControl(100).at = 2
        own.onClick(100)
        self.assertEqual((shown[-1][1], shown[-1][2]["card"]["page"]), ("stremio-browse.xml", ("local", "Shows/Dark/S01")))
        own.getControl(100).at = 5
        own.onClick(100)
        self.assertEqual(shown[-1][1], "stremio-title.xml")
        own.getControl(100).at = 6
        own.onClick(100)
        self.assertEqual(len(own.session.played), 1)
        self.assertEqual(own.session.played[0][0]["progressKey"], "file:Shows/Dark/S01/E01.mkv")
        self.assertEqual(own._playing_path, "Shows/Dark/S01/E01.mkv")

    def test_a_group_opens_in_the_folder_on_screen(self):
        row = {"kind": "series", "path": "series:7", "seriesId": 7, "name": "Saga", "filmCount": 3, "posters": []}
        own = LocalPage(session=Session(Client(library={"items": [row], "total": 1})), card={"name": "Films", "page": ("local", "Films")})
        own.onInit()
        self.assertTrue(until(lambda: own.cards and not own._busy))
        self.assertEqual((own.cards[0]["page"], own.cards[0]["group"]), (("local", "Films"), 7))

    def test_a_group_opens_the_same_folder_with_its_series(self):
        client = Client(library={"path": "Films", "items": [group()], "total": 1, "pending": False})
        own = page(client)
        own.onInit()
        self.assertTrue(until(lambda: len(own.cards) == 1 and not own._busy))
        self.assertEqual((own.cards[0]["under"], own.cards[0]["group"]), ("3 films", 7))
        shown = []
        own.session.show = lambda kind, xml, **about: shown.append((kind, xml, about))
        own.getControl(100).at = 0
        own.onClick(100)
        self.assertEqual((shown[0][1], shown[0][2]["card"]["page"], shown[0][2]["card"]["group"]),
                         ("stremio-browse.xml", ("local", "Films"), 7))

        calls = []
        grouped = Client(library=lambda path, skip, series: calls.append((path, skip, series)) or
                         {"path": path, "items": [file("Films/One.mkv"), file("Films/Two.mkv")], "total": 2, "pending": False})
        child = page(grouped, name="Saga", path="Films", group_id=7)
        child.onInit()
        self.assertTrue(until(lambda: len(child.cards) == 2 and not child._busy))
        self.assertEqual(calls, [("Films", 0, 7)])
        self.assertEqual(child.getProperty("heading"), "Saga")

    def test_pending_rows_are_asked_once_and_refilled_on_the_same_path(self):
        first = [file("Films/A.mkv"), file("Films/B.mkv"), file("Films/C.mkv")]
        second = [file("Films/B.mkv", progress={"position": 50, "duration": 100}), file("Films/A.mkv"), file("Films/C.mkv")]
        gate, calls = threading.Event(), []

        def library(path, skip, series):
            calls.append((path, skip, series))
            if len(calls) == 1:
                return {"path": path, "items": first, "total": 3, "pending": True}
            return {"path": path, "items": second, "total": 3, "pending": True}

        own = page(Client(library=library))
        with mock.patch.object(local_module.monitor, "waitForAbort", side_effect=lambda seconds: gate.wait(3) and False):
            own.onInit()
            self.assertTrue(until(lambda: own.getProperty("state") == "ready" and len(own.cards) == 3))
            own.getControl(100).at = 1
            gate.set()
            self.assertTrue(until(lambda: [card["name"] for card in own.cards] == ["B", "A", "C"]))
            time.sleep(0.05)
        self.assertEqual((own.getControl(100).at, own.cards[0]["percent"]), (0, 50))
        self.assertEqual(calls, [("Films", 0, None), ("Films", 0, None)])

    def test_pending_is_not_asked_after_a_second_page(self):
        first = [file("Films/%02d.mkv" % n) for n in range(60)]
        second = [file("Films/%02d.mkv" % n) for n in range(60, 120)]
        gate, calls = threading.Event(), []

        def library(path, skip, series):
            calls.append((path, skip, series))
            return {"path": path, "items": first if skip == 0 else second, "total": 120, "pending": skip == 0}

        own = page(Client(library=library))
        with mock.patch.object(local_module.monitor, "waitForAbort", side_effect=lambda seconds: gate.wait(3) and False):
            own.onInit()
            self.assertTrue(until(lambda: len(own.cards) == 60 and not own._busy))
            own.getControl(100).at = 59
            own.onAction(MOVE)
            self.assertTrue(until(lambda: len(own.cards) == 120 and not own._busy))
            gate.set()
            time.sleep(0.1)
        self.assertEqual(calls, [("Films", 0, None), ("Films", 60, None)])

    def test_a_late_pending_answer_after_close_changes_nothing(self):
        first = [file("Films/A.mkv")]
        changed = [file("Films/Changed.mkv", progress={"position": 50, "duration": 100})]
        gate, calls = threading.Event(), []

        def library(path, skip, series):
            calls.append((path, skip, series))
            if len(calls) == 1:
                return {"path": path, "items": first, "total": 1, "pending": True}
            gate.wait(3)
            return {"path": path, "items": changed, "total": 1, "pending": False}

        own = page(Client(library=library))
        with mock.patch.object(local_module.monitor, "waitForAbort", return_value=False):
            own.onInit()
            self.assertTrue(until(lambda: len(calls) == 2))
            before = [dict(card) for card in own.cards]
            own.close()
            gate.set()
            time.sleep(0.1)
        self.assertEqual(own.cards, before)
        self.assertEqual(own.getProperty("heading"), "Films")

    def test_after_a_file_only_shown_pages_refresh_and_selection_stays(self):
        rows = {skip: [file("Films/%03d.mkv" % n) for n in range(skip, min(skip + 60, 120))] for skip in (0, 60)}
        refreshed, calls = {"on": False}, []

        def library(path, skip, series):
            calls.append((path, skip, series))
            made = []
            for raw in rows[skip]:
                made.append(dict(raw))
            if refreshed["on"]:
                for raw in made:
                    if raw["path"] == "Films/065.mkv":
                        raw["progress"] = {"position": 50, "duration": 100}
            return {"path": path, "items": made, "total": 120, "pending": False}

        own = page(Client(library=library))
        own.onInit()
        self.assertTrue(until(lambda: len(own.cards) == 60 and not own._busy))
        own.getControl(100).at = 59
        own.onAction(MOVE)
        self.assertTrue(until(lambda: len(own.cards) == 120 and not own._busy))
        own.getControl(100).at = 65
        own.onClick(100)
        refreshed["on"] = True
        own.played(False)
        self.assertTrue(until(lambda: own.cards[65]["percent"] == 50))
        self.assertEqual((own.getControl(100).at, own.getFocusId()), (65, 100))
        self.assertEqual(calls, [("Films", 0, None), ("Films", 60, None), ("Films", 0, None), ("Films", 60, None)])

    def test_three_files_follow_and_the_folder_ends(self):
        files = [file("Films/A.mkv", label="Alpha"), file("Films/B.mkv", label="Beta"), file("Films/C.mkv", label="Gamma")]
        following = {"s:Films/A.mkv": {"path": "Films/B.mkv", "title": "Beta"},
                     "s:Films/B.mkv": {"path": "Films/C.mkv", "title": "Gamma"}}
        progress = {"file:Films/B.mkv": {"position": 60, "duration": 600}}
        client = Client(
            library={"path": "Films", "items": files, "total": 3, "pending": False},
            library_source=lambda path: {"sourceId": "s:" + path},
            library_next=lambda source_id: following.get(source_id),
            progress=lambda key: progress.get(key),
            still_watching=lambda: 0,
        )
        own = page(client)
        own.onInit()
        self.assertTrue(until(lambda: len(own.cards) == 3 and not own._busy))
        own.in_row = 4
        own.getControl(100).at = 0
        own.onClick(100)
        self.assertEqual((own.in_row, own.session.played[0][0]["progressKey"]), (0, "file:Films/A.mkv"))

        own.played(True)
        self.assertTrue(until(lambda: len(own.session.played) == 2))
        self.assertEqual((own.session.played[1][0]["progressKey"], own.session.played[1][2]), ("file:Films/B.mkv", 60))
        own.played(True)
        self.assertTrue(until(lambda: len(own.session.played) == 3))
        self.assertEqual((own.session.played[2][0]["progressKey"], own.session.played[2][2]), ("file:Films/C.mkv", 0))
        own.played(True)
        self.assertTrue(until(lambda: sum(call[0] == "library_next" for call in client.asked) == 3))
        time.sleep(0.1)
        self.assertEqual([entry[0]["progressKey"] for entry in own.session.played],
                         ["file:Films/A.mkv", "file:Films/B.mkv", "file:Films/C.mkv"])

    def test_a_stopped_file_starts_nothing(self):
        client = Client(
            library={"path": "Films", "items": [file("Films/A.mkv"), file("Films/B.mkv")], "total": 2, "pending": False},
            library_source={"sourceId": "s"}, library_next={"path": "Films/B.mkv", "title": "B"}, progress={},
        )
        own = page(client)
        own.onInit()
        self.assertTrue(until(lambda: len(own.cards) == 2 and not own._busy))
        own.getControl(100).at = 0
        own.onClick(100)
        client.asked.clear()
        own.played(False)
        self.assertTrue(until(lambda: sum(call[0] == "library" for call in client.asked) == 1))
        time.sleep(0.1)
        self.assertEqual([call[0] for call in client.asked], ["library"])
        self.assertEqual(len(own.session.played), 1)


if __name__ == "__main__":
    unittest.main()
