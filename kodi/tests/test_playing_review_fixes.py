"""Regression cases for the confirmed playback review findings."""

import os
import tempfile
import threading
import unittest
from unittest import mock

from . import fake_kodi
from .test_pages import until

from lib import playing, session, subtitles  # noqa: E402
from lib.api import ApiError  # noqa: E402
from lib.playback import RemotePlay, Report  # noqa: E402

CARD = {"name": "Film", "under": "2020", "target": ("file", "a"), "progressKey": "file:a", "series": None}
CHOSEN = {"id": "s", "remote": None}


class Server:
    def __init__(self, opened=None, converted=None):
        self.opened = opened or {"id": "p", "mode": "direct", "url": "/direct"}
        self.converted, self.asked = converted, []

    def play(self, source, capabilities, start):
        self.asked.append(("play", start))
        return self.opened

    def escalate(self, playback, at):
        self.asked.append(("escalate", at))
        if isinstance(self.converted, Exception):
            raise self.converted
        return self.converted

    def url(self, address):
        return "http://box" + address

    def stop(self, playback):
        self.asked.append(("stop", playback))

    def save_progress(self, body):
        self.asked.append(("save", body["position"]))

    def ping(self, playback, paused):
        self.asked.append(("ping",))


class Own:
    closing, returns, ending = False, 0, False

    def __init__(self, client):
        self.client = client


class PlayCase(unittest.TestCase):
    def play(self, client, outcomes, start=0, alive=None):
        """`outcomes` are what `watch` does, one call after another."""
        self.items = []
        calls = list(outcomes)

        def watch(own, player, address, report, asked, opened, settings):
            return calls.pop(0)(player, report)

        class Film(playing.Film):
            def play(own, address, item):
                self.items.append((address, item))

        with mock.patch.object(playing, "watch", watch), mock.patch.object(playing, "Film", Film), \
                mock.patch.object(playing, "audio_settings", lambda: {}), \
                mock.patch.object(playing.xbmc, "Player", lambda: mock.Mock(isPlaying=lambda: False)):
            return playing.play(Own(client), CARD, CHOSEN, start, alive)

    CONVERTED = {"id": "p", "mode": "transcode", "url": "/converted", "offset": 600, "duration": 6000}

    @staticmethod
    def broken(player, report):
        player.onPlayBackError()
        return False

    @staticmethod
    def ended(player, report):
        player.onPlayBackEnded()
        return True

    def test_the_title_reaches_kodi_19_too(self):
        class Old:
            pass

        class New:
            def setTitle(self, title):
                self.title = title

        for tag in (Old(), New()):
            with mock.patch.object(fake_kodi.ListItem, "getVideoInfoTag", lambda own: tag, create=True):
                self.assertTrue(self.play(Server(), [self.ended]))
            item = self.items[0][1]
            self.assertEqual(getattr(tag, "title", None) or item.info["video"]["title"], "Film 2020")

    def test_what_kodi_cannot_play_is_converted_once_from_the_same_place(self):
        client = Server(converted=self.CONVERTED)
        self.assertTrue(self.play(client, [self.broken, self.ended], 600))
        self.assertEqual([address for address, _ in self.items], ["http://box/direct", "http://box/converted"])
        self.assertEqual([item.properties.get("StartOffset") for _, item in self.items], ["600", None])
        self.assertEqual(client.asked, [("play", 600), ("escalate", 600), ("stop", "p")])

        client = Server(converted=self.CONVERTED)
        with self.assertRaises(playing.Refused):
            self.play(client, [self.broken, self.broken], 600)
        self.assertEqual([one[0] for one in client.asked], ["play", "escalate", "stop"])

        with self.assertRaises(playing.Refused):
            self.play(Server(converted=ApiError(502, "x", "Down")), [self.broken])

    def test_a_place_kept_from_a_longer_version_starts_a_shorter_one_from_its_beginning(self):
        client = Server()
        client.play = lambda source, capabilities, start: {"id": "p", "mode": "direct", "url": "/direct", "duration": 500}
        self.play(client, [self.ended], 600)
        self.assertIsNone(self.items[0][1].properties.get("StartOffset"))

    def test_a_film_that_breaks_goes_on_converted_where_it_broke(self):
        def breaks(player, report):
            for now in range(30):
                report.tick(now, 1000 + now, 6000, False)
            player.onPlayBackError()
            return True

        def goes_on(player, report):
            report.tick(100, 0, 6000, False)
            self.assertEqual(report.position, 1029)
            return True

        client = Server(converted=dict(self.CONVERTED, offset=1029))
        self.assertFalse(self.play(client, [breaks, goes_on], 1000))
        self.assertIn(("escalate", 1029), client.asked)

    def test_a_film_stopped_before_its_picture_is_neither_converted_nor_refused(self):
        def stopped(player, report):
            report.left = True
            return False

        client = Server(converted=self.CONVERTED)
        with self.assertRaises(playing.Left):
            self.play(client, [stopped])
        self.assertEqual([one[0] for one in client.asked], ["play", "stop"])

    def test_a_page_that_left_starts_nothing_and_gives_the_playback_back(self):
        client, here = Server(), [True]
        answer = client.play

        def play(*args):
            here[0] = False
            return answer(*args)

        client.play = play
        with self.assertRaises(playing.Left):
            self.play(client, [], alive=lambda: here[0])
        self.assertEqual((self.items, client.asked), ([], [("play", 0), ("stop", "p")]))

    def test_another_title_need_not_wait_for_a_start_nobody_wants(self):
        gate, started, here = threading.Event(), [], [True]

        def play(own, wanted, chosen, start, alive=None):
            started.append(wanted)
            if wanted == "first":
                gate.wait(3)
            return True

        with mock.patch.object(session, "play", play):
            own = session.Session(None, None)
            own.play("first", None, alive=lambda: here[0])
            self.assertTrue(until(lambda: started == ["first"]))
            self.assertTrue(own.opening())
            here[0] = False
            self.assertFalse(own.opening())
            own.play("second", None)
            gate.set()
            self.assertTrue(until(lambda: started == ["first", "second"]))

    def test_a_copied_film_is_timed_from_where_it_really_begins(self):
        for opened, begins in (({"mode": "remux", "offset": 607, "streamStart": 600}, 600), ({"mode": "remux", "offset": 607}, 607),
                               ({"mode": "remux", "offset": 607, "streamStart": 0}, 0), ({"mode": "direct", "offset": 607}, 0)):
            self.assertEqual(playing._begins(opened), begins)


