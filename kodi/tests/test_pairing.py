"""Signing in with a name and password in the pairing window."""

import io
import json
import threading
import time
import unittest
import urllib.error
from pathlib import Path
from unittest import mock
from xml.etree import ElementTree

from . import fake_kodi

fake_kodi.install()

import xbmcgui  # noqa: E402

from lib import pairing  # noqa: E402
from lib.api import ApiError, Client as ApiClient, DEVICE_COOKIE, SESSION_COOKIE  # noqa: E402
from lib.shell import text, tv  # noqa: E402
from skin import base as skin_base  # noqa: E402
from skin import pair as pair_skin  # noqa: E402
from .test_pages import until  # noqa: E402


class Action:
    def __init__(self, own):
        self.own = own

    def getId(self):
        return self.own


class Dialog:
    def __init__(self, *answers):
        self.answers = list(answers)
        self.calls = []

    def input(self, heading, *args, **more):
        self.calls.append((heading, args, more))
        return self.answers.pop(0) if self.answers else ""


class FakeAuth:
    """Two independent cookie jars per pairing window, sharing calls and answers."""

    def __init__(self, **answers):
        self.base = "http://box:8090"
        self.device = "Kodi (Living room)"
        self.answers = dict(answers)
        self.calls = []
        self.cookies = {}

    def staged_sign_in(self):
        other = FakeAuth()
        other.base = self.base
        other.device = self.device
        other.answers = self.answers
        other.calls = self.calls
        other.cookies = {key: value for key, value in self.cookies.items() if key == DEVICE_COOKIE}
        return other

    def adopt(self, other):
        self.calls.append(("adopt", dict(other.cookies)))
        self.cookies = dict(other.cookies)

    def _answer(self, name, *args):
        self.calls.append((name,) + args)
        answer = self.answers.get(name)
        if callable(answer):
            answer = answer(*args)
        if isinstance(answer, Exception):
            raise answer
        return answer

    def pair_start(self):
        return self._answer("pair_start")

    def pair_poll(self, token):
        answer = self._answer("pair_poll", token)
        if isinstance(answer, dict) and answer.get("status") == "approved":
            self.cookies[SESSION_COOKIE] = "code-session"
            self.cookies.setdefault(DEVICE_COOKIE, "code-device")
        return answer

    def pair_cancel(self, token):
        return self._answer("pair_cancel", token)

    def login(self, username, password):
        self.calls.append(("login", username, len(password)))
        answer = self.answers.get("login")
        if callable(answer):
            answer = answer(username, password)
        if isinstance(answer, Exception):
            raise answer
        if isinstance(answer, dict):
            self.cookies[SESSION_COOKIE] = "login-session:" + username
            self.cookies.setdefault(DEVICE_COOKIE, "login-device")
        return answer

    def login_code(self, challenge, code):
        self.calls.append(("login_code", challenge, code))
        answer = self.answers.get("login_code")
        if callable(answer):
            answer = answer(challenge, code)
        if isinstance(answer, Exception):
            raise answer
        if isinstance(answer, dict):
            self.cookies[SESSION_COOKIE] = "code-login-session"
            self.cookies.setdefault(DEVICE_COOKIE, "code-login-device")
        return answer

    def me(self):
        return self._answer("me")

    def sign_out(self, device=False):
        self._answer("sign_out", device)
        self.cookies.pop(SESSION_COOKIE, None)

    def forget_session(self):
        self.calls.append(("forget_session",))
        self.cookies.pop(SESSION_COOKIE, None)


LONG_CODE = {"code": "ABCDEFGH", "pollToken": "tok", "expiresIn": 300, "interval": 10}
QUICK_CODE = {"code": "ABCDEFGH", "pollToken": "tok", "expiresIn": 300, "interval": -0.5}


def window(client, on_init=False, **more):
    page = pairing.Pairing("stremio-pair.xml", "profile", "Default", "1080i", client=client, **more)
    if on_init:
        page.onInit()
    return page


def fields(page, dialog, *answers):
    dialog.answers[:] = list(answers)
    with mock.patch.object(pairing.xbmcgui, "Dialog", lambda: dialog):
        page.onClick(pairing.SIGN_IN)


