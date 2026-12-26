"""The global search page against a made-up server."""

import sys
import tempfile
import threading
import time
import types
import unittest
import xml.dom.minidom
from pathlib import Path
from unittest import mock

import build  # noqa: E402
from . import fake_kodi

fake_kodi.install()

from lib.api import ApiError  # noqa: E402
from lib.local import LocalPage  # noqa: E402
from lib.remote import RemoteLibraryPage  # noqa: E402
from lib.search import SearchPage  # noqa: E402
from lib.sections import SEARCH, page_of  # noqa: E402
from lib.title import TitlePage  # noqa: E402
from .test_pages import Client, Session as BaseSession, press, until  # noqa: E402

FIELD, RESET, STRIP, UNIDENTIFIED, REMOVE_RECENT = 21, 22, 23, 24, 25
ALL_SOURCE, CATALOG_SOURCE, LIBRARY_SOURCE = 31, 32, 33
KIND, SCOPE, LIBRARY_CHIP = 34, 35, 36
RECENT, PEOPLE, LIST, RETRY = 38, 75, 100, 9
MOVE = type("Action", (), {"getId": lambda self: 4})()
MENU = type("Action", (), {"getId": lambda self: 117})()
BACK = type("Action", (), {"getId": lambda self: 92})()


class Session(BaseSession):
    def __init__(self, client, account=None):
        super().__init__(client)
        self.account = account if isinstance(account, dict) else {}
        self.limits = {}
        self.shows = []

    def show(self, page, xml, **about):
        self.shows.append((page, xml, about))
        return None


class CommitGate:
    def __init__(self):
        self.real = threading.RLock()
        self.armed = False
        self.waiting = threading.Event()
        self.release = threading.Event()

    def __enter__(self):
        if self.armed and threading.current_thread() is not threading.main_thread():
            self.armed = False
            self.waiting.set()
            self.release.wait(3)
        self.real.acquire()
        return self

    def __exit__(self, kind, value, trace):
        self.real.release()


def cluster(key, *members, **more):
    raw = {
        "key": key, "kind": "movie", "title": key.capitalize(), "memberKeys": list(members) or [key],
        "primaryMemberKey": members[0] if members else key, "memberCount": 1, "poster": "/" + key,
        "sourceLabels": ["Catalog"],
    }
    raw.update(more)
    return raw


def source(key="catalog", state="ready", **more):
    raw = {"id": key, "sourceClass": "catalog", "label": "Catalog", "state": state, "retryable": False}
    raw.update(more)
    return raw


def snapshot(revision=1, clusters=(), state="complete", sources=None, unidentified=None, aliases=None, limit=False):
    return {
        "revision": revision, "state": state,
        "sources": [source()] if sources is None else sources,
        "clusters": list(clusters), "unidentified": list(unidentified or []),
        "aliases": list(aliases or []), "limitReached": limit,
    }


