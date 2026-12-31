import threading
import unittest
from unittest import mock

from . import fake_kodi

fake_kodi.install()

from lib import playing  # noqa: E402
from lib.api import ApiError  # noqa: E402
from lib.playback import Report  # noqa: E402


class Client:
    def __init__(self, settings=None, segments=None, following=None):
        self.settings_answer = settings if settings is not None else {}
        self.segments_answer = segments if segments is not None else {}
        self.following = following
        self.asked, self.saved, self.pinged = [], [], []

    def settings(self):
        self.asked.append(("settings",))
        if isinstance(self.settings_answer, Exception):
            raise self.settings_answer
        return dict(self.settings_answer)

    def intro_segments(self, imdb, season=None, episode=None):
        self.asked.append(("intro_segments", imdb, season, episode))
        if isinstance(self.segments_answer, Exception):
            raise self.segments_answer
        if callable(self.segments_answer):
            return self.segments_answer()
        return self.segments_answer

    def ping(self, playback, paused):
        self.pinged.append((playback, paused))

    def save_progress(self, body):
        self.saved.append(dict(body))

    def stop(self, playback):
        self.asked.append(("stop", playback))

    def library_next(self, source):
        self.asked.append(("library_next", source))
        if isinstance(self.following, Exception):
            raise self.following
        return self.following


class Session:
    def __init__(self, client):
        self.client = client
        self.closing = False
        self.returns = 0
        self.worker = lambda job: job(0)
        self.left = None
        self.watch_result = None

    def leave(self, result):
        self.left = result
        self.closing = True


class Player:
    def __init__(self, runtime):
        self.runtime = runtime
        self.time = 0.0
        self.paused = False
        self.stopped = False
        self.ended = False
        self.seeks = []

    def isPlayingVideo(self):
        return not self.stopped and not self.ended

    def isPlaying(self):
        return self.isPlayingVideo()

    def getPlayingFile(self):
        return "film"

    def getTime(self):
        return self.time

    def getTotalTime(self):
        return self.runtime

    def seekTime(self, target):
        self.seeks.append(target)
        self.time = max(0.0, min(self.runtime, target))
        self.ended = False

    def stop(self):
        self.stopped = True


class Overlay:
    mode = None
    reaction = None
    made = []

    def __init__(self, *args, **kwargs):
        self.command = kwargs["command"]
        self.visible = False
        self.presentations = []
        self.hidden = 0
        Overlay.made.append(self)

    def _made(self, kind, *values):
        self.presentations.append((kind,) + values)
        if self.visible:
            return
        self.visible = True
        if Overlay.reaction:
            if isinstance(Overlay.reaction, tuple):
                self.command(*Overlay.reaction)
            elif kind == "still" and Overlay.reaction == "still":
                self.command("still", "continue")
            else:
                self.command(Overlay.reaction, None)

    def present_skip(self, label):
        self._made("skip", label)

    def present_next(self, title, seconds):
        self._made("next", title, seconds)

    def update_countdown(self, seconds):
        self.presentations.append(("countdown", seconds))

    def present_still(self, title):
        self._made("still", title)

    def hide(self):
        if self.visible:
            self.visible = False
            self.hidden += 1