class PairingLayoutTest(unittest.TestCase):
    def test_the_window_has_the_tv_texts_the_button_and_the_focus(self):
        xml = pair_skin.xml()
        root = ElementTree.fromstring(xml)
        self.assertEqual(root.find("defaultcontrol").text, str(pair_skin.SIGN_IN))
        for key in ("auth_brand_eyebrow", "tv_server_address", "pair_instructions", "auth_sign_in"):
            self.assertIn(skin_base.words(key), xml)
        button = [one for one in root.iter("control") if one.attrib.get("id") == str(pair_skin.SIGN_IN)]
        self.assertEqual(len(button), 1)
        self.assertEqual(button[0].find("label").text, skin_base.words("auth_sign_in"))
        for prop in ("title", "server", "code", "qr", "expires", "hint", "status", "error"):
            self.assertIn("Window.Property(%s)" % prop, xml)
        for old in ("32007", "32008", "32009"):
            self.assertNotIn(old, xml)
        strings = json.loads((Path(__file__).parent.parent / "strings.json").read_text("utf-8"))
        for old in ("32007", "32008", "32009"):
            self.assertNotIn(old, strings)
        self.assertIn("32182", strings)

    def test_the_window_shows_the_title_address_code_and_expiry_and_back_leaves(self):
        client = FakeAuth(pair_start=LONG_CODE, pair_poll={"status": "pending"}, pair_cancel=None)
        page = window(client, on_init=True)
        self.assertEqual(page.getFocusId(), pairing.SIGN_IN)
        self.assertEqual(page.getProperty("title"), tv("tv_connect_title"))
        self.assertEqual(page.getProperty("server"), client.base)
        self.assertTrue(until(lambda: page.getProperty("code") == "ABCD EFGH"
                              and page.getProperty("expires") == tv("pair_expires") % 300))
        self.assertTrue(page.getProperty("qr").endswith(".png"))
        page.onAction(Action(92))
        self.assertTrue(until(lambda: ("pair_cancel", "tok") in client.calls))
        self.assertFalse(page.done)

    def test_adding_an_account_uses_the_add_account_title(self):
        client = FakeAuth(pair_start=LONG_CODE, pair_poll={"status": "pending"}, pair_cancel=None)
        page = window(client, on_init=True, add=True)
        self.assertEqual(page.getProperty("title"), tv("auth_add_account"))
        page.onAction(Action(92))