class SearchPageTest(unittest.TestCase):
    def setUp(self):
        fake_kodi.Dialog.answers[:] = []
        fake_kodi.Dialog.said[:] = []
        self.pages = []
        self.gate = threading.Event()
        self.poll = {"changed": False, "revision": 1, "snapshot": None}
        self.wait_patch = mock.patch.object(SearchPage, "_wait", lambda page, seconds: None)
        self.wait_patch.start()

    def tearDown(self):
        for page in self.pages:
            page.close()
        self.gate.set()
        self.wait_patch.stop()
        time.sleep(0.02)

    def blocked_poll(self, *args):
        if self.gate.wait(3):
            self.gate.clear()
        return dict(self.poll)

    def make(self, query=None, preset=None, inside=False, account=None, **answers):
        ready = {
            "search_state": {"saveHistory": True, "recent": []},
            "searchable": [],
            "global_search_poll": self.blocked_poll,
            "global_search_end": None,
        }
        ready.update(answers)
        client = Client(**ready)
        session = Session(client, account)
        page = SearchPage(session=session, query=query, preset=preset, inside=inside)
        self.pages.append(page)
        page.onInit()
        return page

    def test_constructor_query_searches_at_once_without_a_keyboard(self):
        calls = []
        page = self.make(query="matrix", global_search_start=lambda body: (
            calls.append(body) or {"id": "gs", "snapshot": snapshot(1, [cluster("one", "m1")])}
        ))
        self.assertTrue(until(lambda: page.cards))
        self.assertEqual((page.committed, page.getProperty("field"), page.getFocusId()), ("matrix", "matrix", FIELD))
        self.assertEqual(calls[0]["query"], "matrix")
        self.assertEqual(calls[0]["generation"], 1)
        self.assertEqual(fake_kodi.Dialog.answers, [])
        self.assertEqual(page.cards[0]["name"], "One")

    def test_entry_from_the_rail_focuses_the_field_and_lists_recent_searches(self):
        page = self.make(search_state={"saveHistory": True, "recent": [{"query": "first"}, {"query": "second"}]})
        self.assertTrue(until(lambda: len(page.getControl(RECENT).items) == 2))
        self.assertEqual((page.getFocusId(), page.getProperty("field")), (FIELD, "Search catalogs and libraries. Press OK to search."))
        self.assertEqual([one.label for one in page.getControl(RECENT).items], ["first", "second"])
        self.assertEqual(page.getProperty("recent"), "1")

    def test_keyboard_ok_submits_its_default_and_escape_changes_nothing(self):
        page = self.make()
        calls = []

        def typed(dialog, heading, defaultt=""):
            calls.append((heading, defaultt))
            return "  matrix  "

        with mock.patch.object(fake_kodi.Dialog, "input", typed):
            page.onClick(FIELD)
        self.assertEqual(calls, [("Search everywhere", "")])
        self.assertTrue(until(lambda: page.committed == "matrix"))
        self.assertEqual(page.getProperty("field"), "matrix")

        with mock.patch.object(fake_kodi.Dialog, "input", lambda *args, **more: None):
            page.onClick(FIELD)
        self.assertEqual(page.committed, "matrix")

    def test_recent_rows_search_and_can_be_forgotten_with_menu_or_the_button(self):
        recent = [{"query": "one"}, {"query": "two"}]

        def forget(query):
            recent[:] = [one for one in recent if one["query"] != query]
            return {"saveHistory": True, "recent": list(recent)}

        page = self.make(search_state={"saveHistory": True, "recent": recent}, forget_search=forget)
        self.assertTrue(until(lambda: len(page.recent) == 2))
        page.getControl(RECENT).at = 1
        page.onClick(RECENT)
        self.assertEqual(page.committed, "two")

        page._reset()
        self.assertTrue(until(lambda: len(page.recent) == 2))
        page.setFocusId(RECENT)
        page.onAction(MENU)
        self.assertTrue(until(lambda: ("forget_search", "one") in page.client.asked))
        self.assertEqual([one["query"] for one in page.recent], ["two"])
        page.getControl(RECENT).at = 0
        page.onClick(REMOVE_RECENT)
        self.assertTrue(until(lambda: ("forget_search", "two") in page.client.asked))
        self.assertEqual((page.recent, page.getFocusId()), ([], FIELD))

    def test_a_history_cleared_in_settings_leaves_the_page(self):
        recent = [{"query": "one"}]
        page = self.make(search_state=lambda: {"saveHistory": True, "recent": list(recent)})
        self.assertTrue(until(lambda: len(page.recent) == 1))
        recent.clear()
        page.history_cleared()
        self.assertTrue(until(lambda: page.recent == [] and not page.getProperty("recent")))

    def test_source_kind_and_scope_filters_reissue_without_recording_again(self):
        searchable = [
            {"addonKey": "a", "addonName": "Alpha", "globalSearch": True, "type": "movie", "id": "films", "name": "Films"},
            {"addonKey": "b", "addonName": "Beta", "globalSearch": False, "type": "series", "id": "shows", "name": "Shows"},
        ]
        starts, records = [], []

        def start(body):
            starts.append(body)
            number = len(starts)
            return {"id": "gs%d" % number, "snapshot": snapshot(1, [cluster("one", "m1")])}

        page = self.make(query="matrix", searchable=searchable, global_search_start=start,
                         record_search=lambda query: records.append(query) or None)
        self.assertTrue(until(lambda: page.cards))
        page.onClick(LIBRARY_SOURCE)
        self.assertTrue(until(lambda: len(starts) == 2))
        self.assertEqual(starts[-1]["sources"], ["local", "remote"])
        page.onClick(CATALOG_SOURCE)
        self.assertTrue(until(lambda: len(starts) == 3))
        page.onClick(KIND)
        press(page, "Series")
        self.assertTrue(until(lambda: len(starts) == 4))
        self.assertEqual(starts[-1]["kind"], "series")
        page.onClick(SCOPE)
        press(page, "Films (movie)")
        self.assertTrue(until(lambda: len(starts) == 5))
        self.assertEqual(starts[-1]["scope"], {"addonKey": "a", "catalogType": "movie", "catalogId": "films"})
        self.assertTrue(until(lambda: records == ["matrix"]))
        self.assertEqual(len({one["slotId"] for one in starts}), 1)
        self.assertEqual([one["generation"] for one in starts], [1, 2, 3, 4, 5])

    def test_a_library_preset_shows_its_chip_keeps_its_limit_and_can_be_cleared(self):
        starts = []
        preset = {
            "sources": ["local", "remote"], "source": "local", "title": "Films  ›  Shows",
            "library": {"libraryId": "lib_ab12cd34", "path": "Shows"},
        }
        page = self.make(preset=preset, global_search_start=lambda body: (
            starts.append(body) or {"id": "gs", "snapshot": snapshot(1, [cluster("one", "m1")])}
        ))
        self.assertEqual(page.getProperty("library"), "Films  ›  Shows  ×")
        self.assertEqual(page.getProperty("field"), "Search this library. Press OK to search.")
        page._start_search("matrix", fresh_layout=True, record=True)
        self.assertTrue(until(lambda: len(starts) == 1))
        self.assertEqual((starts[0]["sources"], starts[0]["library"]), (["local"], {"libraryId": "lib_ab12cd34", "path": "Shows"}))
        page.onClick(LIBRARY_CHIP)
        self.assertTrue(until(lambda: len(starts) == 2))
        self.assertEqual((starts[1]["sources"], "library" in starts[1]), (["local", "remote"], False))
        self.assertEqual((page.getFocusId(), page.getProperty("library")), (LIBRARY_SOURCE, ""))

    def test_a_scope_only_preset_selects_catalogues_and_sends_the_scope(self):
        starts = []
        page = self.make(preset={"scope": {"addonKey": "a", "type": "movie", "id": "films"}},
                         searchable=[{"addonKey": "a", "addonName": "Alpha", "globalSearch": True,
                                      "type": "movie", "id": "films", "name": "Films"}],
                         global_search_start=lambda body: (
                             starts.append(body) or {"id": "gs", "snapshot": snapshot(1)}))
        self.assertEqual(page.getProperty("sources"), "catalog")
        self.assertTrue(until(lambda: page.getProperty("scope") == "Alpha · Films (movie)"))
        page._start_search("matrix", fresh_layout=True, record=True)
        self.assertTrue(until(lambda: starts))
        self.assertEqual((starts[0]["sources"], starts[0]["scope"]),
                         (["catalog"], {"addonKey": "a", "catalogType": "movie", "catalogId": "films"}))

    def test_a_child_without_catalogue_searches_libraries_without_people_or_searchable(self):
        starts, people, searchable = [], [], []
        page = self.make(query="matrix", account={"child": True, "catalogue": False},
                         search_people=lambda query: people.append(query) or {"people": []},
                         searchable=lambda: searchable.append(True) or [],
                         global_search_start=lambda body: (
                             starts.append(body) or {"id": "gs", "snapshot": snapshot(1, [cluster("one", "m1")])}))
        self.assertTrue(until(lambda: starts))
        self.assertEqual((starts[0]["sources"], page.getProperty("catalog")), (["local", "remote"], ""))
        self.assertEqual(page.getProperty("sources"), "libraries")
        self.assertEqual((people, searchable), ([], []))

    def test_people_sit_above_cards_and_open_with_the_expected_payload(self):
        opened = []
        module = types.ModuleType("lib.person")
        module.open_person = lambda page, person: opened.append((page, person))
        page = self.make(query="Ada", global_search_start={
            "id": "gs", "snapshot": snapshot(1, [cluster("one", "m1")])},
            search_people={"people": [{"id": 7, "name": "Ada Lovelace", "photo": "/a", "knownFor": "acting",
                                       "knownTitles": ["Numbers"]}]})
        self.assertTrue(until(lambda: page.people and page.cards))
        self.assertEqual(page.getProperty("people"), "1")
        page.getControl(PEOPLE).at = 0
        with mock.patch.dict(sys.modules, {"lib.person": module}):
            page.onClick(PEOPLE)
        self.assertEqual(opened[0][1], {"id": 7, "name": "Ada Lovelace", "photo": "/a", "initials": "AL",
                                        "under": "Acting · Numbers"})

    def test_changing_to_libraries_clears_people_and_ignores_their_late_answer(self):
        gate, answered = threading.Event(), threading.Event()

        def people(query):
            answered.set()
            gate.wait(3)
            return {"people": [{"id": 7, "name": "Ada Lovelace"}]}

        page = self.make(query="Ada", search_people=people,
                         global_search_start={"id": "gs", "snapshot": snapshot(1, [cluster("one", "m1")])})
        self.assertTrue(until(answered.is_set))
        page.onClick(LIBRARY_SOURCE)
        self.assertTrue(until(lambda: page.committed == "Ada" and not page.people))
        gate.set()
        time.sleep(0.04)
        self.assertEqual((page.people, page.getProperty("people")), ([], ""))

    def test_card_captions_and_the_unidentified_toggle_are_reachable(self):
        page = self.make(global_search_start={
            "id": "gs", "snapshot": snapshot(1, [cluster("folder", "m1", kind="folder", year=2020, itemCount=5)],
                                             unidentified=[cluster("file", "m2", kind="file")])
        })
        page._start_search("matrix", fresh_layout=True, record=True)
        self.assertTrue(until(lambda: page.cards))
        self.assertEqual(page.cards[0]["under"], "2020 · 5 items")
        self.assertEqual(page.getProperty("unidentified"), "More files and folders (1)")
        self.assertEqual(page.getProperty("strip"), "")
        page.onClick(UNIDENTIFIED)
        self.assertEqual([one["name"] for one in page.cards], ["File", "Folder"])
        page.onClick(UNIDENTIFIED)
        self.assertEqual([one["name"] for one in page.cards], ["Folder"])

    def test_ok_opens_the_canonical_title_at_once(self):
        members = []
        page = self.make(global_search_start={
            "id": "gs", "snapshot": snapshot(1, [cluster("one", "m1", "m2")])},
            global_search_members=lambda search, key, start: (
                members.append((search, key, start)) or {
                    "clusterKey": "one", "members": [{"memberKey": "m1"}],
                    "canonical": {"type": "movie", "id": "tt1", "name": "One", "poster": "/p"},
                }))
        page._start_search("matrix", fresh_layout=True, record=True)
        self.assertTrue(until(lambda: page.cards))
        page.getControl(LIST).at = 0
        page.onClick(LIST)
        self.assertEqual(members, [("gs", "m1", 0)])
        self.assertFalse(page.side_open())
        page_cls, xml, about = page.session.shows[-1]
        self.assertIs(page_cls, TitlePage)
        self.assertEqual(xml, "stremio-title.xml")
        self.assertEqual((about["card"]["open"]["type"], about["card"]["open"]["id"]), ("movie", "tt1"))

    def test_a_single_member_opens_the_copy_and_several_members_open_a_chooser(self):
        local = {"memberKey": "m1", "kind": "folder", "title": "Films", "sourceLabel": "Local files", "poster": "/f",
                 "locator": {"kind": "local", "key": "Films", "itemKind": "folder"}}
        page = self.make(global_search_start={
            "id": "gs", "snapshot": snapshot(1, [cluster("one", "m1")])},
            global_search_members={"clusterKey": "one", "members": [local]})
        page._start_search("matrix", fresh_layout=True, record=True)
        self.assertTrue(until(lambda: page.cards))
        page.onClick(LIST)
        self.assertIs(page.session.shows[-1][0], LocalPage)
        self.assertEqual(page.session.shows[-1][2]["card"]["page"], ("local", "Films"))

    def test_a_loose_local_file_from_search_opens_as_a_file(self):
        local = {"memberKey": "m1", "kind": "file", "title": "Loose", "sourceLabel": "Local files",
                 "locator": {"kind": "local", "key": "lib_00000001/Loose.mkv", "libraryId": "lib_00000001", "itemKind": "file"}}
        page = self.make(global_search_start={
            "id": "gs", "snapshot": snapshot(1, [cluster("one", "m1")])},
            global_search_members={"clusterKey": "one", "members": [local]})
        page._start_search("matrix", fresh_layout=True, record=True)
        self.assertTrue(until(lambda: page.cards))
        page.onClick(LIST)
        self.assertIs(page.session.shows[-1][0], TitlePage)
        self.assertEqual(page.session.shows[-1][2]["card"]["page"], ("file", "lib_00000001/Loose.mkv"))

    def test_a_remote_folder_from_search_opens_as_a_remote_folder(self):
        folder = {"memberKey": "m1", "kind": "folder", "title": "Shows", "sourceLabel": "Jellyfin",
                  "locator": {"kind": "remote", "libraryId": "rlib", "itemId": "folder-1", "itemType": "folder", "provider": "jellyfin"}}
        page = self.make(global_search_start={
            "id": "gs", "snapshot": snapshot(1, [cluster("one", "m1", kind="folder")])},
            global_search_members={"clusterKey": "one", "members": [folder]})
        page._start_search("matrix", fresh_layout=True, record=True)
        self.assertTrue(until(lambda: page.cards))
        page.onClick(LIST)
        shown = page.session.shows[-1][2]["card"]
        self.assertIs(page.session.shows[-1][0], RemoteLibraryPage)
        self.assertEqual((shown["page"][0], shown["page"][1]["id"], shown["parent"]),
                         ("remote-library", "rlib", "folder-1"))

    def test_the_searching_note_goes_once_the_copies_are_listed(self):
        copies = [{"memberKey": one, "kind": "file", "name": "Long.File.Name.Without.One.Single.Space.2023.mkv", "libraryName": one} for one in ("A", "B")]
        found = cluster("one", "m1", "m2")
        found["title"] = "Long.File.Name.Without.One.Single.Space.2023.mkv"
        page = self.make(global_search_start={"id": "gs", "snapshot": snapshot(1, [found])},
                         global_search_members={"clusterKey": "one", "members": copies})
        page._start_search("matrix", fresh_layout=True, record=True)
        self.assertTrue(until(lambda: page.cards))
        page.onClick(LIST)
        self.assertTrue(until(lambda: len(page.getControl(90).items) == 2))
        self.assertTrue(until(lambda: page.getProperty("side.note") == ""))
        self.assertTrue(page.getProperty("side.title").endswith("Long.File.Name.Without.One.Single.S…"))

    def test_a_member_failure_is_explained_in_the_panel_and_a_late_answer_is_ignored(self):
        page = self.make(global_search_start={
            "id": "gs", "snapshot": snapshot(1, [cluster("one", "m1")])},
            global_search_members=ApiError(502, "x", "Down"))
        page._start_search("matrix", fresh_layout=True, record=True)
        self.assertTrue(until(lambda: page.cards))
        page.onClick(LIST)
        self.assertTrue(until(lambda: "Something went wrong (502)" in page.getProperty("side.note")))
        page.back_side()

        gate, answered = threading.Event(), threading.Event()

        def answer(*args):
            answered.set()
            gate.wait(3)
            return {"clusterKey": "one", "members": [local]}

        page.client.answers["global_search_members"] = answer
        threading.Thread(target=page.onClick, args=(LIST,), daemon=True).start()
        self.assertTrue(until(lambda: answered.is_set()))
        page.back_side()
        gate.set()
        time.sleep(0.05)
        self.assertFalse(page.side_open())

    def test_retry_and_paging_use_news_actions_and_the_strip_opens_their_sources(self):
        broken = [source("bad", "failed", label="Broken", retryable=True), source("ok", "ready", label="Fine")]
        page = self.make(global_search_start={
            "id": "gs", "snapshot": snapshot(1, [cluster("one", "m1")], sources=broken)}
        )
        page._start_search("matrix", fresh_layout=True, record=True)
        self.assertTrue(until(lambda: page.cards))
        self.assertEqual(page.getProperty("strip"), "1 source did not answer")
        page.onClick(STRIP)
        self.assertEqual(page.getProperty("side.title"), "1 source did not answer")
        labels = [one.label for one in page.getControl(90).items]
        self.assertTrue({"Broken", "Fine", "Retry"} <= set(labels))
        press(page, "Retry")
        self.assertTrue(until(lambda: ("global_search_retry", "gs", "bad") in page.client.asked))

        ready = [source("ok", "ready", label="Fine", hasMore=True)]
        page.client.answers["global_search_page"] = {}
        self.poll = {"changed": True, "revision": 2, "snapshot": snapshot(2, [cluster("one", "m1")], sources=ready)}
        self.gate.set()
        self.assertTrue(until(lambda: page.getProperty("strip") == "", 8))
        page.getControl(LIST).at = 0
        page.setFocusId(LIST)
        page.onAction(MOVE)
        self.assertTrue(until(lambda: ("global_search_page", "gs") in page.client.asked))

    def test_an_open_source_panel_follows_new_source_states(self):
        before = [source("bad", "failed", label="Broken", retryable=True)]
        after = [source("bad", "timedOut", label="Broken", retryable=True)]
        page = self.make(global_search_start={
            "id": "gs", "snapshot": snapshot(1, [cluster("one", "m1")], sources=before)})
        page._start_search("matrix", fresh_layout=True, record=True)
        self.assertTrue(until(lambda: page.cards))
        page.onClick(STRIP)
        self.assertEqual(page.getControl(90).items[0].label2, "Failed")
        self.poll = {"changed": True, "revision": 2,
                     "snapshot": snapshot(2, [cluster("one", "m1")], sources=after)}
        self.gate.set()
        self.assertTrue(until(lambda: page.getControl(90).items[0].label2 == "Timed out"))
        self.assertIn("Retry", [one.label for one in page.getControl(90).items])

    def test_server_order_is_adopted_until_focus_and_later_answers_keep_selection_and_focus(self):
        page = self.make(global_search_start={
            "id": "gs", "snapshot": snapshot(1, [cluster("two", "m2"), cluster("one", "m1")], state="partial")}
        )
        page._start_search("matrix", fresh_layout=True, record=True)
        self.assertTrue(until(lambda: len(page.cards) == 2))
        page.getControl(LIST).at = 0
        page.setFocusId(LIST)
        page.onFocus(LIST)
        page.setFocusId(KIND)
        self.poll = {"changed": True, "revision": 2, "snapshot": snapshot(
            2, [cluster("zero", "m0"), cluster("one", "m1"), cluster("two", "m2")], state="complete")}
        self.gate.set()
        self.assertTrue(until(lambda: len(page.cards) == 3 and page.revision == 2))
        self.assertEqual([one["cluster"]["key"] for one in page.cards], ["two", "one", "zero"])
        self.assertEqual((page.getControl(LIST).at, page.getFocusId()), (0, KIND))

    def test_focus_in_expanded_unidentified_results_survives_a_new_snapshot(self):
        page = self.make(global_search_start={
            "id": "gs", "snapshot": snapshot(
                1, [cluster("one", "m1")], state="partial",
                unidentified=[cluster("loose-one", "u1", kind="file"), cluster("loose-two", "u2", kind="file")])}
        )
        page._start_search("matrix", fresh_layout=True)
        self.assertTrue(until(lambda: len(page.cards) == 1))
        page.onClick(UNIDENTIFIED)
        page.getControl(LIST).at = 1
        page.setFocusId(LIST)
        page.onFocus(LIST)
        self.poll = {"changed": True, "revision": 2, "snapshot": snapshot(
            2, [cluster("one", "m1")], state="complete",
            unidentified=[cluster("loose-one", "u1", kind="file"), cluster("loose-two", "u2", kind="file"),
                          cluster("loose-three", "u3", kind="file")])}
        self.gate.set()
        self.assertTrue(until(lambda: len(page.cards) == 4 and page.revision == 2))
        self.assertEqual([one["cluster"]["key"] for one in page.cards],
                         ["loose-one", "loose-two", "loose-three", "one"])
        self.assertEqual((page.getControl(LIST).at, page.focus_anchor), (1, "u2"))

    def test_new_results_never_move_focus_away_from_the_field(self):
        page = self.make(global_search_start={
            "id": "gs", "snapshot": snapshot(1, [cluster("two", "m2"), cluster("one", "m1")], state="complete")}
        )
        page._start_search("matrix", fresh_layout=True, record=True)
        self.assertTrue(until(lambda: page.cards))
        page.setFocusId(FIELD)
        self.poll = {"changed": True, "revision": 2, "snapshot": snapshot(
            2, [cluster("one", "m1"), cluster("two", "m2"), cluster("new", "m3")], state="complete")}
        self.gate.set()
        self.assertTrue(until(lambda: len(page.cards) == 3))
        self.assertEqual([one["cluster"]["key"] for one in page.cards], ["one", "two", "new"])
        self.assertEqual(page.getFocusId(), FIELD)

    def test_expiry_restarts_once_and_a_second_expiry_keeps_the_tv_error(self):
        starts, polls = [], []

        def start(body):
            starts.append(body)
            return {"id": "gs%d" % len(starts), "snapshot": snapshot(1, [cluster("one", "m1")])}

        def poll(*args):
            polls.append(args)
            raise ApiError(410, "x", "Expired")

        page = self.make(global_search_start=start, global_search_poll=poll)
        page._start_search("matrix", fresh_layout=True, record=True)
        self.assertTrue(until(lambda: page.getProperty("state") == "failed"))
        self.assertEqual([one["query"] for one in starts], ["matrix", "matrix"])
        self.assertEqual(page.getProperty("problem"), "The search expired. Search again.")
        self.assertEqual((page.getFocusId(), len(page.cards)), (RETRY, 1))

    def test_a_404_poll_is_also_a_lost_session(self):
        starts, seen = [], []

        def start(body):
            starts.append(body)
            return {"id": "gs%d" % len(starts), "snapshot": snapshot(1, [cluster("one", "m1")])}

        def poll(search_id, revision):
            seen.append(search_id)
            if len(seen) == 1:
                raise ApiError(404, "x", "Gone")
            self.gate.wait(3)
            self.gate.clear()
            return {"changed": False, "revision": revision}

        page = self.make(global_search_start=start, global_search_poll=poll)
        page._start_search("matrix", fresh_layout=True, record=True)
        self.assertTrue(until(lambda: len(starts) == 2 and len(seen) >= 2))
        self.assertEqual([one["query"] for one in starts], ["matrix", "matrix"])

    def test_session_members_expiry_restarts_the_same_query(self):
        starts = []

        def start(body):
            starts.append(body)
            return {"id": "gs%d" % len(starts), "snapshot": snapshot(1, [cluster("one", "m1")])}

        page = self.make(global_search_start=start, global_search_members=ApiError(404, "x", "Gone"))
        page._start_search("matrix", fresh_layout=True, record=True)
        self.assertTrue(until(lambda: page.cards))
        page.onClick(LIST)
        self.assertTrue(until(lambda: len(starts) == 2))
        self.assertEqual((starts[-1]["query"], page.getProperty("side.note")), ("matrix", "This copy could not be opened."))

    def test_an_older_start_and_poll_cannot_replace_a_newer_query(self):
        first, once = threading.Event(), threading.Event()
        polls = {"gs1": self.gate}

        def start(body):
            if body["query"] == "first":
                first.wait(3)
                return {"id": "gs1", "snapshot": snapshot(1, [cluster("old", "m1")])}
            return {"id": "gs2", "snapshot": snapshot(1, [cluster("new", "m2")])}

        def poll(search_id, revision):
            polls.setdefault(search_id, threading.Event()).wait(3)
            return {"changed": False, "revision": revision}

        page = self.make(query="first", global_search_start=start, global_search_poll=poll)
        self.assertTrue(until(lambda: any(call[0] == "global_search_start" for call in page.client.asked)))
        page._start_search("second", fresh_layout=True, record=True)
        self.assertTrue(until(lambda: [one["cluster"]["key"] for one in page.cards] == ["new"]))
        first.set()
        self.assertTrue(until(lambda: ("global_search_end", "gs1") in page.client.asked))
        self.assertEqual([one["cluster"]["key"] for one in page.cards], ["new"])

    def test_a_start_that_passed_its_checks_cannot_restore_an_older_session(self):
        asked, first_release, old_done = threading.Event(), threading.Event(), threading.Event()

        def start(body):
            if body["query"] == "first":
                asked.set()
                first_release.wait(3)
                return {"id": "gs-old", "snapshot": snapshot(1, [cluster("old", "m1")])}
            return {"id": "gs-new", "snapshot": snapshot(1, [cluster("new", "m2")])}

        page = self.make(global_search_start=start)
        page.turn = page.fresh()
        page.active = True
        gate = CommitGate()
        page.lock = gate
        work = page.work

        def tracked(job, *args):
            if job == page._start_job and args and args[0] == "first":
                original = job

                def finish(turn, *more):
                    try:
                        return original(turn, *more)
                    finally:
                        old_done.set()

                return work(finish, *args)
            return work(job, *args)

        page.work = tracked
        page._start_search("first", fresh_layout=True)
        self.assertTrue(asked.wait(3))
        gate.armed = True
        first_release.set()
        self.assertTrue(gate.waiting.wait(3))
        page._start_search("second", fresh_layout=True)
        self.assertTrue(until(lambda: [one["cluster"]["key"] for one in page.cards] == ["new"]))
        gate.release.set()
        self.assertTrue(old_done.wait(3))
        self.assertEqual((page.session_id, [one["cluster"]["key"] for one in page.cards]), ("gs-new", ["new"]))

    def test_a_poll_that_passed_its_checks_cannot_undo_reset(self):
        poll_started, allow, poll_done = threading.Event(), threading.Event(), threading.Event()

        def poll(search_id, revision):
            poll_started.set()
            allow.wait(3)
            return {"changed": True, "revision": 2, "snapshot": snapshot(2, [cluster("old", "m1")])}

        client = Client(search_state={"saveHistory": True, "recent": []}, searchable=[],
                        global_search_start={"id": "gs", "snapshot": snapshot(1, [cluster("old", "m1")])},
                        global_search_poll=poll, global_search_end=None)
        page = SearchPage(session=Session(client), query="first")
        self.pages.append(page)
        work = page.work

        def tracked(job, *args):
            if job == page._poll_job:
                original = job

                def finish(turn, *more):
                    try:
                        return original(turn, *more)
                    finally:
                        poll_done.set()

                return work(finish, *args)
            return work(job, *args)

        page.work = tracked
        page.onInit()
        self.assertTrue(until(lambda: page.cards))
        self.assertTrue(poll_started.wait(3))
        gate = CommitGate()
        gate.armed = True
        page.lock = gate
        allow.set()
        self.assertTrue(gate.waiting.wait(3))
        page._reset()
        gate.release.set()
        self.assertTrue(poll_done.wait(3))
        self.assertEqual((page.snapshot, page.cards, page.session_id), (None, [], None))

    def test_a_new_session_can_page_at_the_same_revision_number(self):
        def start(body):
            search_id = "gs-" + body["query"]
            return {"id": search_id, "snapshot": snapshot(
                1, [cluster(body["query"], body["query"])], sources=[source(hasMore=True)])}

        page = self.make(global_search_start=start, global_search_page={})
        page._start_search("first", fresh_layout=True)
        self.assertTrue(until(lambda: [one["cluster"]["key"] for one in page.cards] == ["first"]))
        page.getControl(LIST).at = 0
        page._near_more()
        self.assertTrue(until(lambda: ("global_search_page", "gs-first") in page.client.asked))
        self.assertTrue(until(lambda: not page._loading_more))

        page._start_search("second", fresh_layout=True)
        self.assertTrue(until(lambda: [one["cluster"]["key"] for one in page.cards] == ["second"]))
        self.assertTrue(until(lambda: not page._loading_more))
        page.getControl(LIST).at = 0
        page._near_more()
        self.assertTrue(until(lambda: ("global_search_page", "gs-second") in page.client.asked))

    def test_a_query_closed_before_start_answers_deletes_the_late_session(self):
        gate, answered = threading.Event(), threading.Event()

        def start(body):
            answered.set()
            gate.wait(3)
            return {"id": "late", "snapshot": snapshot(1)}

        page = self.make(global_search_start=start)
        page._start_search("matrix", fresh_layout=True, record=True)
        self.assertTrue(until(answered.is_set))
        page.close()
        gate.set()
        self.assertTrue(until(lambda: ("global_search_end", "late") in page.client.asked))

    def test_a_query_is_recorded_once_the_first_answer_arrives_but_not_for_a_filter_or_saving_off(self):
        records, starts = [], []

        def start(body):
            starts.append(body)
            return {"id": "gs%d" % len(starts), "snapshot": snapshot(1, [cluster("one", "m1")])}

        page = self.make(global_search_start=start, record_search=lambda query: records.append(query) or None)
        page._start_search("matrix", fresh_layout=True, record=True)
        self.assertTrue(until(lambda: records == ["matrix"]))
        page.onClick(KIND)
        press(page, "Movies")
        self.assertTrue(until(lambda: len(starts) == 2))
        self.assertEqual(records, ["matrix"])
        page.close()

        page = self.make(search_state={"saveHistory": False, "recent": []},
                         global_search_start={"id": "gs", "snapshot": snapshot(1)},
                         record_search=lambda query: records.append(query) or None)
        self.assertTrue(until(lambda: page.save_history is False))
        page._start_search("matrix", fresh_layout=True, record=True)
        self.assertTrue(until(lambda: page.snapshot is not None))
        time.sleep(0.03)
        self.assertEqual(records, ["matrix"])

    def test_a_failed_start_records_nothing_and_offers_try_again(self):
        starts = []
        records = []

        def start(body):
            starts.append(body)
            if len(starts) == 1:
                raise ApiError(502, "x", "Down")
            return {"id": "gs", "snapshot": snapshot(1, [cluster("one", "m1")])}

        page = self.make(global_search_start=start, record_search=lambda query: records.append(query) or None)
        page._start_search("matrix", fresh_layout=True, record=True)
        self.assertTrue(until(lambda: page.getProperty("state") == "failed"))
        self.assertEqual((page.getFocusId(), page.getProperty("problem")), (RETRY, "Something went wrong (502)"))
        self.assertEqual(records, [])
        page.onClick(RETRY)
        self.assertTrue(until(lambda: page.cards))
        self.assertTrue(until(lambda: records == ["matrix"]))

    def test_a_passing_poll_failure_retries_without_taking_focus_and_recovers(self):
        answers = [ApiError(502, "x", "Down"), {"changed": True, "revision": 2,
                                                "snapshot": snapshot(2, [cluster("one", "m1")])}]

        def poll(*args):
            answer = answers.pop(0) if answers else None
            if isinstance(answer, Exception):
                raise answer
            if answer:
                return answer
            self.gate.wait(3)
            self.gate.clear()
            return {"changed": False, "revision": 2}

        page = self.make(global_search_start={
            "id": "gs", "snapshot": snapshot(1, [cluster("one", "m1")])}, global_search_poll=poll)
        page._start_search("matrix", fresh_layout=True, record=True)
        self.assertTrue(until(lambda: page.revision == 2))
        self.assertEqual((page.getFocusId(), page.getProperty("state")), (FIELD, "ready"))
        self.assertGreaterEqual(page.client.asked.count(("global_search_poll", "gs", 1)), 1)

    def test_a_401_from_any_worker_leaves_for_sign_in(self):
        page = self.make(global_search_start=ApiError(401, "x", "Out"))
        page._start_search("matrix", fresh_layout=True, record=True)
        self.assertTrue(until(lambda: page.session.left == "auth"))

    def test_a_server_without_global_search_falls_back_to_the_addon_endpoint(self):
        page = self.make(global_search_start=ApiError(404, "x", "No"),
                         search={"items": [{"type": "movie", "id": "tt1", "name": "One"}]})
        page._start_search("matrix", fresh_layout=True, record=True)
        self.assertTrue(until(lambda: page.cards))
        self.assertEqual(page.cards[0]["name"], "One")
        self.assertIn(("search", "matrix", None, "all", {}), page.client.asked)
        page.onClick(LIST)
        self.assertTrue(page.session.shows)
        self.assertIs(page.session.shows[-1][0], TitlePage)

    def test_reset_ends_the_session_restores_defaults_and_keeps_history_focused_in_the_field(self):
        page = self.make(query="matrix", search_state={"saveHistory": True, "recent": [{"query": "old"}]},
                         global_search_start={"id": "gs", "snapshot": snapshot(1, [cluster("one", "m1")])})
        self.assertTrue(until(lambda: page.cards and page.recent))
        page.onClick(RESET)
        self.assertTrue(until(lambda: ("global_search_end", "gs") in page.client.asked))
        self.assertEqual((page.committed, page.snapshot, page.getFocusId()), ("", None, FIELD))
        self.assertEqual([one["query"] for one in page.recent], ["old"])
        self.assertEqual(page.getProperty("field"), "Search catalogs and libraries. Press OK to search.")

    def test_polling_stops_while_another_window_or_the_player_covers_the_page(self):
        calls = []

        def poll(*args):
            calls.append(args)
            self.gate.wait(3)
            self.gate.clear()
            return {"changed": False, "revision": 1}

        page = self.make(global_search_start={"id": "gs", "snapshot": snapshot(1)}, global_search_poll=poll)
        page._start_search("matrix", fresh_layout=True, record=True)
        self.assertTrue(until(lambda: len(calls) == 1))
        page.active = False
        page._poll_epoch += 1
        self.gate.set()
        time.sleep(0.04)
        self.assertEqual(len(calls), 1)
        page.active = True
        with mock.patch.object(SearchPage, "_player_over", lambda own: True):
            page.returned()
        time.sleep(0.04)
        self.assertEqual(len(calls), 1)

    def test_the_menu_opens_the_account_settings_as_on_other_pages(self):
        page, opened = self.make(), []
        page.open_settings = lambda: opened.append(True)
        page.onAction(MENU)
        page.onClick(43)
        self.assertEqual(opened, [True, True])

    def test_a_person_opens_from_a_window_without_the_title_page_cast(self):
        from lib.person import open_person
        page, shown = self.make(), []
        real = page.getControl
        page.getControl = lambda own: real(own) if own != 72 else self.fail("no such control")
        page.session.show = lambda window, xml, **about: shown.append(window.__name__)
        page.people = [{"id": 7, "name": "Ada"}]
        open_person(page, {"id": 7, "name": "Ada"})
        self.assertEqual((shown, page.getFocusId()), (["PersonPage"], PEOPLE))

    def test_a_search_of_files_only_asks_for_more_and_an_emptied_list_returns_to_the_field(self):
        ready = [source("ok", "ready", label="Fine", hasMore=True)]
        page = self.make(global_search_page={}, global_search_start={
            "id": "gs", "snapshot": snapshot(1, [], sources=ready, unidentified=[cluster("file", "m2", kind="file")])})
        page._start_search("matrix", fresh_layout=True, record=True)
        self.assertTrue(until(lambda: page.getProperty("unidentified")))
        page.onClick(UNIDENTIFIED)
        page.setFocusId(LIST)
        page.onAction(MOVE)
        self.assertTrue(until(lambda: ("global_search_page", "gs") in page.client.asked))
        page._toggle_unidentified()
        self.assertEqual(page.getFocusId(), FIELD)

    def test_a_recent_search_hands_the_focus_to_the_field_and_the_catalogues_are_asked_again(self):
        page = self.make(searchable=ApiError(502, "x", "Down"), search_state={"saveHistory": True, "recent": [{"query": "first"}]},
                         global_search_start={"id": "gs", "snapshot": snapshot(1, [])})
        self.assertTrue(until(lambda: page.getControl(RECENT).items and not page.searchable_loaded))
        page.client.answers["searchable"] = []
        page.setFocusId(RECENT)
        page.onClick(RECENT)
        self.assertEqual(page.getFocusId(), FIELD)
        page.onClick(RESET)
        self.assertTrue(page.searchable_loaded)

    def test_inside_back_closes_a_page_opened_over_another_page(self):
        page = self.make(inside=True)
        page.onAction(BACK)
        self.assertTrue(page.gone)
        plain = self.make()
        plain.onAction(BACK)
        self.assertFalse(plain.gone)
        self.assertEqual(plain.getFocusId(), SEARCH)

    def test_the_navigation_table_leads_to_search_and_home_uses_its_own_window(self):
        self.assertIs(page_of(SEARCH), SearchPage)
        self.assertEqual(SearchPage.SKIN, "stremio-search.xml")


