import json
import os
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import unittest
import xml.dom.minidom
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from socketserver import TCPServer
from unittest import mock

import build
from lib import model, picture, stream
from lib.api import ApiError, Client, normalize_address
from lib.playback import Report
from lib.sources import Search


class Server:
    """A stand-in for the app: answers from `answers` and remembers what it was asked."""

    def __init__(self, answers):
        self.seen = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def answer(self):
                length = int(self.headers.get("content-length") or 0)
                body = self.rfile.read(length)
                outer.seen.append((self.command, self.path, self.headers.get("cookie"), body))
                status, headers, data = answers.get(self.path, (404, {}, {"error": "x", "messageKey": "err.none"}))
                self.send_response(status)
                for name, value in headers.items():
                    self.send_header(name, value)
                data = json.dumps(data).encode() if data is not None else b""
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            do_GET = do_POST = do_DELETE = answer

            def log_message(self, *args):
                pass

        # The plain one looks its own name up, which can take seconds.
        class Quick(HTTPServer):
            def server_bind(self):
                TCPServer.server_bind(self)
                self.server_name, self.server_port = self.server_address

        self.http = Quick(("127.0.0.1", 0), Handler)
        self.base = "http://127.0.0.1:%d" % self.http.server_port
        threading.Thread(target=self.http.serve_forever, daemon=True).start()

    def close(self):
        self.http.shutdown()
        self.http.server_close()