class PairingSignInTest(unittest.TestCase):
    def test_the_name_is_offered_again_and_the_password_is_never_kept(self):
        client = FakeAuth(login=lambda username, password: {"username": username}, me={"username": "bob"})
        page = window(client)
        dialog = Dialog()
        fields(page, dialog, "")
        self.assertEqual(dialog.calls[0], (tv("auth_username"), ("",), {}))
        fields(page, dialog, "bob", "")
        self.assertEqual(dialog.calls[1], (tv("auth_username"), ("",), {}))
        self.assertEqual(dialog.calls[2], (tv("auth_password"), (), {"option": xbmcgui.ALPHANUM_HIDE_INPUT}))
        self.assertNotIn(("login", "bob", 6), client.calls)
        fields(page, dialog, "bob", "secret")
        self.assertEqual(dialog.calls[3], (tv("auth_username"), ("bob",), {}))
        self.assertEqual(dialog.calls[4], (tv("auth_password"), (), {"option": xbmcgui.ALPHANUM_HIDE_INPUT}))
        self.assertTrue(until(lambda: page.done))
        self.assertIn(("login", "bob", 6), client.calls)
        self.assertEqual(page.client.cookies[SESSION_COOKIE], "login-session:bob")
        self.assertNotIn("secret", repr(vars(page)))
        self.assertNotIn("secret", repr(page.properties))

    def test_while_the_server_is_asked_the_window_says_so_and_the_button_waits(self):
        gate = threading.Event()
        client = FakeAuth(login=lambda username, password: (gate.wait(3), ApiError(401, "err.badCredentials"))[1])
        page = window(client)
        dialog = Dialog("bob", "secret")
        with mock.patch.object(pairing.xbmcgui, "Dialog", lambda: dialog):
            page.onClick(pairing.SIGN_IN)
            self.assertTrue(until(lambda: ("login", "bob", 6) in client.calls))
            self.assertEqual(page.getProperty("status"), tv("common_loading"))
            self.assertEqual(page.getProperty("error"), "")
            page.onClick(pairing.SIGN_IN)
            self.assertEqual(len(dialog.calls), 2)
        gate.set()
        self.assertTrue(until(lambda: page.getProperty("error") == tv("tv_err_bad_credentials")))
        self.assertEqual(page.getProperty("status"), "")
        self.assertFalse(page._busy)
        self.assertIsNone(page.error)

    def test_refusals_use_the_tv_words_and_the_button_works_again(self):
        cases = (
            (ApiError(401, "err.badCredentials"), tv("tv_err_bad_credentials")),
            (ApiError(429, "err.tooManyAttempts", data={"seconds": 12}), tv("tv_err_too_many") % 12),
            (ApiError(429, "err.signInBanned", data={"seconds": 30}), tv("err_sign_in_banned") % 30),
            (ApiError(429, "err.signInBannedPermanent"), tv("err_sign_in_banned_permanent")),
            (ApiError(409, "err.tooManyAccounts"), text(32182)),
            (ApiError(0, "unreachable"), tv("tv_err_unreachable")),
            (ApiError(503, "err.signInUnavailable"), tv("err_sign_in_unavailable")),
            (ApiError(401, "err.secondFactorRequired"), tv("tv_err_second_factor")),
            (ApiError(401, "err.notSignedIn"), tv("tv_err_generic")),
            (ApiError(500, "err.other"), tv("tv_err_generic")),
        )
        for error, words in cases:
            client = FakeAuth(login=error)
            page = window(client)
            dialog = Dialog("bob", "secret")
            fields(page, dialog, "bob", "secret")
            self.assertTrue(until(lambda: page.getProperty("error") == words), (error.key, page.properties))
            self.assertEqual(page.getProperty("status"), "")
            self.assertFalse(page.done)
            self.assertIsNone(page.error)
            self.assertFalse(page._busy)
            client.answers["login"] = lambda username, password: {"username": username}
            client.answers["me"] = {"username": "bob"}
            fields(page, Dialog(), "bob", "secret")
            self.assertTrue(until(lambda: page.done), error.key)

    def test_the_tv_checks_a_new_password_and_two_factor_setup_and_signs_out_again(self):
        for answer, words in (
            ({"username": "bob", "mustChangePassword": True}, tv("tv_err_must_change_password")),
            ({"username": "bob", "twoFactorSetupRequired": True}, tv("tv_err_two_factor_setup")),
        ):
            client = FakeAuth(login=answer, me={"username": "bob"})
            page = window(client)
            fields(page, Dialog(), "bob", "secret")
            self.assertTrue(until(lambda: page.getProperty("error") == words), answer)
            self.assertIn(("sign_out", False), client.calls)
            self.assertNotIn(SESSION_COOKIE, page.client.cookies)
            self.assertFalse(page.done)
        client = FakeAuth(login={"username": "bob"}, me={"username": "bob", "twoFactorSetupRequired": True})
        page = window(client)
        fields(page, Dialog(), "bob", "secret")
        self.assertTrue(until(lambda: page.getProperty("error") == tv("tv_err_two_factor_setup")))
        self.assertIn(("sign_out", False), client.calls)
        self.assertNotIn(SESSION_COOKIE, page.client.cookies)

    def test_the_two_factor_code_is_not_hidden_and_a_wrong_code_asks_again(self):
        client = FakeAuth(
            login=lambda username, password: (_ for _ in ()).throw(
                ApiError(401, "err.secondFactorRequired", challenge="ch-1")),
            login_code=lambda challenge, code: (
                (_ for _ in ()).throw(ApiError(401, "err.badCode")) if code == "000000"
                else {"username": "bob"}),
            me={"username": "bob"},
        )
        page = window(client)
        dialog = Dialog("bob", "secret", "000000", "123456")
        seen = []
        with mock.patch.object(pairing.xbmcgui, "Dialog", lambda: dialog), \
                mock.patch.object(pairing.xbmc, "executebuiltin", side_effect=lambda what: seen.append(what)):
            page.onClick(pairing.SIGN_IN)
            self.assertTrue(until(lambda: page.getProperty("hint") == tv("tv_code_or_recovery_hint")))
            self.assertEqual(page.getProperty("error"), "")
            self.assertEqual(page.getFocusId(), pairing.SIGN_IN)
            self.assertEqual(seen, ["Action(Select)"])
            fields(page, dialog, "000000")
            self.assertTrue(until(lambda: page.getProperty("error") == tv("err_bad_code")))
            self.assertEqual(page.getProperty("hint"), tv("tv_code_or_recovery_hint"))
            self.assertEqual(seen, ["Action(Select)", "Action(Select)"])
            fields(page, dialog, "123456")
            self.assertTrue(until(lambda: page.done))
        code_calls = dialog.calls[2:]
        self.assertEqual(code_calls, [(tv("tv_code_or_recovery_hint"), (), {}),
                                      (tv("auth_code_title") + " \u00b7 " + tv("err_bad_code"), (), {})])
        self.assertIn(("login_code", "ch-1", "000000"), client.calls)
        self.assertIn(("login_code", "ch-1", "123456"), client.calls)
        self.assertEqual(page.client.cookies[SESSION_COOKIE], "code-login-session")

    def test_five_wrong_codes_end_the_challenge_and_password_sign_in_works_again(self):
        client = FakeAuth(
            login=lambda username, password: (_ for _ in ()).throw(
                ApiError(401, "err.secondFactorRequired", challenge="ch-1")),
            login_code=lambda challenge, code: (
                (_ for _ in ()).throw(ApiError(401, "err.challengeExpired")) if code == "999999"
                else (_ for _ in ()).throw(ApiError(401, "err.badCode"))),
            me={"username": "bob"},
        )
        page = window(client)
        fields(page, Dialog(), "bob", "secret")
        self.assertTrue(until(lambda: page.getProperty("hint") == tv("tv_code_or_recovery_hint")))
        for count in range(1, 6):
            fields(page, Dialog(), "000000")
            self.assertTrue(until(lambda: client.calls.count(("login_code", "ch-1", "000000")) == count
                                  and page.getProperty("error") == tv("err_bad_code") and not page._busy))
        fields(page, Dialog(), "999999")
        self.assertTrue(until(lambda: page.getProperty("error") == tv("err_challenge_expired")))
        self.assertEqual(page.getProperty("hint"), "")
        self.assertIsNone(page._challenge)
        client.answers["login"] = lambda username, password: {"username": username}
        fields(page, Dialog(), "bob", "secret")
        self.assertTrue(until(lambda: page.done))
        self.assertIn(("login", "bob", 6), client.calls)

    def test_back_in_the_code_prompt_returns_to_the_password_form(self):
        client = FakeAuth(
            login=lambda username, password: (
                (_ for _ in ()).throw(ApiError(401, "err.secondFactorRequired", challenge="ch-1"))
                if username == "bob" else {"username": username}),
            login_code={"username": "bob"},
            me={"username": "bob"},
        )
        page = window(client)
        fields(page, Dialog(), "bob", "secret")
        self.assertTrue(until(lambda: page.getProperty("hint") == tv("tv_code_or_recovery_hint")))
        dialog = Dialog("")
        fields(page, dialog, "")
        self.assertIsNone(page._challenge)
        self.assertEqual(page.getProperty("hint"), "")
        self.assertNotIn(("login_code", "ch-1", ""), client.calls)
        fields(page, Dialog(), "alice", "secret")
        self.assertTrue(until(lambda: page.done))
        self.assertIn(("login", "alice", 6), client.calls)
        self.assertEqual(dialog.calls[0][0], tv("tv_code_or_recovery_hint"))

    def test_a_late_password_answer_after_back_does_not_sign_in(self):
        gate = threading.Event()
        entered = threading.Event()

        def login(username, password):
            entered.set()
            gate.wait(3)
            return {"username": username}

        client = FakeAuth(login=login, me={"username": "bob"})
        page = window(client)
        fields(page, Dialog(), "bob", "secret")
        self.assertTrue(entered.wait(3))
        page.onAction(Action(92))
        gate.set()
        self.assertTrue(until(lambda: ("sign_out", False) in client.calls))
        self.assertFalse(page.done)
        self.assertNotIn(SESSION_COOKIE, page.client.cookies)

    def test_the_password_and_code_never_reach_logs_properties_or_error_texts(self):
        logs = []
        client = FakeAuth(login=lambda username, password: (_ for _ in ()).throw(RuntimeError("bad " + password)))
        page = window(client)
        with mock.patch.object(pairing, "log", side_effect=lambda words, level=None: logs.append(words)):
            fields(page, Dialog(), "bob", "s3cret")
            self.assertTrue(until(lambda: page.getProperty("error") == tv("tv_err_generic")))
        self.assertEqual(logs, ["sign-in failed: RuntimeError"])
        self.assertNotIn("s3cret", repr(page.properties))
        for name, value in vars(page).items():
            if name not in ("client", "_code_client", "_login_client"):
                self.assertNotIn("s3cret", repr(value), name)

        logs.clear()
        client = FakeAuth(
            login=lambda username, password: (_ for _ in ()).throw(
                ApiError(401, "err.secondFactorRequired", challenge="ch-1")),
            login_code=lambda challenge, code: (_ for _ in ()).throw(RuntimeError("bad " + code)),
        )
        page = window(client)
        with mock.patch.object(pairing, "log", side_effect=lambda words, level=None: logs.append(words)):
            fields(page, Dialog(), "bob", "s3cret")
            self.assertTrue(until(lambda: page.getProperty("hint") == tv("tv_code_or_recovery_hint")))
            fields(page, Dialog(), "654321")
            self.assertTrue(until(lambda: page.getProperty("error") == tv("tv_err_generic")))
        self.assertEqual(logs, ["sign-in code failed: RuntimeError"])
        self.assertNotIn("654321", repr(page.properties))
        for name, value in vars(page).items():
            if name not in ("client", "_code_client", "_login_client"):
                self.assertNotIn("654321", repr(value), name)


