import threading
import time
import unittest

from .fake_kodi import Dialog
from .test_pages import FILM, SHOW, SOURCE, title, until, press
from lib.api import ApiError


def stream(own="s1", **more):
    result = {
        **SOURCE, "sourceId": own, "stableKey": "k-" + own, "kind": "remote",
        "playable": True, "name": "Cut", "addonName": "Alpha", "addonKey": "a",
        "behaviorHints": {"videoSize": 1_000_000_000},
        "capabilities": {"downloadToLibrary": True},
    }
    result.update(more)
    return result


def profile(own, name_key=None, revision=1, waits=False, template="rules"):
    policy = None
    if waits:
        policy = {
            "constraints": {"audio": {"mode": "preferred", "preferred": {"code": "en"}}},
            "criteria": [{"kind": "audioTier"}],
        }
    return {
        "id": own, "name": None if name_key else own.title(), "nameKey": name_key,
        "revision": revision, "template": template, "operations": ["downloadToLibrary"],
        "policy": policy,
    }


def remote_stream(own="s1", item_id="m1", library="lib", **more):
    result = stream(
        own, kind="remote", provider="jellyfin", libraryName="Movies",
        remoteItem={"libraryId": library, "itemId": item_id, "mediaSourceId": own, "progressKey": "remote:" + item_id},
        capabilities={"downloadToLibrary": True},
    )
    result.update(more)
    return result


def labels(page):
    return [item.label for item in page.getControl(90).items] if page.side_open() else []


def back(page):
    page.onAction(type("Action", (), {"getId": lambda self: 10})())


def panel(page):
    return page._menus[-1] if page._menus else None


RULES = [
    profile("balanced", "rules.preset.balanced"),
    profile("smaller", "rules.preset.smaller", revision=4),
]
LIBS = [
    {"id": "films", "name": "Films", "type": "movie", "writable": True, "defaultMovie": True},
    {"id": "shows", "name": "TV shows", "type": "series", "writable": True, "defaultSeries": True},
    {"id": "mixed", "name": "Everything", "type": "mixed", "writable": True},
]
SETTINGS = {"streamSort": "balanced", "downloadSourceProfile": "smaller", "uiLanguage": "en"}