class ClientTest(unittest.TestCase):
    def serve(self, answers):
        server = Server(answers)
        self.addCleanup(server.close)
        return server

    def test_addresses(self):
        self.assertEqual(normalize_address(" 192.168.1.10:8090/ "), "http://192.168.1.10:8090")
        self.assertEqual(normalize_address("https://films.example/app"), "https://films.example/app")
        for bad in ("", None, "ftp://nas", "http://", "http://me:secret@nas", "http://nas:port", "http://nas/?a=1", "192.168.1. 10:8090"):
            self.assertIsNone(normalize_address(bad), bad)

    def test_the_cookie_is_kept_for_its_own_server_only(self):
        server = self.serve({"/api/auth/me": (200, {"Set-Cookie": "session=abc; Path=/; HttpOnly"}, {"id": "a"})})
        with tempfile.TemporaryDirectory() as folder:
            file = os.path.join(folder, "session.json")
            Client(server.base, file).me()
            self.assertEqual(stat.S_IMODE(os.stat(file).st_mode), 0o600)
            again = Client(server.base, file)
            again.me()
            self.assertEqual(server.seen[-1][2], "session=abc")
            self.assertFalse(Client("http://127.0.0.1:1", file).signed_in)
            again.forget()
            self.assertFalse(os.path.exists(file))

    def test_the_cookie_does_not_follow_a_redirect_to_another_host(self):
        other = self.serve({"/x": (200, {}, {})})
        server = self.serve({
            "/api/auth/me": (200, {"Set-Cookie": "session=abc"}, {}),
            "/api/home": (302, {"Location": other.base + "/x"}, None),
        })
        client = Client(server.base)
        client.me()
        with self.assertRaises(ApiError) as caught:
            client.home()
        self.assertEqual(caught.exception.key, "redirect")
        self.assertEqual(other.seen, [])

    def test_outside_addresses_are_never_asked(self):
        client = Client("http://nas:8090")
        self.assertEqual(client.url("/api/image/1"), "http://nas:8090/api/image/1")
        for outside in ("https://images.example/1.jpg", "//images.example/1.jpg", "http://nas:9/1"):
            self.assertIsNone(client.url(outside), outside)
            with self.assertRaises(ApiError):
                client.raw(outside)

    def test_errors_carry_the_servers_key(self):
        server = self.serve({"/api/auth/me": (401, {}, {"error": "Not signed in.", "messageKey": "err.notSignedIn"})})
        with self.assertRaises(ApiError) as caught:
            Client(server.base).me()
        self.assertEqual((caught.exception.status, caught.exception.key), (401, "err.notSignedIn"))
        with self.assertRaises(ApiError) as caught:
            Client("http://127.0.0.1:1").status()
        self.assertEqual(caught.exception.status, 0)

    def test_the_sign_in_page_of_a_hotel_is_not_our_server(self):
        server = self.serve({"/api/auth/me": (401, {}, None)})
        with self.assertRaises(ApiError) as caught:
            Client(server.base).me()
        self.assertEqual((caught.exception.status, caught.exception.key), (0, "not-the-app"))

    def test_person_calls_use_the_server_routes(self):
        client = Client("http://nas:8090")
        with mock.patch.object(client, "json", return_value={"id": 138}) as ask:
            self.assertEqual(client.person(138), {"id": 138})
            self.assertEqual(client.person_title("series", 12), {"id": 138})
        self.assertEqual([call.args[0] for call in ask.call_args_list],
                         ["/api/person/138", "/api/person/title/series/12"])

    def test_an_answer_that_breaks_off_or_is_not_http_is_an_api_error(self):
        for said in (b"SSH-2.0-OpenSSH_9\r\n", b"HTTP/1.1 200 OK\r\nContent-Length: 50\r\n\r\n{", b""):
            with socket.create_server(("127.0.0.1", 0)) as door:
                def once():
                    peer, _ = door.accept()
                    with peer:
                        peer.recv(65536)
                        peer.sendall(said)
                threading.Thread(target=once, daemon=True).start()
                with self.assertRaises(ApiError) as caught:
                    Client("http://127.0.0.1:%d" % door.getsockname()[1]).status()
                self.assertEqual((caught.exception.status, caught.exception.key), (0, "unreachable"), said)

    def test_a_server_that_moved_to_https_says_where(self):
        for code in (301, 302, 308):
            server = self.serve({"/app/api/status": (code, {"Location": "https://127.0.0.1/app/api/status"}, None)})
            client = Client(server.base + "/app")
            with self.assertRaises(ApiError) as caught:
                client.status()
            self.assertEqual((caught.exception.status, caught.exception.key), (0, "https"), code)
            self.assertEqual(client.secure_base(), "https://127.0.0.1/app")
        server = self.serve({"/api/status": (301, {"Location": "https://other.example/api/status"}, None)})
        self.assertIsNone(Client(server.base).secure_base())

    def test_a_permanent_redirect_on_the_same_server_is_followed(self):
        server = self.serve({"/api/status": (308, {"Location": "/status"}, None), "/status": (200, {}, {"status": "ok"})})
        self.assertEqual(Client(server.base).status(), {"status": "ok"})

    def test_one_failing_half_does_not_hide_the_other_sources(self):
        server = self.serve({"/api/stream-sources/movie/tt1": (200, {}, [{"key": "a"}]), "/api/streams/movie/tt1?addon=a": (200, {}, [{"sourceId": "s"}])})
        def found(title_id):
            search = Search(Client(server.base).source_parts("movie", title_id))
            while not search.done:
                search.wait(len(search.raws))
            return search.wait(0)
        self.assertEqual([one["sourceId"] for one in found("tt1")], ["s"])
        with self.assertRaises(ApiError):
            found("tt2")