class PairingCodeTest(unittest.TestCase):
    def test_the_phone_code_signs_in_and_keeps_its_cookies(self):
        client = FakeAuth(pair_start=QUICK_CODE, pair_poll={"status": "approved", "username": "bob"})
        page = window(client, on_init=True)
        self.assertTrue(until(lambda: page.done))
        self.assertEqual(page.client.cookies, {
            SESSION_COOKIE: "code-session", DEVICE_COOKIE: "code-device"})
        self.assertNotIn(("pair_cancel", "tok"), client.calls)

    def test_password_sign_in_cancels_the_phone_code_on_the_server(self):
        client = FakeAuth(
            pair_start=QUICK_CODE, pair_poll={"status": "pending"}, pair_cancel=None,
            login=lambda username, password: {"username": username}, me={"username": "bob"},
        )
        page = window(client, on_init=True)
        fields(page, Dialog(), "bob", "secret")
        self.assertTrue(until(lambda: page.done))
        self.assertIn(("pair_cancel", "tok"), client.calls)
        self.assertEqual(page.client.cookies[SESSION_COOKIE], "login-session:bob")
        self.assertEqual([call[0] for call in client.calls].count("adopt"), 1)
        time.sleep(0.1)
        self.assertEqual(page.client.cookies[SESSION_COOKIE], "login-session:bob")

    def test_a_code_that_wins_while_password_is_waiting_is_never_replaced(self):
        entered = threading.Event()
        gate = threading.Event()

        def poll(token):
            entered.set()
            gate.wait(3)
            return {"status": "approved", "username": "bob"}

        client = FakeAuth(pair_start=QUICK_CODE, pair_poll=poll, pair_cancel=None,
                          login=lambda username, password: {"username": username}, me={"username": "bob"})
        page = window(client, on_init=True)
        self.assertTrue(entered.wait(3))
        fields(page, Dialog(), "bob", "secret")
        gate.set()
        self.assertTrue(until(lambda: page.done))
        self.assertEqual(page.client.cookies[SESSION_COOKIE], "code-session")
        self.assertNotIn("login", [call[0] for call in client.calls])
        self.assertNotIn(("pair_cancel", "tok"), client.calls)

    def test_a_password_that_wins_while_the_code_poll_waits_is_not_replaced(self):
        entered = threading.Event()
        gate = threading.Event()

        def login(username, password):
            entered.set()
            gate.wait(3)
            return {"username": username}

        slow_code = dict(QUICK_CODE, interval=-0.3)
        client = FakeAuth(pair_start=slow_code, pair_poll={"status": "approved", "username": "bob"},
                          pair_cancel=None, login=login, me={"username": "bob"})
        page = window(client, on_init=True)
        fields(page, Dialog(), "bob", "secret")
        self.assertTrue(entered.wait(3))
        gate.set()
        self.assertTrue(until(lambda: page.done))
        self.assertEqual(page.client.cookies[SESSION_COOKIE], "login-session:bob")
        self.assertIn(("pair_cancel", "tok"), client.calls)
        self.assertNotIn("code-session", page.client.cookies.values())
        time.sleep(0.1)
        self.assertEqual(page.client.cookies[SESSION_COOKIE], "login-session:bob")

    def test_adding_an_account_keeps_the_device_cookie_and_both_are_adopted(self):
        client = FakeAuth(
            pair_start=QUICK_CODE, pair_poll={"status": "pending"}, pair_cancel=None,
            login=lambda username, password: {"username": username}, me={"username": "bob"},
        )
        client.cookies = {DEVICE_COOKIE: "device-only"}
        page = window(client, on_init=True)
        fields(page, Dialog(), "bob", "secret")
        self.assertTrue(until(lambda: page.done))
        self.assertEqual(page.client.cookies, {
            DEVICE_COOKIE: "device-only", SESSION_COOKIE: "login-session:bob"})
        adopted = [call[1] for call in client.calls if call[0] == "adopt"]
        self.assertEqual(adopted, [{DEVICE_COOKIE: "device-only", SESSION_COOKIE: "login-session:bob"}])