class ReportCase(unittest.TestCase):
    class Client:
        def __init__(self, **errors):
            self.errors, self.asked = errors, []

        def _ask(self, name, *args):
            self.asked.append((name,) + args)
            if name in self.errors:
                raise ApiError(self.errors[name], "x", "No")

        def ping(self, playback, paused):
            self._ask("ping")

        def save_remote_state(self, library, item, patch):
            self._ask("save", patch["position"])

        def save_progress(self, body):
            self._ask("save", body["position"])

        def remote_playing(self, library, item, body):
            self._ask("playing", body["position"])

        def stop(self, playback):
            self._ask("stop")

    def test_a_slow_start_never_saves_the_beginning(self):
        for paused in (True, False):
            client = self.Client()
            report = Report(client, "p", {"title": "Film"}, 1200, play=RemotePlay("lib", "item", "v", 1200))
            for now in range(60):
                report.tick(now, 0, 6000, paused)
            report.finish()
            self.assertEqual([one for one in client.asked if one[0] == "save"], [])
            self.assertEqual({one[1] for one in client.asked if one[0] == "playing"}, {1200})

    def test_a_film_really_played_from_the_beginning_is_saved(self):
        client = self.Client()
        report = Report(client, "p", {"key": "movie:tt1"}, 1200)
        for now in range(60):
            report.tick(now, now, 6000, False)
        report.finish()
        self.assertEqual(client.asked[-2:], [("save", 59), ("stop",)])

    def test_a_lost_sign_in_ends_every_report_and_a_lost_playback_only_its_pings(self):
        client = self.Client(ping=401)
        report = Report(client, "p", {"title": "Film"}, play=RemotePlay("lib", "item", "v", 0))
        for now in range(0, 200, 5):
            report.tick(now, now, 6000, False)
        report.finish()
        self.assertEqual([one[0] for one in client.asked].count("ping"), 1)
        self.assertEqual([one for one in client.asked[[one[0] for one in client.asked].index("ping") + 1:]], [])

        client = self.Client(ping=404)
        report = Report(client, "p", {"key": "movie:tt1"})
        for now in range(0, 200, 5):
            report.tick(now, now, 6000, False)
        report.finish()
        self.assertEqual([one[0] for one in client.asked].count("ping"), 1)
        self.assertGreater([one[0] for one in client.asked].count("save"), 10)


class SubtitlesCase(unittest.TestCase):
    def test_a_late_answer_stays_out_of_the_next_plays_subtitles(self):
        gate = threading.Event()

        class Client:
            def __init__(self, data, wait=False):
                self.data, self.wait = data, wait

            def json(self, path):
                return {"subtitleLanguage": "en"}

            def subtitles(self, kind, own):
                return [{"lang": "en", "subtitleId": "1"}]

            def subtitle(self, own, language, offset):
                if self.wait:
                    gate.wait(3)
                return self.data

        with tempfile.TemporaryDirectory() as folder, mock.patch.object(subtitles, "FOLDER", os.path.join(folder, "s")), \
                mock.patch.object(subtitles, "WAIT", 0.3), mock.patch.object(subtitles.xbmc, "convertLanguage", lambda *_: "en", create=True), \
                mock.patch.object(subtitles.xbmc, "ISO_639_1", 0, create=True):
            self.assertEqual(subtitles.Subtitles(Client(b"first", True), "series", "a").files(0), [])
            paths = subtitles.Subtitles(Client(b"second"), "series", "b").files(0)
            before = set(threading.enumerate())
            gate.set()
            for one in before - {threading.current_thread()}:
                one.join(0.5)
            self.assertEqual(len(paths), 1)
            with open(paths[0], "rb") as file:
                self.assertEqual(file.read(), b"second")


if __name__ == "__main__":
    unittest.main()