class ModelTest(unittest.TestCase):
    def test_cards_lead_where_they_can_be_played(self):
        cases = [
            ({"kind": "resume-file", "title": "A", "path": "l/a.mkv"}, ("file", "l/a.mkv"), "file:l/a.mkv"),
            ({"kind": "resume-catalogue", "title": "A", "type": "movie", "id": "tt1"}, ("title", "movie", "tt1"), "movie:tt1"),
            ({"kind": "resume-catalogue", "title": "A", "type": "series", "id": "tt1", "season": 1, "episode": 2}, ("title", "series", "tt1:1:2"), "series:tt1:1:2"),
            ({"kind": "episode", "name": "A", "metaId": "tt1", "season": 1, "episode": 2}, ("title", "series", "tt1:1:2"), "series:tt1:1:2"),
            ({"kind": "discovery", "name": "A", "type": "movie", "id": "tt1"}, ("title", "movie", "tt1"), "movie:tt1"),
            ({"kind": "discovery", "name": "A", "type": "series", "id": "tt1"}, None, None),
            ({"kind": "favorite", "label": "A", "path": "l/a", "itemKind": "folder"}, None, None),
            ({"kind": "remote", "title": "A"}, None, None),
            ({"kind": "recent", "label": "A"}, None, None),
        ]
        for raw, target, key in cases:
            made = model.card(raw)
            self.assertEqual((made["target"], made["progressKey"]), (target, key), raw)
        self.assertIsNone(model.card({"kind": "confirm"}))
        self.assertIsNone(model.card({"kind": "something-new"}))

    def test_only_playable_sources_are_offered(self):
        self.assertIsNone(model.source({"sourceId": "s", "kind": "torrent", "playable": True}))
        self.assertIsNone(model.source({"sourceId": "s", "kind": "remote", "playable": False}))
        made = model.source({"sourceId": "s", "kind": "remote", "playable": True, "addonName": "Open", "title": "Film.2160p.HDR10",
                             "behaviorHints": {"videoSize": 14_000_000_000}})
        self.assertEqual((made["label"], made["where"], model.size(made["size"])), ("Film.2160p.HDR10", "Open", "14.0 GB"))

    def test_the_same_sources_are_read_once_however_often_they_are_listed(self):
        raws = [{"sourceId": "s%d" % n, "kind": "remote", "playable": True, "name": "Read once %d CZ | titulky: EN" % n} for n in range(70)]
        first = model.arrange(raws, "addon")
        read = stream._heard.cache_info().misses
        self.assertEqual(model.arrange(raws, "size-desc"), first)
        self.assertEqual(stream._heard.cache_info().misses, read)
        self.assertEqual(first[0]["languages"], ["cs"])

    def test_passthrough_is_off_when_kodi_does_not_offer_it(self):
        self.assertEqual(model.capabilities({"channels": 1})["audioPassthrough"], [])
        self.assertEqual(model.capabilities({"passthrough": False, "ac3passthrough": True})["audioPassthrough"], [])
        self.assertEqual(model.capabilities({"passthrough": True, "ac3passthrough": True, "dtspassthrough": True})["audioPassthrough"], ["ac3", "dts"])
        self.assertTrue(model.capabilities({})["airplay"])


class Told:
    def __init__(self):
        self.calls = []

    def ping(self, playback, paused):
        self.calls.append(("ping", paused))

    def save_progress(self, body):
        self.calls.append(("save", body["position"], body.get("final", False)))

    def stop(self, playback):
        self.calls.append(("stop",))


class ReportTest(unittest.TestCase):
    def test_the_first_seconds_never_replace_a_saved_position(self):
        told = Told()
        report = Report(told, "p", {"key": "movie:tt1"}, start=1200)
        report.tick(0, 0, 6000, False)
        report.finish()
        self.assertEqual(told.calls, [("stop",)])

    def test_saves_and_pings_on_time(self):
        told = Told()
        report = Report(told, "p", {"key": "movie:tt1"}, start=1200)
        for now in range(0, 32):
            report.tick(now, 1200 + now, 6000, False)
        self.assertEqual([call for call in told.calls if call[0] == "save"], [("save", 1210, False), ("save", 1220, False), ("save", 1230, False)])
        self.assertEqual(told.calls.count(("ping", False)), 1)

    def test_a_pause_is_saved_once_and_pinged_all_along(self):
        told = Told()
        report = Report(told, "p", {"key": "movie:tt1"})
        report.tick(0, 100, 6000, False)
        for now in range(1, 95):
            report.tick(now, 101, 6000, True)
        self.assertEqual([call for call in told.calls if call[0] == "save"], [("save", 101, False)])
        self.assertEqual(told.calls.count(("ping", True)), 4)

    def test_a_seek_is_saved_at_once_and_the_end_is_final(self):
        told = Told()
        report = Report(told, "p", {"key": "movie:tt1"}, offset=50)
        report.tick(0, 10, 6000, False)
        report.tick(1, 900, 6000, False)
        report.finish()
        self.assertEqual(told.calls, [("save", 950, False), ("save", 950, True), ("stop",)])

    def test_a_server_that_fails_does_not_stop_the_film(self):
        class Broken(Told):
            def save_progress(self, body):
                raise ApiError(0, "unreachable")
        report = Report(Broken(), "p", {"key": "movie:tt1"})
        report.tick(0, 10, 6000, False)
        report.tick(1, 900, 6000, False)
        report.finish()
        self.assertFalse(report.lost)


    def test_the_session_ends_even_when_the_last_save_breaks(self):
        class Broken(Told):
            def save_progress(self, body):
                raise RuntimeError()
        told = Broken()
        report = Report(told, "p", {"key": "movie:tt1"})
        report.tick(0, 10, 6000, False)
        with self.assertRaises(RuntimeError):
            report.finish()
        self.assertEqual(told.calls[-1], ("stop",))