class PairingFailureTest(unittest.TestCase):
    def test_a_refused_pairing_start_leaves_password_sign_in_available(self):
        for error in (
            ApiError(403, "err.restricted", "This instance is in restricted mode."),
            ApiError(429, "err.tooManyAttempts", "Too many attempts.", data={"seconds": 12}),
        ):
            client = FakeAuth(pair_start=error, login=lambda username, password: {"username": username},
                              me={"username": "bob"})
            page = window(client, on_init=True)
            self.assertTrue(until(lambda: page.getProperty("error") == pairing._refusal(error)),
                            page.properties)
            self.assertFalse(page._closed)
            self.assertFalse(page.done)
            fields(page, Dialog(), "bob", "secret")
            self.assertTrue(until(lambda: page.done), page.properties)

    def test_a_cookie_write_failure_closes_with_a_storage_error(self):
        client = FakeAuth(login=lambda username, password: {"username": username}, me={"username": "bob"})

        def refuse(other):
            client.calls.append(("adopt", dict(other.cookies)))
            raise OSError("disk full")

        client.adopt = refuse
        page = window(client)
        fields(page, Dialog(), "bob", "secret")
        self.assertTrue(until(lambda: page._closed and page.error is not None))
        self.assertIsNone(page._winner)
        self.assertFalse(page.done)
        self.assertEqual((page.error.key, str(page.error)), ("storage", text(32183)))
        self.assertNotIn(SESSION_COOKIE, page.client.cookies)