class SavingPageTest(unittest.TestCase):
    def setUp(self):
        Dialog.said.clear()

    def settled(self, page):
        self.assertTrue(until(lambda: page.getProperty("state") == "ready" and page.shown), page.properties)

    def open_title_panel(self, page, first="Selected source"):
        page.onClick(26)
        self.assertTrue(until(lambda: first in labels(page)), (labels(page), panel(page).note if panel(page) else ""))

    def test_a_film_panel_ticks_a_rule_and_posts_only_that_rule(self):
        page = title(
            FILM, me={"child": False}, sources=[stream()], source_profiles=RULES,
            settings=SETTINGS, libraries=LIBS, addons=[{"key": "a", "downloadSettings": {"movie": {"libraryId": "mixed"}}}],
            stream_sources=[{"key": "a"}], download_bulk={"added": 1, "skipped": 1},
        )
        self.settled(page)
        self.open_title_panel(page)
        self.assertEqual(panel(page).title, "Download film")
        self.assertEqual(labels(page), ["Selected source", "Balanced", "Smaller files", "Library · Everything", "Add to queue"])
        self.assertEqual(page.getControl(90).items[0].label2, "Alpha · 1.0 GB")
        self.assertEqual(page.getControl(90).items[2].properties.get("on"), "1")

        press(page, "Balanced")
        self.assertEqual(page.getControl(90).items[1].properties.get("on"), "1")
        press(page, "Add to queue")
        self.assertTrue(until(lambda: any(call[0] == "download_bulk" for call in page.client.asked)))
        body = next(call[1] for call in page.client.asked if call[0] == "download_bulk")
        self.assertEqual(body, {
            "title": "Name", "type": "movie", "episodes": [{"id": "tt1", "title": "Name"}],
            "selection": {"profile": {"profileId": "balanced", "revision": 1}},
            "media": {"id": "tt1", "metaType": "movie", "poster": "/p", "background": "/p"},
            "target": {"libraryId": "mixed"},
        })
        self.assertTrue(until(lambda: not page.side_open()))
        self.assertIn("1 episode added to the queue. 1 skipped, already queued.", Dialog.said)

    def test_the_selected_source_posts_that_exact_source_and_reports_waiting(self):
        source = stream(
            "s1", remoteItem={"libraryId": "remote", "itemId": "r1"}, libraryName="Server",
            downloadLibraryId="mixed", downloadTarget={"libraryId": "mixed"},
        )
        page = title(
            FILM, me={"child": False}, sources=[source], source_profiles=RULES, settings=SETTINGS,
            libraries=LIBS, addons=[], stream_sources=[], download={"id": "job", "status": "waiting"},
        )
        self.settled(page)
        self.open_title_panel(page)
        press(page, "Selected source")
        self.assertTrue(until(lambda: any(call[0] == "download" for call in page.client.asked)))
        body = next(call[1] for call in page.client.asked if call[0] == "download")
        self.assertEqual(body["sourceId"], "s1")
        self.assertEqual(body["title"], "Name")
        self.assertEqual(body["media"]["kind"], "movie")
        self.assertNotIn("target", body)
        self.assertTrue(until(lambda: not page.side_open()))
        self.assertIn("Waiting for Real-Debrid.", Dialog.said)

    def test_selected_source_uses_the_same_effective_order_as_play(self):
        large = stream("large", name="Large", behaviorHints={"videoSize": 4_000_000_000})
        small = stream("small", name="Small", behaviorHints={"videoSize": 1_000_000_000})
        page = title(
            FILM, me={"child": False}, sources=[large, small], source_order="size-asc",
            source_profiles=RULES, settings={**SETTINGS, "streamSort": "size-desc"},
            libraries=LIBS, addons=[], stream_sources=[],
        )
        self.settled(page)
        self.open_title_panel(page)
        self.assertIn("1.0 GB", page.getControl(90).items[0].label2)
        self.assertNotIn("4.0 GB", page.getControl(90).items[0].label2)

    def test_a_late_selected_source_does_not_move_focus_to_another_action(self):
        gate = threading.Event()

        def sources(*args):
            gate.wait(3)
            return [stream()]

        page = title(
            FILM, me={"child": False}, sources=sources, source_profiles=RULES, settings=SETTINGS,
            libraries=LIBS, addons=[], stream_sources=[],
        )
        self.settled(page)
        page.onClick(26)
        self.assertTrue(until(lambda: "Balanced" in labels(page)), labels(page))
        control = page.getControl(90)
        control.selectItem(labels(page).index("Balanced"))
        gate.set()
        self.assertTrue(until(lambda: "Selected source" in labels(page)), labels(page))
        self.assertEqual(control.getListItem(control.getSelectedPosition()).label, "Balanced")

    def test_no_writable_library_is_named_in_the_nested_list_and_on_exact_source(self):
        page = title(
            FILM, me={"child": False}, sources=[stream()], source_profiles=RULES, settings=SETTINGS,
            libraries=[{"id": "read", "name": "Read only", "type": "movie", "writable": False}],
            addons=[], stream_sources=[],
        )
        self.settled(page)
        self.open_title_panel(page)
        press(page, "Library · Default library")
        self.assertEqual(labels(page), [])
        self.assertEqual(panel(page).note, "No library you can write to takes this kind of title.")
        back(page)
        press(page, "Selected source")
        self.assertTrue(until(lambda: panel(page).note == "There is no library this account can save to."))
        self.assertFalse(any(call[0] == "download" for call in page.client.asked))

    def test_missing_rules_disable_add_and_a_refusal_stays_in_the_panel(self):
        page = title(
            FILM, me={"child": False}, sources=[stream()], source_profiles=RULES, settings=SETTINGS,
            libraries=LIBS, stream_sources=[],
            download_bulk=ApiError(403, "err.downloadLibraryNotAllowed", "This account may not save to that library."),
        )
        self.settled(page)
        self.open_title_panel(page)
        press(page, "Add to queue")
        self.assertTrue(until(lambda: panel(page).note == "This account may not save to that library."))
        self.assertTrue(page.side_open())
        self.assertEqual(labels(page)[-1], "Add to queue")

        page.close_side()
        failed = len([call for call in page.client.asked if call[0] == "download_bulk"])
        page.client.answers["source_profiles"] = ApiError(0, "unreachable")
        self.open_title_panel(page)
        self.assertEqual(panel(page).note, "Download rules are unavailable. Ask an administrator.")
        self.assertEqual(label_options(page)["Add to queue"]["off"], True)
        press(page, "Add to queue")
        time.sleep(0.05)
        self.assertEqual(len([call for call in page.client.asked if call[0] == "download_bulk"]), failed)

    def test_network_failure_and_lost_sign_in_use_the_page_error_rules(self):
        page = title(
            FILM, me={"child": False}, sources=[stream()], source_profiles=RULES, settings=SETTINGS,
            libraries=LIBS, stream_sources=[], download_bulk=ApiError(0, "unreachable", "down"),
        )
        self.settled(page)
        self.open_title_panel(page)
        press(page, "Add to queue")
        self.assertTrue(until(lambda: panel(page).note == "Something went wrong. Try again."))
        page.close_side()
        page.client.answers["download_bulk"] = ApiError(401, "err.notSignedIn", "Out")
        self.open_title_panel(page)
        press(page, "Add to queue")
        self.assertTrue(until(lambda: page.session.left == "auth"))

    def test_a_late_bulk_answer_does_not_close_a_new_panel(self):
        gate = threading.Event()
        calls = []

        def download(body):
            calls.append(body)
            gate.wait(3)
            return {"added": 1, "skipped": 0}

        page = title(
            FILM, me={"child": False}, sources=[stream()], source_profiles=RULES, settings=SETTINGS,
            libraries=LIBS, stream_sources=[], download_bulk=download,
        )
        self.settled(page)
        self.open_title_panel(page)
        press(page, "Add to queue")
        self.assertTrue(until(lambda: len(calls) == 1))
        page.close_side()
        self.open_title_panel(page)
        gate.set()
        time.sleep(0.1)
        self.assertTrue(page.side_open())
        self.assertEqual(labels(page)[0], "Selected source")
        self.assertFalse(Dialog.said)

    def test_a_series_opens_its_scope_panel_and_posts_only_ready_episodes(self):
        videos = [
            {"id": "tt2:1:1", "season": 1, "episode": 1, "title": "One", "released": "2020-01-01"},
            {"id": "tt2:1:2", "season": 1, "episode": 2, "title": "Two", "released": "2999-01-01"},
            {"id": "tt2:2:1", "season": 2, "episode": 1, "title": "Three", "released": "2020-01-01"},
        ]
        prepared = {
            "origin": "catalogue", "series": {"title": "Show", "catalogueId": "tt2"},
            "target": {"libraryId": "shows", "libraryName": "TV shows"},
            "episodes": [
                {"id": "tt2:1:1", "season": 1, "episode": 1, "title": "One", "status": "ready"},
                {"id": "tt2:1:2", "season": 1, "episode": 2, "title": "Two", "status": "unreleased"},
                {"id": "tt2:2:1", "season": 2, "episode": 1, "title": "Three", "status": "ready"},
            ],
            "listing": {"complete": True},
        }
        page = title(
            SHOW, me={"child": False}, meta={"name": "Show", "videos": videos}, sources=[stream()],
            source_profiles=RULES, settings=SETTINGS, libraries=LIBS, addons=[], stream_sources=[],
            prepare_bulk=prepared, download_bulk={"added": 2, "skipped": 0},
        )
        self.settled(page)
        page.onClick(26)
        self.assertTrue(until(lambda: "All episodes · 2" in labels(page)), labels(page))
        self.assertIn("This episode · chosen source", labels(page))
        self.assertNotIn("This episode · 2", labels(page))
        prepare = next(call[1] for call in page.client.asked if call[0] == "prepare_bulk")
        self.assertEqual(prepare["scope"], "series")
        self.assertTrue(prepare["specials"])
        self.assertEqual(prepare["origin"]["kind"], "catalogue")

        press(page, "From this episode on · 2")
        self.assertEqual(panel(page).title, "Download settings")
        self.assertTrue(panel(page).note.startswith("2 episodes ready · 1 not released yet"))
        press(page, "Add 2 episodes to queue")
        self.assertTrue(until(lambda: any(call[0] == "download_bulk" for call in page.client.asked)))
        body = next(call[1] for call in page.client.asked if call[0] == "download_bulk")
        self.assertEqual([one["id"] for one in body["episodes"]], ["tt2:1:1", "tt2:2:1"])
        self.assertEqual(body["selection"], {"profile": {"profileId": "smaller", "revision": 4}})
        self.assertEqual(body["target"], {"libraryId": "shows"})
        self.assertTrue(until(lambda: not page.side_open()))
        self.assertIn("2 episodes added to the queue.", Dialog.said)

    def test_changing_a_series_rule_prepares_again_and_a_failed_add_stays(self):
        videos = [{"id": "tt2:1:1", "season": 1, "episode": 1, "title": "One", "released": "2020-01-01"}]
        prepared = {
            "series": {"title": "Show"}, "target": {"libraryId": "shows", "libraryName": "TV shows"},
            "episodes": [{"id": "tt2:1:1", "season": 1, "episode": 1, "title": "One", "status": "ready"}],
            "listing": {"complete": True},
        }
        page = title(
            SHOW, me={"child": False}, meta={"name": "Show", "videos": videos}, sources=[stream()],
            source_profiles=RULES, settings=SETTINGS, libraries=LIBS, stream_sources=[],
            prepare_bulk=prepared, download_bulk=ApiError(403, "err.downloadLibraryNotAllowed"),
        )
        self.settled(page)
        page.onClick(26)
        self.assertTrue(until(lambda: "All episodes · 1" in labels(page)), labels(page))
        press(page, "All episodes · 1")
        press(page, "Download rules · Smaller files")
        press(page, "Balanced")
        self.assertTrue(until(lambda: len([call for call in page.client.asked if call[0] == "prepare_bulk"]) == 2))
        self.assertEqual(panel(page).title, "Download settings")
        press(page, "Add 1 episode to queue")
        self.assertTrue(until(lambda: "This account may not download to the library." in panel(page).note))
        self.assertEqual(panel(page).title, "Download settings")
        self.assertFalse(Dialog.said)

    def test_picking_another_series_library_prepares_and_posts_that_target(self):
        videos = [{"id": "tt2:1:1", "season": 1, "episode": 1, "title": "One", "released": "2020-01-01"}]
        requests = []

        def prepare(body):
            requests.append(body)
            library = body.get("target", {}).get("libraryId", "shows")
            return {
                "series": {"title": "Show"},
                "target": {"libraryId": library, "libraryName": "Everything"},
                "episodes": [{"id": "tt2:1:1", "season": 1, "episode": 1, "title": "One", "status": "ready"}],
                "listing": {"complete": True},
            }

        page = title(
            SHOW, me={"child": False}, meta={"name": "Show", "videos": videos}, sources=[stream()],
            source_profiles=RULES, settings=SETTINGS, libraries=LIBS, stream_sources=[],
            prepare_bulk=prepare, download_bulk={"added": 1, "skipped": 0},
        )
        self.settled(page)
        page.onClick(26)
        self.assertTrue(until(lambda: "All episodes · 1" in labels(page)), labels(page))
        press(page, "All episodes · 1")
        press(page, "Library · TV shows")
        press(page, "Everything")
        self.assertTrue(until(lambda: len(requests) == 2))
        self.assertEqual(requests[-1]["target"], {"libraryId": "mixed"})
        self.assertIn("Library · Everything", labels(page))
        press(page, "Add 1 episode to queue")
        self.assertTrue(until(lambda: any(call[0] == "download_bulk" for call in page.client.asked)))
        self.assertEqual(
            next(call[1] for call in page.client.asked if call[0] == "download_bulk")["target"],
            {"libraryId": "mixed"},
        )

    def test_a_late_series_prepare_does_not_replace_a_newer_panel(self):
        videos = [{"id": "tt2:1:1", "season": 1, "episode": 1, "title": "One", "released": "2020-01-01"}]
        gate, calls = threading.Event(), []

        def prepare(body):
            calls.append(body)
            if len(calls) == 1:
                gate.wait(3)
                episodes = [
                    {"id": "tt2:1:1", "season": 1, "episode": 1, "status": "ready"},
                    {"id": "tt2:1:2", "season": 1, "episode": 2, "status": "ready"},
                ]
            else:
                episodes = [{"id": "tt2:1:1", "season": 1, "episode": 1, "status": "ready"}]
            return {
                "series": {"title": "Show"}, "target": {"libraryId": "shows", "libraryName": "TV shows"},
                "episodes": episodes, "listing": {"complete": True},
            }

        page = title(
            SHOW, me={"child": False}, meta={"name": "Show", "videos": videos}, sources=[stream()],
            source_profiles=RULES, settings=SETTINGS, libraries=LIBS, stream_sources=[], prepare_bulk=prepare,
        )
        self.settled(page)
        page.onClick(26)
        self.assertTrue(until(lambda: len(calls) == 1))
        back(page)
        self.assertTrue(until(lambda: not page.side_open()))
        page.onClick(26)
        self.assertTrue(until(lambda: len(calls) == 2))
        self.assertTrue(until(lambda: "All episodes · 1" in labels(page)), labels(page))
        gate.set()
        time.sleep(0.1)
        self.assertEqual(page._saving_state["prepared"]["episodes"], [
            {"id": "tt2:1:1", "season": 1, "episode": 1, "status": "ready"},
        ])
        self.assertIn("All episodes · 1", labels(page))

    def test_a_series_without_a_selected_episode_opens_the_season_picker(self):
        videos = [
            {"id": "tt2:0:1", "season": 0, "episode": 1, "title": "Special", "released": "2999-01-01"},
            {"id": "tt2:1:1", "season": 1, "episode": 1, "title": "One", "released": "2999-01-01"},
            {"id": "tt2:2:1", "season": 2, "episode": 1, "title": "Two", "released": "2999-01-01"},
        ]
        prepared = {
            "series": {"title": "Show"}, "target": {"libraryId": "shows", "libraryName": "TV shows"},
            "episodes": [
                {"id": "tt2:0:1", "season": 0, "episode": 1, "title": "Special", "status": "ready"},
                {"id": "tt2:1:1", "season": 1, "episode": 1, "title": "One", "status": "ready"},
                {"id": "tt2:2:1", "season": 2, "episode": 1, "title": "Two", "status": "ready"},
            ],
            "listing": {"complete": True},
        }
        page = title(
            SHOW, me={"child": False}, meta={"name": "Show", "videos": videos}, sources=[stream()],
            source_profiles=RULES, settings=SETTINGS, libraries=LIBS, stream_sources=[], prepare_bulk=prepared,
        )
        self.settled(page)
        page.onClick(26)
        self.assertTrue(until(lambda: "Season… · 2" in labels(page)), labels(page))
        self.assertIn("All episodes · 2", labels(page))
        press(page, "Season… · 2")
        self.assertEqual(panel(page).title, "Seasons")
        self.assertEqual(labels(page), ["Season 1 · 1", "Season 2 · 1"])
        press(page, "Season 2 · 1")
        self.assertEqual(panel(page).title, "Download settings")
        self.assertIn("Add 1 episode to queue", labels(page))

    def test_a_prepare_failure_is_named_and_disables_add(self):
        videos = [{"id": "tt2:1:1", "season": 1, "episode": 1, "title": "One", "released": "2020-01-01"}]
        page = title(
            SHOW, me={"child": False}, meta={"name": "Show", "videos": videos}, sources=[stream()],
            source_profiles=RULES, settings=SETTINGS, libraries=LIBS, stream_sources=[],
            prepare_bulk=ApiError(403, "err.selectionUpgradeRequired", "This download rule needs a newer server."),
        )
        self.settled(page)
        page.onClick(26)
        self.assertTrue(until(lambda: any(call[0] == "prepare_bulk" for call in page.client.asked)))
        self.assertTrue(until(lambda: "All episodes" in labels(page)), labels(page))
        press(page, "All episodes")
        self.assertIn("This download rule needs a newer server.", panel(page).note)
        add = label_options(page)["Add 0 episodes to queue"]
        self.assertTrue(add["off"])

    def test_skipped_reasons_and_an_incomplete_list_can_be_retried(self):
        videos = [
            {"id": "tt2:1:1", "season": 1, "episode": 1, "title": "One", "released": "2020-01-01"},
            {"id": "tt2:1:2", "season": 1, "episode": 2, "title": "Two", "released": "2999-01-01"},
        ]
        calls = []

        def prepare(body):
            calls.append(body)
            return {
                "series": {"title": "Show"}, "target": {"libraryId": "shows", "libraryName": "TV shows"},
                "episodes": [
                    {"id": "tt2:1:1", "season": 1, "episode": 1, "title": "One", "status": "ready"},
                    {"id": "tt2:1:2", "season": 1, "episode": 2, "title": "Two", "status": "unreleased"},
                ],
                "listing": {"complete": len(calls) > 1},
            }

        page = title(
            SHOW, me={"child": False}, meta={"name": "Show", "videos": videos}, sources=[stream()],
            source_profiles=RULES, settings=SETTINGS, libraries=LIBS, stream_sources=[], prepare_bulk=prepare,
        )
        self.settled(page)
        page.onClick(26)
        self.assertTrue(until(lambda: "All episodes · 1" in labels(page)), labels(page))
        press(page, "All episodes · 1")
        self.assertIn("The episode list could not be read completely.", panel(page).note)
        self.assertIn("Try again", labels(page))
        self.assertIn("Skipped (1)", labels(page))
        press(page, "Skipped (1)")
        self.assertEqual(labels(page), ["Back", "S01E02 · Two · not released yet"])
        press(page, "Back")
        press(page, "Try again")
        self.assertTrue(until(lambda: len(calls) == 2))
        self.assertTrue(until(lambda: "The episode list could not be read completely." not in panel(page).note))
        self.assertEqual(labels(page)[-1], "Add 1 episode to queue")

    def test_a_remote_film_copies_its_exact_version_to_the_projected_library(self):
        source = remote_stream(
            "s1", "m1", downloadLibraryId="films", downloadTarget={"libraryId": "films"},
            behaviorHints={"videoSize": 2_000_000_000},
        )
        page = title(
            {"name": "Card", "page": ("remote", "lib", "m1")}, me={"child": False},
            remote_item={"id": "m1", "type": "movie", "name": "Remote Film", "year": 1999},
            remote_state={"position": 0, "duration": 0}, remote_sources=[source], libraries=LIBS,
            download={"id": "job", "status": "queued"},
        )
        self.assertTrue(until(lambda: page.getProperty("state") == "ready" and page.getProperty("star")), page.properties)
        self.assertTrue(until(lambda: page.getProperty("library") == "1"), page.properties)
        page.onClick(26)
        self.assertTrue(until(lambda: labels(page) == ["Films", "Everything"]), labels(page))
        self.assertEqual(panel(page).title, "To library")
        press(page, "Films")
        self.assertTrue(until(lambda: any(call[0] == "download" for call in page.real.asked)))
        body = next(call[1] for call in page.real.asked if call[0] == "download")
        self.assertEqual(body, {
            "title": "Remote Film", "sourceId": "s1",
            "media": {"kind": "movie", "title": "Remote Film", "year": 1999},
        })
        self.assertTrue(until(lambda: not page.side_open()))

    def test_a_remote_film_needs_the_servers_copy_right_and_an_adult_account(self):
        denied = remote_stream(capabilities={"downloadToLibrary": False})
        for more in (
            {"me": {"child": False}, "remote_sources": [denied]},
            {"me": {"child": True}, "remote_sources": [remote_stream()]},
        ):
            page = title(
                {"name": "Card", "page": ("remote", "lib", "m1")},
                remote_item={"id": "m1", "type": "movie", "name": "Remote Film"},
                remote_state={"position": 0, "duration": 0}, libraries=LIBS, **more,
            )
            self.assertTrue(until(lambda current=page: current.getProperty("state") == "ready" and current.getProperty("star")), page.properties)
            self.assertTrue(until(lambda current=page: current._account_known), page.properties)
            time.sleep(0.05)
            self.assertEqual(page.getProperty("library"), "")

    def remote_series(self, sources, prepared, **more):
        episodes = [
            {"id": "e1", "type": "episode", "name": "Part 1", "season": 1, "episode": 1},
            {"id": "e2", "type": "episode", "name": "Part 2", "season": 1, "episode": 2},
        ]
        series = {"id": "show", "type": "series", "name": "Show"}

        def remote_item(library_id, item_id):
            if item_id == "show":
                return series
            return dict(next(one for one in episodes if one["id"] == item_id), seriesId="show")

        answers = dict(
            me={"child": False}, remote_item=remote_item, remote_episodes={"items": episodes},
            remote_state={"position": 0, "duration": 1000, "watched": False, "favorite": False},
            remote_sources=sources, source_profiles=RULES, settings=SETTINGS, libraries=LIBS,
            addons=[], stream_sources=[], prepare_bulk=prepared,
        )
        answers.update(more)
        return title({"name": "Part 2", "page": ("remote", "lib", "e2")}, **answers)

    def test_a_remote_series_prepares_and_downloads_with_its_media_server_origin(self):
        prepared = {
            "origin": "remote", "series": {"title": "Show"},
            "target": {"libraryId": "shows", "libraryName": "TV shows"},
            "episodes": [
                {"id": "remote:vlib:e1", "season": 1, "episode": 1, "title": "Part 1", "remoteItemId": "e1", "status": "ready"},
                {"id": "remote:vlib:e2", "season": 1, "episode": 2, "title": "Part 2", "remoteItemId": "e2", "status": "ready"},
            ],
            "listing": {"complete": True},
        }
        page = self.remote_series([remote_stream("s1", "e2")], prepared, download_bulk={"added": 2, "skipped": 0})
        self.assertTrue(until(lambda: page.getProperty("state") == "ready" and page.getProperty("star")), page.properties)
        self.assertTrue(until(lambda: page.getProperty("library") == "1"), page.properties)
        page.onClick(26)
        self.assertTrue(until(lambda: "All episodes · 2" in labels(page)), labels(page))
        self.assertIn("This episode", labels(page))
        self.assertNotIn("From this episode on", labels(page))
        prepare = next(call[1] for call in page.real.asked if call[0] == "prepare_bulk")
        self.assertEqual(prepare, {
            "scope": "series", "specials": True, "title": "Show",
            "selection": {"profile": {"profileId": "smaller", "revision": 4}},
            "origin": {"kind": "remote", "libraryId": "lib", "seriesItemId": "show"},
        })
        press(page, "All episodes · 2")
        self.assertIn("Library · TV shows", labels(page))
        press(page, "Add 2 episodes to queue")
        self.assertTrue(until(lambda: any(call[0] == "download_bulk" for call in page.real.asked)))
        body = next(call[1] for call in page.real.asked if call[0] == "download_bulk")
        self.assertEqual(body, {
            "title": "Show", "type": "series",
            "episodes": [
                {"id": "remote:vlib:e1", "season": 1, "episode": 1, "title": "Part 1", "remoteItemId": "e1"},
                {"id": "remote:vlib:e2", "season": 1, "episode": 2, "title": "Part 2", "remoteItemId": "e2"},
            ],
            "selection": {"profile": {"profileId": "smaller", "revision": 4}},
            "media": {"id": "show", "metaType": "series"},
            "origin": {"kind": "remote", "libraryId": "lib", "seriesItemId": "show"},
        })

    def test_a_remote_series_copies_one_episode_as_its_exact_native_item(self):
        prepared = {
            "series": {"title": "Show"}, "target": {"libraryId": "shows", "libraryName": "TV shows"},
            "episodes": [
                {"id": "remote:vlib:e1", "season": 1, "episode": 1, "title": "Part 1", "remoteItemId": "e1", "status": "ready"},
                {"id": "remote:vlib:e2", "season": 1, "episode": 2, "title": "Part 2", "remoteItemId": "e2", "status": "ready"},
            ],
            "listing": {"complete": True},
        }
        sources = [
            remote_stream("small", "e2", name="1080p", downloadLibraryId="shows",
                          downloadTarget={"libraryId": "shows"}, behaviorHints={"videoSize": 1_000_000_000}),
            remote_stream("large", "e2", name="4K", downloadLibraryId="shows",
                          downloadTarget={"libraryId": "shows"}, behaviorHints={"videoSize": 4_000_000_000}),
        ]
        page = self.remote_series(sources, prepared, download={"id": "job", "status": "queued"})
        self.assertTrue(until(lambda: page.getProperty("state") == "ready" and page.getProperty("star")), page.properties)
        page.onClick(26)
        self.assertTrue(until(lambda: "This episode" in labels(page)), labels(page))
        press(page, "This episode")
        self.assertTrue(until(lambda: panel(page) and panel(page).title == "Versions"), panel(page).title if panel(page) else "")
        self.assertEqual(labels(page), ["1080p · 1.0 GB", "4K · 4.0 GB"])
        press(page, "1080p · 1.0 GB")
        self.assertEqual(panel(page).title, "To library")
        press(page, "TV shows")
        self.assertTrue(until(lambda: any(call[0] == "download" for call in page.real.asked)))
        body = next(call[1] for call in page.real.asked if call[0] == "download")
        self.assertEqual(body, {
            "title": "Show · S1 · E2", "sourceId": "small",
            "media": {
                "kind": "episode", "title": "Show", "season": 1, "episode": 2, "episodeTitle": "Part 2",
            },
        })

    def test_a_remote_series_is_offered_without_a_direct_copy_right_but_not_to_a_child(self):
        prepared = {
            "series": {"title": "Show"}, "target": {"libraryId": "shows", "libraryName": "TV shows"},
            "episodes": [
                {"id": "remote:vlib:e2", "season": 1, "episode": 2, "title": "Part 2", "remoteItemId": "e2", "status": "ready"},
            ],
            "listing": {"complete": True},
        }
        denied = remote_stream("s1", "e2", capabilities={"downloadToLibrary": False})
        page = self.remote_series([denied], prepared)
        self.assertTrue(until(lambda: page.getProperty("state") == "ready" and page.getProperty("star")), page.properties)
        self.assertTrue(until(lambda: page.getProperty("library") == "1"), page.properties)
        page.onClick(26)
        self.assertTrue(until(lambda: "This episode" in labels(page)), labels(page))
        press(page, "This episode")
        self.assertTrue(until(lambda: labels(page) == ["Downloads are disabled for this server account."]), labels(page))
        self.assertFalse(any(call[0] == "download" for call in page.real.asked))

        child = self.remote_series([remote_stream("s1", "e2")], prepared, me={"child": True})
        self.assertTrue(until(lambda: child.getProperty("state") == "ready" and child.getProperty("star")), child.properties)
        self.assertTrue(until(lambda: child._account_known), child.properties)
        time.sleep(0.05)
        self.assertEqual(child.getProperty("library"), "")

    def test_follow_setup_defaults_to_my_language_and_sends_start_wait_and_library(self):
        videos = [
            {"id": "tt2:1:%d" % number, "season": 1, "episode": number, "title": "Episode %d" % number,
             "released": "2020-01-%02d" % number}
            for number in range(1, 7)
        ]
        created = []
        patches = []

        def follow(body):
            created.append(body)
            return {"id": "f1", "type": "series", "metaId": "tt2", "name": "Show", "enabled": True}

        def update(own, patch):
            patches.append((own, patch))
            return {"id": own, "type": "series", "metaId": "tt2", "name": "Show", "enabled": True,
                    "autoDownload": patch.get("autoDownload")}

        page = title(
            SHOW, me={"child": False}, meta={"name": "Show", "poster": "/p", "videos": videos},
            follow_by_meta=None, source_profiles=[
                profile("balanced", "rules.preset.balanced"),
                profile("my-language", "rules.preset.myLanguage", revision=4, waits=True),
            ],
            settings={"uiLanguage": "en", "audioLanguage": "en"}, libraries=LIBS, positions=[],
            follow=follow, update_follow=update,
        )
        self.settled(page)
        page.onClick(29)
        self.assertTrue(until(lambda: "Only tell me about new episodes" in labels(page)), labels(page))
        press(page, "Download new episodes automatically")
        self.assertTrue(until(lambda: "Follow and download" in labels(page)), labels(page))
        mine = labels(page).index("My language only")
        self.assertEqual(page.getControl(90).items[mine].properties.get("on"), "1")
        self.assertIn("Library · TV shows", labels(page))
        press(page, "Wait for audio in English · 2 days")
        press(page, "7 days")
        self.assertIn("Wait for audio in English · 7 days", labels(page))

        press(page, "Where to start")
        press(page, "Keep episodes ready from where I am watching")
        press(page, "5 episodes")
        back(page)
        self.assertIn(("Where to start", "5 episodes ahead of viewing"),
                      [(one.label, one.label2) for one in page.getControl(90).items])
        self.assertTrue(until(lambda: "5 already released episodes will download now." in panel(page).note))
        press(page, "Follow and download")
        self.assertTrue(until(lambda: patches))
        self.assertEqual(created, [{"type": "series", "id": "tt2", "name": "Show", "poster": "/p"}])
        self.assertEqual(patches, [("f1", {"autoDownload": {
            "startMode": "ahead", "aheadCount": 5, "graceDays": 7,
            "selection": {"profile": {"profileId": "my-language", "revision": 4}},
            "target": {"libraryId": "shows"},
        }})])
        self.assertTrue(until(lambda: not page.side_open()))
        self.assertIn("New episodes download automatically", Dialog.said)

    def test_follow_status_changes_disables_pauses_and_unfollows_after_a_question(self):
        follow = {
            "id": "f1", "type": "series", "metaId": "tt2", "name": "Show", "enabled": True,
            "nextEpisode": {"season": 1, "episode": 3, "released": "2020-02-01"},
            "downloads": {"queued": 1, "waiting": 2, "completed": 3},
            "autoDownload": {
                "startMode": "ahead", "aheadCount": 4, "graceDays": 2,
                "selection": {"targetSettings": {"libraryId": "shows"}},
                "sourceProfile": {"profileId": "my-language", "revision": 4},
            },
        }
        updates = []

        def update(own, patch):
            updates.append((own, patch))
            if patch.get("autoDownload", "keep") is None:
                return {**follow, "autoDownload": None}
            if "enabled" in patch:
                return {**follow, "enabled": patch["enabled"]}
            return follow

        page = title(
            SHOW, me={"child": False}, source_profiles=[
                profile("balanced", "rules.preset.balanced"),
                profile("my-language", "rules.preset.myLanguage", revision=4, waits=True),
            ], settings={"uiLanguage": "en", "audioLanguage": "en"}, libraries=LIBS,
            follow_by_meta=follow, update_follow=update, unfollow=None,
        )
        self.settled(page)
        page.onClick(29)
        self.assertTrue(until(lambda: "Stop automatic downloads" in labels(page)), labels(page))
        self.assertIn("4 episodes ahead of viewing, into TV shows", panel(page).note)
        self.assertIn("1 queued · 2 waiting for a source · 3 downloaded", panel(page).note)
        press(page, "Stop automatic downloads")
        self.assertTrue(until(lambda: updates and updates[0][1] == {"autoDownload": None}))
        self.assertTrue(until(lambda: "Download new episodes automatically…" in labels(page)))
        press(page, "Pause following · Off")
        self.assertTrue(until(lambda: len(updates) == 2 and updates[1][1] == {"enabled": False}))
        self.assertTrue(until(lambda: "Pause following · On" in labels(page)))
        press(page, "Unfollow")
        self.assertEqual(labels(page), ["Cancel", "Unfollow"])
        self.assertEqual(panel(page).note, "Stop following this series? Downloaded files stay in the library.")
        press(page, "Unfollow")
        self.assertTrue(until(lambda: page.getProperty("followText") == "Follow" and not page.side_open()))

    def test_patch_failure_after_create_keeps_the_follow_and_shows_status(self):
        page = title(
            SHOW, me={"child": False}, follow_by_meta=None,
            source_profiles=[profile("balanced", "rules.preset.balanced")],
            settings={"uiLanguage": "en"}, libraries=LIBS, positions=[],
            follow={"id": "f1", "type": "series", "metaId": "tt2", "name": "Show", "enabled": True},
            update_follow=ApiError(500, "x", "Patch rejected"),
        )
        self.settled(page)
        page.onClick(29)
        self.assertTrue(until(lambda: "Only tell me about new episodes" in labels(page)), labels(page))
        press(page, "Download new episodes automatically")
        press(page, "Follow and download")
        self.assertTrue(until(lambda: "Patch rejected" in panel(page).note), labels(page))
        self.assertEqual(panel(page).title, "Following")
        self.assertEqual(page.getProperty("followText"), "Following")
        self.assertTrue(page.side_open())

    def test_a_follow_removed_elsewhere_opens_the_follow_choices_without_an_error(self):
        follow = {"id": "f1", "type": "series", "metaId": "tt2", "name": "Show", "enabled": True}
        page = title(
            SHOW, me={"child": False}, follow_by_meta=follow,
            update_follow=ApiError(404, "err.notFound", "Follow not found"),
            source_profiles=[], settings={}, libraries=[],
        )
        self.settled(page)
        page.onClick(29)
        self.assertTrue(until(lambda: "Pause following · Off" in labels(page)), labels(page))
        press(page, "Pause following · Off")
        self.assertTrue(until(lambda: "Only tell me about new episodes" in labels(page)), labels(page))
        self.assertEqual(panel(page).note, "")
        self.assertEqual(page.getProperty("followText"), "Follow")

    def test_follow_creation_refusal_is_shown_in_the_choices_panel(self):
        page = title(
            SHOW, me={"child": False}, follow_by_meta=None,
            source_profiles=[profile("balanced", "rules.preset.balanced")], settings={}, libraries=[],
            follow=ApiError(403, "err.followForbidden", "This account may not follow this series."),
        )
        self.settled(page)
        page.onClick(29)
        self.assertTrue(until(lambda: "Only tell me about new episodes" in labels(page)), labels(page))
        press(page, "Only tell me about new episodes")
        self.assertTrue(until(lambda: panel(page).note == "This account may not follow this series."))
        self.assertEqual(page.getProperty("followText"), "Follow")
        self.assertTrue(page.side_open())

    def test_an_account_without_rules_or_a_writable_library_cannot_submit_follow(self):
        page = title(
            SHOW, me={"child": False}, follow_by_meta=None, source_profiles=[],
            settings={"uiLanguage": "en"},
            libraries=[{"id": "read", "name": "Read only", "type": "series", "writable": False}],
            positions=[],
        )
        self.settled(page)
        page.onClick(29)
        self.assertTrue(until(lambda: "Download new episodes automatically" in labels(page)), labels(page))
        press(page, "Download new episodes automatically")
        self.assertIn("Download rules are unavailable. Ask an administrator.", panel(page).note)
        add = label_options(page)["Follow and download"]
        self.assertTrue(add["off"])
        press(page, "Library · Default library")
        self.assertEqual(labels(page), [])
        self.assertEqual(panel(page).note, "No library you can write to takes this kind of title.")

    def test_a_late_follow_patch_does_not_update_the_page(self):
        follow = {"id": "f1", "type": "series", "metaId": "tt2", "name": "Show", "enabled": True}
        gate = threading.Event()

        def update(own, patch):
            gate.wait(3)
            return {**follow, **patch}

        page = title(
            SHOW, me={"child": False}, follow_by_meta=follow, source_profiles=[], settings={}, libraries=[],
            update_follow=update,
        )
        self.settled(page)
        page.onClick(29)
        self.assertTrue(until(lambda: "Pause following · Off" in labels(page)), labels(page))
        press(page, "Pause following · Off")
        page.close()
        gate.set()
        time.sleep(0.1)
        self.assertNotEqual(page.getProperty("followText"), "Paused")

    def test_a_late_follow_preview_does_not_replace_the_chosen_start(self):
        follow = {"id": "f1", "type": "series", "metaId": "tt2", "name": "Show", "enabled": True}
        videos = [
            {"id": "tt2:1:%d" % number, "season": 1, "episode": number, "released": "2020-01-%02d" % number}
            for number in range(1, 5)
        ]
        gate, calls = threading.Event(), []

        def preview(own, mode, season, episode, count):
            calls.append((own, mode, season, episode, count))
            if mode == "new":
                gate.wait(3)
                return 4
            return 2

        page = title(
            SHOW, me={"child": False}, meta={"name": "Show", "videos": videos}, follow_by_meta=follow,
            source_profiles=[profile("balanced", "rules.preset.balanced")],
            settings={"uiLanguage": "en"}, libraries=LIBS, positions=[], follow_preview=preview,
        )
        self.settled(page)
        page.onClick(29)
        self.assertTrue(until(lambda: "Download new episodes automatically…" in labels(page)), labels(page))
        press(page, "Download new episodes automatically…")
        self.assertTrue(until(lambda: len(calls) == 1 and calls[0][1] == "new"))
        press(page, "Where to start")
        press(page, "Keep episodes ready from where I am watching")
        press(page, "3 episodes")
        back(page)
        self.assertTrue(until(lambda: len(calls) == 2 and calls[1][1] == "ahead"))
        self.assertTrue(until(lambda: "2 already released episodes will download now." in panel(page).note))
        gate.set()
        time.sleep(0.1)
        self.assertIn("2 already released episodes will download now.", panel(page).note)

    def test_a_late_follow_refresh_does_not_replace_the_newer_panel(self):
        initial = {"id": "f1", "type": "series", "metaId": "tt2", "name": "Show",
                   "downloads": {"queued": 0}}
        stale = {**initial, "downloads": {"queued": 1}}
        fresh = {**initial, "downloads": {"queued": 5}}
        gate, reads = threading.Event(), []

        def read(kind, own):
            reads.append((kind, own))
            if len(reads) == 1:
                return initial
            if len(reads) == 2:
                gate.wait(3)
                return stale
            return fresh

        page = title(
            SHOW, me={"child": False}, follow_by_meta=read, source_profiles=[],
            settings={}, libraries=[], positions=[],
        )
        self.settled(page)
        page.onClick(29)
        self.assertTrue(until(lambda: len(reads) == 2))
        back(page)
        page.onClick(29)
        self.assertTrue(until(lambda: len(reads) == 3))
        self.assertTrue(until(lambda: "5 queued" in panel(page).note), panel(page).note if panel(page) else "")
        gate.set()
        time.sleep(0.1)
        self.assertIn("5 queued", panel(page).note)
        self.assertNotIn("1 queued", panel(page).note)

    def test_a_child_account_is_not_offered_library_or_follow_actions(self):
        page = title(SHOW, me={"child": True}, sources=[stream()], source_profiles=RULES,
                     settings=SETTINGS, libraries=LIBS, stream_sources=[])
        self.settled(page)
        self.assertEqual(page.getProperty("library"), "")
        self.assertEqual(page.getProperty("follow"), "")
        page.onClick(26)
        page.onClick(29)
        self.assertFalse(page.side_open())


def label_options(page):
    return {one["label"]: one for one in panel(page).options or []}


if __name__ == "__main__":
    unittest.main()