class SearchSkinTest(unittest.TestCase):
    def test_the_search_window_has_unique_controls_and_real_navigation_targets(self):
        with tempfile.TemporaryDirectory() as folder:
            build.build(Path(folder))
            path = Path(folder) / build.ADDON / "resources/skins/Default/1080i/stremio-search.xml"
            document = xml.dom.minidom.parse(str(path))
        ids = [control.getAttribute("id") for control in document.getElementsByTagName("control")
               if control.hasAttribute("id")]
        self.assertEqual(len(ids), len(set(ids)), ids)
        required = {FIELD, RESET, STRIP, UNIDENTIFIED, REMOVE_RECENT, ALL_SOURCE, CATALOG_SOURCE,
                    LIBRARY_SOURCE, KIND, SCOPE, LIBRARY_CHIP, RECENT, PEOPLE, LIST, RETRY, 89, 90}
        self.assertTrue({str(one) for one in required} <= set(ids))
        named = []
        for tag in ("onup", "ondown", "onleft", "onright"):
            for node in document.getElementsByTagName(tag):
                target = "".join(child.data for child in node.childNodes if child.nodeType == child.TEXT_NODE).strip()
                if target:
                    named.append(target)
                    self.assertIn(target, ids + ["noop"], (tag, target))
        self.assertTrue(named)
        text = document.toxml()
        self.assertNotIn("$LIST", text)
        self.assertIn("Window.Property(field)", text)
        self.assertIn("Window.Property(strip)", text)
        self.assertIn("Window.Property(unidentified)", text)


if __name__ == "__main__":
    unittest.main()