class LoginApiTest(unittest.TestCase):
    class Capture(ApiClient):
        def __init__(self, *answers):
            super().__init__("http://box:8090")
            self.answers = list(answers)
            self.calls = []

        def json(self, path, body=None, method=None, timeout=None, rotate=False):
            self.calls.append((path, body))
            answer = self.answers.pop(0)
            if isinstance(answer, Exception):
                raise answer
            return answer

    def test_login_and_code_use_the_fields_the_server_reads(self):
        client = self.Capture({"username": "bob"}, {"username": "bob"}, {"username": "bob"})
        client.login("bob", "secret")
        client.login_code("ch", " 123 456 ")
        client.login_code("ch", "ABCDE-FGHIJ")
        self.assertEqual(client.calls, [
            ("/api/auth/login", {"username": "bob", "password": "secret", "remember": True, "deviceName": "Kodi"}),
            ("/api/auth/login/code", {"challenge": "ch", "code": "123456", "deviceName": "Kodi"}),
            ("/api/auth/login/code", {"challenge": "ch", "recoveryCode": "ABCDE-FGHIJ", "deviceName": "Kodi"}),
        ])

    def test_the_device_cookie_is_sent_and_both_cookies_are_kept(self):
        class Headers:
            def __init__(self, cookies):
                self.cookies = list(cookies)

            def get_all(self, name):
                return self.cookies if name == "Set-Cookie" else None

            def get(self, name):
                return None

        class Response:
            def __init__(self, body, cookies):
                self.body, self.headers = body, Headers(cookies)

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def read(self):
                return self.body

        class Opener:
            def __init__(self, response):
                self.response, self.request = response, None

            def open(self, request, timeout=None):
                self.request = request
                return self.response

        main = ApiClient("http://box:8090")
        main._cookies = {SESSION_COOKIE: "ada", DEVICE_COOKIE: "this-device"}
        staged = main.staged_for_add()
        self.assertEqual(staged._cookies, {DEVICE_COOKIE: "this-device"})
        response = Response(
            json.dumps({"username": "bob", "mustChangePassword": False, "twoFactorSetupRequired": False}).encode(),
            ["stremio_offline_session=bob; Path=/; HttpOnly"],
        )
        staged._opener = Opener(response)
        self.assertEqual(staged.login("bob", "secret")["username"], "bob")
        self.assertEqual(staged._opener.request.get_header("Cookie"), "stremio_offline_device=this-device")
        self.assertEqual(json.loads(staged._opener.request.data), {
            "username": "bob", "password": "secret", "remember": True, "deviceName": "Kodi"})
        self.assertEqual(staged._cookies, {DEVICE_COOKIE: "this-device", SESSION_COOKIE: "bob"})
        self.assertEqual(main._cookies[SESSION_COOKIE], "ada")
        main.adopt(staged)
        self.assertEqual(main._cookies, {DEVICE_COOKIE: "this-device", SESSION_COOKIE: "bob"})

        fresh = ApiClient("http://box:8090")
        fresh._opener = Opener(Response(
            json.dumps({"username": "bob", "mustChangePassword": False, "twoFactorSetupRequired": False}).encode(),
            ["stremio_offline_session=fresh; Path=/; HttpOnly", "stremio_offline_device=new-device; Path=/api"],
        ))
        fresh.login("bob", "secret")
        self.assertEqual(fresh._cookies, {SESSION_COOKIE: "fresh", DEVICE_COOKIE: "new-device"})

    def test_the_login_answer_carries_the_challenge_and_wait_seconds(self):
        class Opener:
            def __init__(self, error):
                self.error = error

            def open(self, request, timeout=None):
                raise self.error

        def failure(status, body, **headers):
            message = mock.Mock()
            message.get = headers.get
            return urllib.error.HTTPError(
                "http://box:8090/api/auth/login", status, "x", message,
                io.BytesIO(json.dumps(body).encode()))

        client = ApiClient("http://box:8090")
        client._opener = Opener(failure(
            401, {"error": "Code required", "messageKey": "err.secondFactorRequired", "challenge": "ch-1"}))
        with self.assertRaises(ApiError) as caught:
            client.login("bob", "secret")
        self.assertEqual((caught.exception.status, caught.exception.key, caught.exception.challenge),
                         (401, "err.secondFactorRequired", "ch-1"))

        client._opener = Opener(failure(
            429, {"error": "Too many", "messageKey": "err.tooManyAttempts", "vars": {"seconds": 17}},
            **{"Retry-After": "17"}))
        with self.assertRaises(ApiError) as caught:
            client.login("bob", "secret")
        self.assertEqual((caught.exception.status, caught.exception.key), (429, "err.tooManyAttempts"))
        self.assertEqual(caught.exception.data, {"seconds": 17})
        self.assertEqual(caught.exception.retry_after, 17)


if __name__ == "__main__":
    unittest.main()