class PackTest(unittest.TestCase):
    def test_the_package_is_whole(self):
        with tempfile.TemporaryDirectory() as folder:
            target = build.build(Path(folder))
            version = json.loads((Path(build.HERE).parent / "package.json").read_text("utf-8"))["version"]
            self.assertEqual(target.name, "script.stremio.offline-%s.zip" % version)
            root = Path(folder) / build.ADDON
            for path in list(root.rglob("*.xml")):
                xml.dom.minidom.parse(str(path))
            used = set(__import__("re").findall(r"\b(32\d{3})\b", "".join(p.read_text("utf-8") for p in root.rglob("*") if p.suffix in (".py", ".xml"))))
            known = json.loads((Path(build.__file__).parent / "strings.json").read_text("utf-8"))
            self.assertEqual(used - set(known), set())
            self.assertTrue(all(len(words) == 2 and all(words) for words in known.values()))

    def test_a_code_fits_and_a_long_address_does_not(self):
        for length in (10, 40, 60, 100):
            grid = picture.qr("x" * length)
            self.assertTrue(all(cell is not None for line in grid for cell in line))
        self.assertIsNone(picture.qr("x" * 200))


class ImageTest(unittest.TestCase):
    def test_the_docker_image_can_build_the_add_on_from_what_it_copies(self):
        root = Path(build.HERE).parent
        stage = (root / "Dockerfile").read_text("utf-8").split(" AS kodi\n", 1)[1].split("\nFROM ", 1)[0]
        with tempfile.TemporaryDirectory() as folder:
            for line in stage.splitlines():
                if not line.startswith("COPY "):
                    continue
                *sources, target = line.split()[1:]
                for source in sources:
                    to = Path(folder) / target / (Path(source).name if target.endswith("/") else "")
                    if (root / source).is_dir():
                        shutil.copytree(root / source, to, ignore=shutil.ignore_patterns("dist", "__pycache__"))
                    else:
                        to.parent.mkdir(parents=True, exist_ok=True)
                        shutil.copy(root / source, to)
            made = subprocess.run([sys.executable, "kodi/build.py"], cwd=folder, capture_output=True, text=True)
            self.assertEqual(made.returncode, 0, made.stderr)
            pictures = Path(folder) / "kodi/dist" / build.ADDON / "resources/skins/Default/media/avatars"
            self.assertTrue(list(pictures.glob("*.png")))


class SourceOrderTest(unittest.TestCase):
    @staticmethod
    def raw(name, **more):
        return {"sourceId": name, "stableKey": name, "kind": "library", "playable": True, "title": name, **more}

    def test_the_rule_orders_and_picks(self):
        raws = [self.raw("bad", kind="remote", rules={"r": {"status": "breaks", "rank": [2]}}), self.raw("odd", rules={"r": {"status": "unverified", "rank": [1]}}),
                self.raw("good", rules={"r": {"status": "meets", "rank": [0, 5]}}), self.raw("silent", kind="remote"), self.raw("copy", kind="library", localPath="a.mkv")]
        found = model.arrange(raws, "r")
        self.assertEqual([one["id"] for one in found], ["good", "odd", "bad", "copy", "silent"])
        self.assertEqual(model.pick(found[:3])["id"], "good")
        self.assertEqual(model.pick(found[1:3])["id"], "odd")
        self.assertIsNone(model.pick(found[2:3]))
        self.assertEqual(model.pick(found, "bad")["id"], "bad")

    def test_size_orders_and_unknown_sizes_come_last(self):
        raws = [self.raw("small", behaviorHints={"videoSize": 1}), self.raw("unknown"), self.raw("large", behaviorHints={"videoSize": 9})]
        self.assertEqual([one["id"] for one in model.arrange(raws, "size-desc")], ["large", "small", "unknown"])
        self.assertEqual([one["id"] for one in model.arrange(raws, "size-asc")], ["small", "large", "unknown"])


if __name__ == "__main__":
    unittest.main()