class WatchCase(unittest.TestCase):
    def setUp(self):
        Overlay.reaction = None
        Overlay.made = []
        self.clock = [0.0]
        self.actions = []
        self.player_runtime = 100.0

    def run_watch(self, client, *, key=None, next_title="", auto_count=0, settings=None,
                  mode="direct", duration=100.0, offset=0.0, react=None, wait_hook=None, audio=False):
        runtime = duration if mode == "direct" else duration - offset
        player = Player(runtime)
        own = Session(client)
        self.clock[0] = 0.0
        Overlay.reaction = react
        opened = {"mode": mode, "duration": duration if mode != "direct" else None}
        if audio:
            opened["audioTracks"] = [{"codec": "ac3"}]
        report = Report(client, "p", {"key": key}, offset=offset)
        report.next_title = next_title
        report.auto_count = auto_count

        def wait(seconds):
            self.clock[0] += seconds
            if not player.paused and not player.stopped and not player.ended:
                player.time = min(runtime, player.time + seconds)
                if player.time >= runtime:
                    player.ended = True
            if wait_hook:
                wait_hook(self.clock[0], player)

        def visibility(what):
            if "Player.Paused" in what:
                return player.paused
            return "fullscreenvideo" in what

        def builtin(what):
            self.actions.append(what)
            if what == "Action(PlayPause)":
                player.paused = not player.paused
            elif what == "Action(Stop)":
                player.stop()

        def overlay(*args, **kwargs):
            return Overlay(*args, **kwargs)

        with mock.patch.object(playing, "Overlay", overlay), \
                mock.patch.object(playing.time, "time", lambda: self.clock[0]), \
                mock.patch.object(playing.monitor, "waitForAbort", wait), \
                mock.patch.object(playing.xbmc, "getCondVisibility", visibility), \
                mock.patch.object(playing.xbmc, "executebuiltin", builtin):
            began = playing.watch(own, player, "film", report, self.clock[0], opened, {})
            report.finish()
        return began, own, player, report, Overlay.made[-1]

    def test_duration_without_progress_requests_conversion(self):
        def stuck(now, player):
            player.time = 0 if now < 20 else player.runtime
        began, _, player, _, _ = self.run_watch(Client(), wait_hook=stuck)
        self.assertFalse(began)
        self.assertTrue(player.failed and player.stopped)

    def test_a_long_pause_is_not_a_stall(self):
        def pause(now, player):
            player.paused = now < 25
        began, _, player, _, _ = self.run_watch(Client(), wait_hook=pause)
        self.assertTrue(began)
        self.assertFalse(player.stopped)

    def test_missing_expected_audio_requests_conversion(self):
        with mock.patch.object(Player, "getAvailableAudioStreams", return_value=[], create=True), \
                mock.patch.object(playing.xbmc, "getInfoLabel", return_value=""):
            began, _, player, _, _ = self.run_watch(Client(), audio=True)
            self.assertFalse(began)
            self.assertTrue(player.failed and player.stopped)
            self.assertTrue(self.run_watch(Client())[0])

    def test_a_skip_button_seeks_past_the_segment(self):
        client = Client({"upNextAt": "end", "skipSegmentsAuto": False}, {"intro": {"start": 5, "end": 30}})
        began, _, player, _, overlay = self.run_watch(client, key="movie:tt12345", react="select")
        self.assertTrue(began)
        self.assertEqual(player.seeks, [30])
        self.assertEqual([one[0] for one in overlay.presentations if one[0] == "skip"], ["skip"])

    def test_a_converted_film_offers_no_skip_it_cannot_do(self):
        for automatic in (True, False):
            client = Client({"upNextAt": "end", "skipSegmentsAuto": automatic},
                            {"intro": {"start": 605, "end": 900}})
            _, _, player, _, overlay = self.run_watch(
                client, key="movie:tt12345", mode="converting", duration=10000, offset=600, react="select")
            self.assertEqual((player.seeks, overlay.presentations), ([], []))

    def test_automatic_skip_seeks_once_and_never_shows_the_button(self):
        client = Client({"upNextAt": "end", "skipSegmentsAuto": True},
                        {"intro": {"start": 5, "end": 15}})
        began, _, player, _, overlay = self.run_watch(client, key="movie:tt12345")
        self.assertTrue(began)
        self.assertEqual(player.seeks, [15])
        self.assertNotIn("skip", [one[0] for one in overlay.presentations])

    def test_skip_credits_with_a_next_episode_plays_it_now(self):
        client = Client({"upNextAt": "end", "skipSegmentsAuto": False},
                        {"outro": {"start": 90, "end": 100}})
        began, own, player, _, overlay = self.run_watch(
            client, key="movie:tt12345", next_title="Next", react="select")
        self.assertTrue(began)
        self.assertIn(("skip", "Skip credits"), overlay.presentations)
        self.assertEqual(own.watch_result, {"kind": "next", "automatic": False})
        self.assertTrue(player.stopped)
        self.assertEqual(player.seeks, [])

    def test_skip_credits_without_a_next_episode_seeks_to_the_end(self):
        client = Client({"upNextAt": "end", "skipSegmentsAuto": True},
                        {"outro": {"start": 90, "end": 100}})
        began, own, player, _, overlay = self.run_watch(
            client, key="movie:tt12345", react="select")
        self.assertTrue(began)
        self.assertIn("skip", [one[0] for one in overlay.presentations])
        self.assertEqual(player.seeks, [100])
        self.assertIsNone(own.watch_result)
        self.assertEqual(client.saved[-1]["position"], 100.0)

    def test_segment_errors_leave_the_film_alone(self):
        client = Client({"upNextAt": "end"}, ApiError(502, "x", "Down"))
        began, _, player, report, overlay = self.run_watch(client, key="movie:tt12345")
        self.assertTrue(began)
        self.assertTrue(player.ended)
        self.assertGreater(report.position, 99)
        self.assertEqual(overlay.presentations, [])

    def test_segments_arriving_late_appear_but_never_delay_the_start(self):
        gate = threading.Event()
        read = threading.Event()

        def segments():
            gate.wait(3)
            read.set()
            return {"intro": {"start": 5, "end": 30}}

        client = Client({"upNextAt": "end", "skipSegmentsAuto": False}, segments)
        own_threads = []

        def worker(job):
            thread = threading.Thread(target=job, args=(0,), daemon=True)
            own_threads.append(thread)
            thread.start()

        client_settings = client
        runtime = Player(100)
        own = Session(client_settings)
        own.worker = worker
        self.clock[0] = 0
        Overlay.reaction = None
        Overlay.made = []
        report = Report(client, "p", {"key": "movie:tt12345"})

        def wait(seconds):
            self.clock[0] += seconds
            if not runtime.paused and not runtime.stopped and not runtime.ended:
                runtime.time = min(100, runtime.time + seconds)
                if runtime.time >= 100:
                    runtime.ended = True
            if self.clock[0] >= 10:
                gate.set()
                read.wait(3)

        with mock.patch.object(playing, "Overlay", lambda *a, **k: Overlay(*a, **k)), \
                mock.patch.object(playing.time, "time", lambda: self.clock[0]), \
                mock.patch.object(playing.monitor, "waitForAbort", wait), \
                mock.patch.object(playing.xbmc, "getCondVisibility",
                                  lambda what: runtime.paused if "Player.Paused" in what else True), \
                mock.patch.object(playing.xbmc, "executebuiltin", lambda what: None):
            playing.watch(own, runtime, "film", report, 0, {"mode": "direct"}, {})
        for thread in own_threads:
            thread.join(3)
        self.assertIn("skip", [one[0] for one in Overlay.made[-1].presentations])

    def test_an_answer_after_the_film_ends_never_appears(self):
        gate = threading.Event()
        client = Client({"upNextAt": "end"}, lambda: gate.wait(3) or {"intro": {"start": 1, "end": 3}})
        threads = []
        runtime = Player(1)
        own = Session(client)

        def worker(job):
            thread = threading.Thread(target=job, args=(0,), daemon=True)
            threads.append(thread)
            thread.start()

        own.worker = worker
        report = Report(client, "p", {"key": "movie:tt12345"})

        def wait(seconds):
            self.clock[0] += seconds
            if not runtime.ended:
                runtime.time += seconds
                runtime.ended = runtime.time >= 1

        with mock.patch.object(playing, "Overlay", lambda *a, **k: Overlay(*a, **k)), \
                mock.patch.object(playing.time, "time", lambda: self.clock[0]), \
                mock.patch.object(playing.monitor, "waitForAbort", wait), \
                mock.patch.object(playing.xbmc, "getCondVisibility",
                                  lambda what: runtime.paused if "Player.Paused" in what else True), \
                mock.patch.object(playing.xbmc, "executebuiltin", lambda what: None):
            playing.watch(own, runtime, "film", report, 0, {"mode": "direct"}, {})
        gate.set()
        for thread in threads:
            thread.join(3)
        self.assertEqual(Overlay.made[-1].presentations, [])
        self.assertFalse(Overlay.made[-1].visible)

    def test_settings_arriving_after_the_point_offer_the_next_episode(self):
        gate = threading.Event()
        read = threading.Event()

        class SlowClient(Client):
            def settings(self):
                gate.wait(3)
                read.set()
                return {"upNextAt": "sec30", "stillWatching": "off"}

        client = SlowClient()
        threads = []
        runtime = Player(100)
        own = Session(client)
        report = Report(client, "p", {"key": "file:a.mkv"})
        report.next_title = "Next"
        report.auto_count = 0

        def worker(job):
            thread = threading.Thread(target=job, args=(0,), daemon=True)
            threads.append(thread)
            thread.start()

        own.worker = worker

        def wait(seconds):
            self.clock[0] += seconds
            if not runtime.paused and not runtime.stopped and not runtime.ended:
                runtime.time = min(100, runtime.time + seconds)
                if runtime.time >= 100:
                    runtime.ended = True
            if self.clock[0] >= 80:
                gate.set()
                read.wait(3)

        with mock.patch.object(playing, "Overlay", lambda *a, **k: Overlay(*a, **k)), \
                mock.patch.object(playing.time, "time", lambda: self.clock[0]), \
                mock.patch.object(playing.monitor, "waitForAbort", wait), \
                mock.patch.object(playing.xbmc, "getCondVisibility",
                                  lambda what: runtime.paused if "Player.Paused" in what else True), \
                mock.patch.object(playing.xbmc, "executebuiltin", lambda what: None):
            playing.watch(own, runtime, "film", report, 0, {"mode": "direct"}, {})
        for thread in threads:
            thread.join(3)
        self.assertEqual(own.watch_result, {"kind": "next", "automatic": True})
        self.assertEqual(Overlay.made[-1].presentations[0], ("next", "Next", 5))

    def test_a_next_library_file_is_named_from_its_lookup(self):
        client = Client({"upNextAt": "end"}, following={"path": "/series/two.mkv", "title": ""})
        info = playing.PlaybackInfo(next_source="source-one")
        info.read(client, None)
        self.assertEqual(info.snapshot()[2], "two.mkv")
        self.assertEqual(client.asked[-1], ("library_next", "source-one"))

        client = Client({"upNextAt": "end"}, following={"path": "/series/three.mkv", "title": "Three"})
        info = playing.PlaybackInfo(next_source="source-two")
        info.read(client, None)
        self.assertEqual(info.snapshot()[2], "Three")

    def test_a_lost_sign_in_while_reading_the_player_data_is_raised(self):
        client = Client({"upNextAt": "end"}, following=ApiError(401, "x", "Out"))
        info = playing.PlaybackInfo(next_source="source-one")
        with self.assertRaises(ApiError) as caught:
            info.read(client, None)
        self.assertEqual(caught.exception.status, 401)

    def test_a_failed_next_file_lookup_leaves_the_offer_missing(self):
        client = Client({"upNextAt": "end"}, following=ApiError(502, "x", "Down"))
        info = playing.PlaybackInfo(next_source="source-one")
        info.read(client, None)
        self.assertEqual(info.snapshot()[2], "")

    def test_ok_on_the_next_card_plays_now_and_final_save_stays_at_the_offer(self):
        client = Client({"upNextAt": "sec30", "stillWatching": "off"})
        began, own, player, _, overlay = self.run_watch(
            client, next_title="Next", settings=None, react="select")
        self.assertTrue(began)
        self.assertEqual(own.watch_result, {"kind": "next", "automatic": False})
        self.assertTrue(player.stopped)
        self.assertEqual(overlay.presentations[0], ("next", "Next", 5))
        self.assertGreaterEqual(player.time, 70)
        self.assertLess(player.time, 71)
        self.assertTrue(client.saved[-1]["final"])
        self.assertGreaterEqual(client.saved[-1]["position"], 70)
        self.assertLess(client.saved[-1]["position"], 71)

    def test_the_five_second_timer_plays_next_and_reports_the_offer_position(self):
        client = Client({"upNextAt": "sec30", "stillWatching": "off"})
        began, own, player, _, overlay = self.run_watch(client, next_title="Next")
        self.assertTrue(began)
        self.assertEqual(own.watch_result, {"kind": "next", "automatic": True})
        self.assertTrue(player.stopped)
        self.assertIn(("countdown", 0), overlay.presentations)
        self.assertGreaterEqual(player.time, 75)
        self.assertLess(player.time, 76)
        self.assertEqual(client.saved[-1]["final"], True)
        self.assertGreaterEqual(client.saved[-1]["position"], 75)
        self.assertLess(client.saved[-1]["position"], 76)

    def test_kodi_saying_it_cannot_play_the_film_is_a_failure_and_not_a_stop(self):
        client, player = Client(), Player(100.0)
        player.stopped, player.halted = True, True
        report = Report(client, "p", {"key": None})
        with mock.patch.object(playing, "Overlay", Overlay), mock.patch.object(playing.time, "time", lambda: 1.0), \
                mock.patch.object(playing.xbmc, "getCondVisibility", lambda what: "okdialog" in what), \
                mock.patch.object(playing.xbmc, "executebuiltin", self.actions.append):
            began = playing.watch(Session(client), player, "film", report, 0.0, {"mode": "direct"}, {})
        self.assertEqual((began, player.failed, report.left), (False, True, False))
        self.assertEqual(self.actions, ["Dialog.Close(okdialog,true)"])

    def test_a_page_that_left_before_the_picture_stops_the_player(self):
        client, player, here = Client(), Player(0.0), [True]
        report = Report(client, "p", {"key": None})
        report.alive = lambda: here[0]
        with mock.patch.object(playing, "Overlay", Overlay), mock.patch.object(playing.time, "time", lambda: 1.0), \
                mock.patch.object(playing.monitor, "waitForAbort", lambda seconds: here.__setitem__(0, False)), \
                mock.patch.object(playing.xbmc, "getCondVisibility", lambda what: False):
            began = playing.watch(Session(client), player, "film", report, 0.0, {"mode": "direct"}, {})
        self.assertEqual((began, report.left, player.stopped), (False, True, True))

    def test_a_pause_holds_the_countdown(self):
        paused_at = []

        def pause(now, player):
            if player.time >= 72 and not paused_at:
                player.paused = True
                paused_at.append(now)
            elif paused_at and now > paused_at[0] + 60:
                player.paused = False

        client = Client({"upNextAt": "sec30", "stillWatching": "off"})
        _, own, player, _, _ = self.run_watch(client, next_title="Next", wait_hook=pause)
        self.assertEqual(own.watch_result, {"kind": "next", "automatic": True})
        self.assertGreater(self.clock[0], paused_at[0] + 60)
        self.assertGreaterEqual(player.time, 75)
        self.assertLess(player.time, 76)

    def test_a_pause_shows_somebody_is_watching(self):
        def pause(now, player):
            player.touched = player.touched or now > 10

        with mock.patch.object(Player, "touched", False, create=True):
            client = Client({"upNextAt": "sec30", "stillWatching": "3"})
            _, own, _, _, overlay = self.run_watch(client, next_title="Next", auto_count=2, wait_hook=pause)
        self.assertEqual(own.watch_result, {"kind": "next", "automatic": False})
        self.assertNotIn("still", [one[0] for one in overlay.presentations])
        film = playing.Film()
        self.assertFalse(film.touched)
        film.onPlayBackPaused()
        self.assertTrue(film.touched)

    def test_back_declines_once_and_the_film_plays_to_its_end(self):
        client = Client({"upNextAt": "sec30", "stillWatching": "off"})
        began, own, player, _, overlay = self.run_watch(client, next_title="Next", react="back")
        self.assertTrue(began)
        self.assertIsNone(own.watch_result)
        self.assertTrue(player.touched)
        self.assertTrue(player.ended)
        self.assertEqual([one[0] for one in overlay.presentations].count("next"), 1)

    def test_without_a_next_episode_the_point_does_nothing(self):
        client = Client({"upNextAt": "sec30", "stillWatching": "off"})
        began, own, player, _, overlay = self.run_watch(client, next_title="")
        self.assertTrue(began)
        self.assertTrue(player.ended)
        self.assertIsNone(own.watch_result)
        self.assertEqual(overlay.presentations, [])

    def test_still_watching_pauses_before_starting_the_next_episode(self):
        client = Client({"upNextAt": "sec30", "stillWatching": "3"})
        began, own, player, _, overlay = self.run_watch(
            client, next_title="Next", auto_count=2,
            react="still")
        self.assertTrue(began)
        self.assertEqual(own.watch_result, {"kind": "next", "automatic": False})
        self.assertEqual(overlay.presentations[0][0], "still")
        self.assertEqual(self.actions.count("Action(PlayPause)"), 2)
        self.assertTrue(player.stopped)

    def test_back_or_the_play_key_on_still_watching_lets_the_episode_play_on(self):
        def play_key(now, player):
            if now > 75:
                player.paused = False

        for react, hook, presses in (("back", None, 2), (None, play_key, 1)):
            self.actions = []
            client = Client({"upNextAt": "sec30", "stillWatching": "3"})
            _, own, player, _, overlay = self.run_watch(
                client, next_title="Next", auto_count=2, react=react, wait_hook=hook)
            self.assertEqual((own.watch_result, player.ended, player.touched), (None, True, True))
            self.assertEqual(self.actions.count("Action(PlayPause)"), presses)
            self.assertEqual([one[0] for one in overlay.presentations], ["still"])

    def test_stop_on_the_still_watching_prompt_stops_without_playing_next(self):
        client = Client({"upNextAt": "sec30", "stillWatching": "3"})
        began, own, player, _, _ = self.run_watch(
            client, next_title="Next", auto_count=2,
            react=("still", "stop"))
        self.assertTrue(began)
        self.assertEqual(own.watch_result, {"kind": "decline", "automatic": False})
        self.assertTrue(player.stopped)
        self.assertFalse(player.ended)
        self.assertEqual(self.actions, ["Action(PlayPause)"])

    def test_the_overlay_is_closed_when_the_addon_stops(self):
        client = Client({"upNextAt": "end", "skipSegmentsAuto": False},
                        {"intro": {"start": 0, "end": 50}})
        runtime = Player(100)
        own = Session(client)

        def wait(seconds):
            own.closing = True

        with mock.patch.object(playing, "Overlay", lambda *a, **k: Overlay(*a, **k)), \
                mock.patch.object(playing.time, "time", lambda: 0), \
                mock.patch.object(playing.monitor, "waitForAbort", wait), \
                mock.patch.object(playing.xbmc, "getCondVisibility",
                                  lambda what: runtime.paused if "Player.Paused" in what else True), \
                mock.patch.object(playing.xbmc, "executebuiltin", lambda what: None):
            playing.watch(own, runtime, "film", Report(client, "p", {"key": "movie:tt12345"}), 0,
                          {"mode": "direct"}, {})
        self.assertTrue(runtime.stopped)
        self.assertFalse(Overlay.made[-1].visible)


if __name__ == "__main__":
    unittest.main()
