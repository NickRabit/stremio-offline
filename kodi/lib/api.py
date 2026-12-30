"""Requests to the Stremio Offline server. No Kodi imports, so it runs under plain Python."""

import http.client
import json
import os
import threading
import urllib.error
import urllib.request
from contextlib import contextmanager
from urllib.parse import quote, urlencode, urljoin, urlsplit

from .device import DevicePreferences, FIXED, effective_order

SESSION_COOKIE = "stremio_offline_session"
DEVICE_COOKIE = "stremio_offline_device"


class ApiError(Exception):
    """`status` is 0 when the server did not answer at all."""

    def __init__(self, status, key="", message="", data=None, retry_after=None, challenge=None):
        super().__init__(message or key or str(status))
        self.status = status
        self.key = key
        self.data = data if isinstance(data, dict) else {}
        self.retry_after = retry_after
        self.challenge = challenge if isinstance(challenge, str) else (
            self.data.get("challenge") if isinstance(self.data.get("challenge"), str) else None)


class _SameOriginOnly(urllib.request.HTTPRedirectHandler):
    """The cookie must not follow a redirect to another host."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if origin(newurl) != origin(req.full_url):
            before, after = urlsplit(req.full_url), urlsplit(newurl)
            if before.scheme == "http" and after.scheme == "https" and before.hostname == after.hostname:
                raise ApiError(0, "https", newurl)
            raise ApiError(0, "redirect", "The server sent the request elsewhere.")
        # Python before 3.11 does not know 308, which differs from 307 only in being permanent.
        code = 307 if code == 308 else code
        return super().redirect_request(req, fp, code, msg, headers, newurl)

    http_error_308 = urllib.request.HTTPRedirectHandler.http_error_302


def origin(url):
    parts = urlsplit(url)
    return parts.scheme, parts.hostname, parts.port or (443 if parts.scheme == "https" else 80)


def same_server(one, other):
    """Also when the host is written in capitals or the usual port is spelled out."""
    return origin(one) == origin(other) and urlsplit(one).path.rstrip("/") == urlsplit(other).path.rstrip("/")


def normalize_address(text):
    """A typed address as `scheme://host[:port][/path]`, or None when it is not one."""
    text = (text or "").strip()
    if not text:
        return None
    if "://" not in text:
        text = "http://" + text
    try:
        parts = urlsplit(text)
        parts.port
    except ValueError:
        return None
    if parts.scheme not in ("http", "https") or not parts.hostname or parts.username or parts.query or parts.fragment or any(one.isspace() for one in text):
        return None
    return text.rstrip("/")


class Client:
    def __init__(self, base, cookie_file=None, device="Kodi", timeout=20, preferences=None):
        self.base = base
        self.cookie_file = cookie_file
        self.device = device
        self.timeout = timeout
        self.preferences = preferences or DevicePreferences(
            os.path.join(os.path.dirname(cookie_file), "device.json") if cookie_file else None)
        self.away = False
        self._lock = threading.Lock()
        self._cookies = {}
        self._cookie_epoch = 0
        self._local = threading.local()
        self._source_profile_list = None
        self._opener = urllib.request.build_opener(_SameOriginOnly)
        if cookie_file and os.path.exists(cookie_file):
            try:
                with open(cookie_file, encoding="utf-8") as file:
                    saved = json.load(file)
                # A cookie belongs to the server that gave it.
                if saved.get("base") == base:
                    self._cookies = dict(saved.get("cookies", {}))
            except (OSError, ValueError, AttributeError, TypeError):
                pass

    @property
    def signed_in(self):
        return SESSION_COOKIE in self._cookies

    def auth_epoch(self):
        with self._lock:
            return self._cookie_epoch

    @contextmanager
    def expected_auth(self, epoch):
        missing = object()
        previous = getattr(self._local, "epoch", missing)
        self._local.epoch = epoch
        try:
            yield
        finally:
            if previous is missing:
                del self._local.epoch
            else:
                self._local.epoch = previous

    def forget(self):
        with self._lock:
            self._cookies = {}
            self._cookie_epoch += 1
            self._save_cookies()

    def forget_session(self):
        with self._lock:
            self._cookies.pop(SESSION_COOKIE, None)
            self._cookie_epoch += 1
            self._save_cookies()

    def staged_for_add(self):
        """A separate client for adding an account with this device, but without replacing its session."""
        with self._lock:
            if not self._cookies.get(DEVICE_COOKIE):
                return None
        return self.staged_sign_in()

    def staged_sign_in(self):
        """A separate client with this device's cookie, for one sign-in attempt."""
        with self._lock:
            device = self._cookies.get(DEVICE_COOKIE)
        other = Client(self.base, None, self.device, self.timeout, self.preferences)
        if device:
            other._cookies[DEVICE_COOKIE] = device
        return other

    def adopt(self, other):
        """Replace this client's cookies with an approved staging client."""
        if self.base != other.base:
            raise ValueError("Cookies belong to another server")
        with other._lock:
            cookies = dict(other._cookies)
        with self._lock:
            self._cookies = cookies
            self._cookie_epoch += 1
            self._source_profile_list = None
            self._save_cookies()

    def _save_cookies(self):
        if not self.cookie_file:
            return
        if not self._cookies:
            if os.path.exists(self.cookie_file):
                os.remove(self.cookie_file)
            return
        part = self.cookie_file + ".part"
        handle = os.open(part, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(handle, "w", encoding="utf-8") as file:
            json.dump({"base": self.base, "cookies": self._cookies}, file)
        os.replace(part, self.cookie_file)

    def url(self, path):
        """An address on this server, or None for one that leads anywhere else."""
        full = self.base + path if path.startswith("/") and not path.startswith("//") else urljoin(self.base + "/", path)
        return full if origin(full) == origin(self.base) else None

    @property
    def device_name(self):
        """This device's name in the server's device list, or the add-on's default label."""
        return self.preferences.get("deviceName") or self.device

    def _keep(self, headers, epoch=None, rotate=False):
        fresh = headers.get_all("Set-Cookie") or []
        if not fresh:
            return
        with self._lock:
            if epoch is not None and epoch != self._cookie_epoch:
                return
            before = dict(self._cookies)
            for line in fresh:
                pair, _, rest = line.partition(";")
                name, _, value = pair.strip().partition("=")
                gone = not value or "max-age=0" in rest.lower().replace(" ", "")
                if gone:
                    self._cookies.pop(name, None)
                else:
                    self._cookies[name] = value
            if self._cookies != before:
                if rotate:
                    self._cookie_epoch += 1
                self._save_cookies()

    def raw(self, path, body=None, method=None, timeout=None, rotate=False):
        full = self.url(path)
        if not full:
            raise ApiError(0, "foreign", "The address is not on this server.")
        headers = {"Accept": "*/*", "X-Device-Name": quote(self.device_name), "X-Artwork": "proxied"}
        data = None
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
        with self._lock:
            expected = getattr(self._local, "epoch", None)
            if expected is not None and expected != self._cookie_epoch:
                raise ApiError(409, "err.accountChanged", "The account changed.")
            cookie_epoch = self._cookie_epoch
            if self._cookies:
                headers["Cookie"] = "; ".join("%s=%s" % pair for pair in self._cookies.items())
        request = urllib.request.Request(full, data, headers, method=method or ("POST" if data is not None else "GET"))
        try:
            with self._opener.open(request, timeout=timeout or self.timeout) as answer:
                self._keep(answer.headers, cookie_epoch, rotate)
                where = answer.headers.get("x-network")
                if where in ("home", "away"):
                    self.away = where == "away"
                return answer.read()
        except urllib.error.HTTPError as error:
            with error:
                try:
                    said = json.loads(error.read(65536).decode("utf-8"))
                except (ValueError, OSError, http.client.HTTPException):
                    said = {}
            said = said if isinstance(said, dict) else {}
            retry_after = error.headers.get("Retry-After") if error.headers else None
            try:
                retry_after = int(retry_after) if retry_after is not None else None
            except ValueError:
                retry_after = None
            if error.code == 401 and not said.get("messageKey") and not said.get("error"):
                # The sign-in page of a hotel or a proxy says nothing about our session.
                raise ApiError(0, "not-the-app", "The answer is not from Stremio Offline.") from None
            raise ApiError(error.code, str(said.get("messageKey") or ""), str(said.get("error") or ""),
                           said.get("vars"), retry_after, said.get("challenge")) from None
        except (OSError, ValueError, http.client.HTTPException) as error:
            raise ApiError(0, "unreachable", type(error).__name__) from None

    def json(self, path, body=None, method=None, timeout=None, rotate=False):
        data = self.raw(path, body, method, timeout, rotate)
        if not data:
            return None
        try:
            return json.loads(data.decode("utf-8"))
        except ValueError:
            raise ApiError(0, "not-the-app", "The answer is not from Stremio Offline.") from None

    # What the add-on asks for.

    def secure_base(self):
        """The https address this server sends to instead, or None."""
        try:
            self.status()
        except ApiError as error:
            if error.key == "https" and str(error).endswith("/api/status"):
                return str(error)[:-len("/api/status")]
        return None

    def status(self):
        said = self.json("/api/status", timeout=8)
        if not isinstance(said, dict) or said.get("status") != "ok":
            raise ApiError(0, "not-the-app", "The answer is not from Stremio Offline.")
        return said

    def server_version(self):
        """The version the server reports, or an empty string when it names none."""
        said = self.status()
        version = said.get("version") if isinstance(said, dict) else None
        return version.strip() if isinstance(version, str) else ""

    def network(self):
        """Whether the server sees this device outside the home network."""
        said = self.json("/api/network")
        if not isinstance(said, dict) or not isinstance(said.get("away"), bool):
            raise ApiError(0, "not-the-app", "The answer is not from Stremio Offline.")
        self.away = said["away"]
        return self.away

    def me(self):
        return self.json("/api/auth/me")

    def pair_start(self):
        return self.json("/api/auth/pair/start", {"deviceLabel": self.device_name[:80]})

    def pair_poll(self, token):
        return self.json("/api/auth/pair/poll", {"pollToken": token})

    def pair_cancel(self, token):
        return self.json("/api/auth/pair/cancel", {"pollToken": token})

    def login(self, username, password):
        """Sign in with a name and a password, remembering this device."""
        body = {"username": username, "password": password, "remember": True}
        if self.device_name:
            body["deviceName"] = self.device_name[:80]
        return self.json("/api/auth/login", body)

    def login_code(self, challenge, code):
        """Finish a two-factor sign-in with an app code or a recovery code."""
        compact = (code or "").strip().replace(" ", "")
        field = "code" if len(compact) == 6 and compact.isdigit() else "recoveryCode"
        body = {"challenge": challenge, field: compact}
        if self.device_name:
            body["deviceName"] = self.device_name[:80]
        return self.json("/api/auth/login/code", body)

    def sign_out(self, device=False):
        return self.json("/api/auth/logout", {"device": True} if device else {})

    def device_credential(self):
        """Enrol this signed-in device when its server issued the session before device accounts."""
        return self.json("/api/auth/device", {}, method="POST")

    def profiles(self):
        return self.json("/api/profiles")

    def switch_profile(self, own, pin=None, password=None):
        """Switch with one credential, without raising expected wrong-credential answers."""
        body = {"id": own}
        if pin is not None:
            body["pin"] = pin
        elif password is not None:
            body["password"] = password
        with self._lock:
            before = dict(self._cookies)
        try:
            answer = self.json("/api/profiles/switch", body, rotate=True)
        except ApiError as error:
            with self._lock:
                rotated = self._cookies != before
            if error.status == 0 and rotated:
                self._source_profile_list = None
                return {"status": "ok", "username": ""}
            if error.status == 401 and error.key == "err.badPin":
                return {"status": "pin"}
            if error.status == 401 and error.key == "err.badCredentials":
                return {"status": "password"}
            if error.status == 403 and error.key == "err.pinLocked":
                return {"status": "locked"}
            if error.status == 403 and error.key == "err.secondFactorRequired":
                return {"status": "second"}
            if error.status == 404:
                return {"status": "unavailable"}
            if error.status == 429:
                seconds = error.data.get("seconds", error.retry_after or 0)
                return {"status": "wait", "seconds": seconds}
            raise
        self._source_profile_list = None
        return {"status": "ok", "username": (answer or {}).get("username", "")}

    def forget_profile(self, own, pin=None, password=None):
        body = {"id": own}
        if pin is not None:
            body["pin"] = pin
        elif password is not None:
            body["password"] = password
        try:
            self.json("/api/profiles/forget", body)
        except ApiError as error:
            status = {
                (401, "err.badPin"): "pin",
                (401, "err.badCredentials"): "password",
                (403, "err.pinLocked"): "locked",
            }.get((error.status, error.key))
            if status:
                return {"status": status}
            if error.status == 404:
                return {"status": "unavailable"}
            if error.status == 429:
                seconds = error.data.get("seconds", error.retry_after or 0)
                return {"status": "wait", "seconds": seconds}
            raise
        return {"status": "ok"}

    def avatar_presets(self):
        answer = self.json("/api/avatar/presets")
        values = answer.get("presets") if isinstance(answer, dict) else []
        return [str(one) for one in values] if isinstance(values, list) else []

    def set_avatar(self, preset):
        answer = self.json("/api/auth/avatar", {"preset": preset}, method="PATCH")
        if not isinstance(answer, dict) or "avatar" not in answer:
            raise ApiError(0, "not-the-app", "The picture was not saved.")
        return answer["avatar"]

    def update_settings(self, patch):
        return self.json("/api/settings", patch, method="PATCH")

    def languages(self):
        return self.json("/api/languages") or []

    def home_layout(self):
        return self.json("/api/home/layout")

    def home(self, rows=None):
        return self.json("/api/home" + ("?rows=" + quote(",".join(rows), safe="") if rows is not None else ""), timeout=40)

    def source_parts(self, kind, title_id, name="", origin=None):
        """What to ask for the sources of a title, for `sources.Search`: our libraries, and each media
        server and addon by itself. `origin` is the item the title was opened from; its versions are
        there even when its server did not match them to the title."""
        where = "%s/%s" % (quote(kind, safe=""), quote(title_id, safe=""))
        origin = origin or {}

        def matched(library):
            def ask():
                named = "?" + urlencode({"name": name}) if name else ""
                try:
                    found = self.json(self._remote(library, "streams", kind, title_id) + named, timeout=15).get("streams") or []
                except ApiError as error:
                    if error.status == 401 or library != origin.get("libraryId"):
                        raise
                    found = []
                own = origin.get("itemId") if library == origin.get("libraryId") else None
                if own and not any((one.get("remoteItem") or {}).get("itemId") == own for one in found):
                    found = found + self.remote_sources(library, own)
                return found
            return ask

        def addon(position, key):
            def ask():
                found = self.json("/api/streams/%s?addon=%s" % (where, quote(key, safe="")), timeout=60)
                return [{**one, "_addonOrder": position} if isinstance(one, dict) else one for one in found or []]
            return ask

        return [lambda: self.json("/api/local-streams/" + where, timeout=60),
                lambda: [matched(one["id"]) for one in self.remote_libraries() if one.get("id") and one.get("enabled") is not False],
                lambda: [addon(position, one["key"]) for position, one in enumerate(
                    self.json("/api/stream-sources/" + where, timeout=30) or [])]]

    def library_source(self, path):
        return self.json("/api/library/source", {"path": path})

    def progress(self, key):
        return self.json("/api/progress/" + quote(key, safe=""))

    def save_progress(self, body):
        return self.json("/api/progress", body, timeout=10)

    def forget_progress(self, keys):
        """Takes the positions and the watched marks of these keys away."""
        return self.json("/api/progress/forget", {"keys": keys, "unwatched": True})

    def play(self, source_id, capabilities, start=0):
        return self.json("/api/playback", {"sourceId": source_id, "capabilities": capabilities, "time": start}, timeout=90)

    def intro_segments(self, imdb, season=None, episode=None):
        query = {"imdb": imdb}
        if season is not None and episode is not None:
            query.update({"season": season, "episode": episode})
        return self.json("/api/intro-segments?" + urlencode(query), timeout=10)

    def escalate(self, playback_id, at):
        """Has the server convert what Kodi could not play, from `at` seconds on."""
        return self.json("/api/playback/%s/escalate" % quote(playback_id, safe=""), {"time": at}, timeout=90)

    def ping(self, playback_id, paused):
        return self.json("/api/playback/%s/ping" % quote(playback_id, safe=""), {"paused": paused}, timeout=10)

    def stop(self, playback_id):
        return self.json("/api/playback/" + quote(playback_id, safe=""), method="DELETE", timeout=10)

    def subtitles(self, kind, title_id):
        return self.json("/api/subtitles/%s/%s" % (quote(kind, safe=""), quote(title_id, safe="")), timeout=20)

    def subtitle(self, subtitle_id, language, offset=0):
        return self.raw("/api/subtitle/%s?%s" % (quote(subtitle_id, safe=""), urlencode({"lang": language, "offset": offset})), timeout=20)

    # Titles, catalogues and search.

    def meta(self, kind, title_id):
        return self.json("/api/meta/%s/%s" % (quote(kind, safe=""), quote(title_id, safe="")), timeout=40)

    def extras(self, kind, title_id):
        return self.json("/api/meta/%s/%s/extras" % (quote(kind, safe=""), quote(title_id, safe="")), timeout=60)

    def season_ratings(self, title_id, season):
        return self.json("/api/meta/series/%s/seasons/%d/ratings" % (
            quote(title_id, safe=""), season), timeout=40)

    def person(self, tmdb_id):
        return self.json("/api/person/%s" % quote(str(tmdb_id), safe=""), timeout=40)

    def person_title(self, kind, tmdb_id):
        return self.json("/api/person/title/%s/%s" % (quote(kind, safe=""), quote(str(tmdb_id), safe="")), timeout=40)

    def film_series(self, title_id):
        return self.json("/api/meta/movie/%s/film-series" % quote(title_id, safe=""), timeout=60)

    def positions(self):
        """Every saved position of the account, newest first."""
        return self.json("/api/progress")

    def watched(self, kind, title_id):
        return self.json("/api/watched/title/%s/%s" % (quote(kind, safe=""), quote(title_id, safe="")))

    def mark_watched(self, kind, title_id, watched, season=None, episode=None, up_to=False):
        body = {"type": kind, "id": title_id, "watched": watched, "scope": "title" if season is None else "season" if episode is None else "upTo" if up_to else "episode"}
        if season is not None:
            body["season"] = season
        if episode is not None:
            body["episode"] = episode
        return self.json("/api/watched", body)

    def catalogues(self):
        return self.json("/api/catalogs")

    def catalogue(self, addon, kind, catalogue_id, skip=0, genre=None, extra=None):
        ask = {"addon": addon, "type": kind, "id": catalogue_id}
        if skip:
            ask["skip"] = skip
        if genre:
            ask["genre"] = genre
        for name, value in (extra or {}).items():
            ask["extra." + str(name)] = str(value)
        return self.json("/api/catalog?" + urlencode(ask), timeout=40)

    def search(self, query, cursor=None, kind="all", scope=None):
        """The add-on-only answer for a server without global search."""
        ask = {"query": query}
        if cursor:
            ask["cursor"] = cursor
        scope = scope if isinstance(scope, dict) else {}
        addon = scope.get("addonKey")
        catalog_type = scope.get("catalogType")
        catalog_id = scope.get("catalogId")
        wanted = catalog_type if kind == "all" and catalog_type in ("movie", "series") else kind
        if wanted in ("movie", "series"):
            ask["type"] = wanted
        if addon:
            ask["addon"] = addon
            if catalog_type and catalog_id:
                ask["catalogType"] = catalog_type
                ask["catalogId"] = catalog_id
        return self.json("/api/search?" + urlencode(ask), timeout=60)

    def global_search_start(self, body):
        return self.json("/api/search/everywhere", body, timeout=40)

    def global_search_poll(self, search_id, revision):
        """Waits until `revision` changes, or the server ends the wait."""
        return self.json("/api/search/everywhere/%s/poll" % quote(search_id, safe=""), {"revision": revision}, timeout=60)

    def global_search_page(self, search_id):
        return self.json("/api/search/everywhere/%s/page" % quote(search_id, safe=""), {}, timeout=15)

    def global_search_retry(self, search_id, source_id):
        return self.json("/api/search/everywhere/%s/sources/%s/retry" % (
            quote(search_id, safe=""), quote(source_id, safe="")), {}, timeout=15)

    def global_search_members(self, search_id, member_key, from_index=0):
        return self.json("/api/search/everywhere/%s/members/%s?from=%d" % (
            quote(search_id, safe=""), quote(member_key, safe=""), from_index), timeout=30)

    def global_search_end(self, search_id):
        return self.json("/api/search/everywhere/" + quote(search_id, safe=""), method="DELETE", timeout=10)

    def searchable(self):
        return self.json("/api/searchable") or []

    def search_state(self):
        return self.json("/api/search/state")

    def clear_search_history(self):
        return self.json("/api/search/history", method="DELETE")

    def record_search(self, query):
        return self.json("/api/search/history", {"query": query})

    def forget_search(self, query):
        return self.json("/api/search/history/forget", {"query": query})

    def search_people(self, query):
        return self.json("/api/person/search?" + urlencode({"query": query}))

    def source_order(self):
        """The source order for playback: this device's own when set, else the account's."""
        settings = self.json("/api/settings")
        settings = settings if isinstance(settings, dict) else {}
        self._source_profile_list = self._read_profiles()
        profiles = [str(one.get("id")) for one in self._source_profile_list if isinstance(one, dict) and one.get("id")]
        wire = effective_order(
            settings.get("streamSort"), settings.get("streamSortAway"),
            self.preferences.get("deviceStreamSort"), self.preferences.get("deviceStreamSortAway"),
            profiles, self.away)
        if wire.startswith("rule:"):
            name = wire[5:]
            return name if not profiles or name in profiles else profiles[0]
        return wire if wire in FIXED else (profiles[0] if profiles else "size-desc")

    def source_profiles(self):
        if self._source_profile_list is None:
            self._source_profile_list = self._read_profiles()
        return self._source_profile_list

    def _read_profiles(self):
        """The source rules; an account without the catalogue has none, and still plays its libraries."""
        try:
            answer = self.json("/api/source-profiles")
        except ApiError as error:
            if error.status != 403:
                raise
            return []
        return (answer.get("profiles") or []) if isinstance(answer, dict) else []

    def settings(self):
        answer = self.json("/api/settings")
        return answer if isinstance(answer, dict) else {}

    def trackers(self):
        answer = self.json("/api/trackers")
        if not isinstance(answer, dict):
            raise ApiError(0, "not-the-app", "The answer is not from Stremio Offline.")
        return answer

    def start_trakt_connect(self):
        return self.json("/api/trackers/trakt/connect", {}, method="POST")

    def trakt_connect_status(self):
        return self.json("/api/trackers/trakt/connect")

    def cancel_trakt_connect(self):
        return self.json("/api/trackers/trakt/connect", method="DELETE")

    def disconnect_trakt(self):
        return self.json("/api/trackers/trakt", method="DELETE")

    def sync_trakt(self):
        return self.json("/api/trackers/trakt/sync", {}, method="POST")

    def stream_sources(self, kind, title_id):
        return self.json("/api/stream-sources/%s/%s" % (quote(kind, safe=""), quote(title_id, safe=""))) or []

    def addons(self):
        return self.json("/api/addons") or []

    def still_watching(self):
        """After how many episodes in a row to ask whether anybody watches; 0 is never."""
        wanted = str(self.json("/api/settings").get("stillWatching") or "3")
        return 0 if wanted == "off" else int(wanted) if wanted.isdigit() else 3

    def resume_plays(self):
        """Whether OK on a card of Continue watching plays at once instead of opening its page."""
        return self.json("/api/settings").get("resumeOpen") == "play"

    def saved_titles(self):
        """The titles with a star; `key` is "type:id"."""
        return self.json("/api/watchlist")

    def resume(self, which, skip=0):
        return self.json("/api/resume?" + urlencode({"filter": which, "limit": 60, "skip": skip}), timeout=40)

    def favourites(self, which, skip=0):
        return self.json("/api/favorites?" + urlencode({"filter": which, "limit": 60, "skip": skip}), timeout=40)

    def lists(self):
        return self.json("/api/lists")

    def list_titles(self, own, skip=0):
        return self.json("/api/lists/%s?offset=%d&limit=60" % (quote(own, safe=""), skip))

    def pin_list(self, own, pinned):
        return self.json("/api/lists/%s/pin" % quote(own, safe=""), {"pinned": pinned}, method="PUT")

    def create_list(self, name):
        return self.json("/api/lists", {"name": name})

    def lists_containing(self, kind, title_id):
        return self.json("/api/lists/containing?" + urlencode({"type": kind, "id": title_id})).get("lists") or []

    def add_to_list(self, own, kind, title_id, name, origin):
        return self.json("/api/lists/%s/items" % quote(own, safe=""),
                         {"type": kind, "id": title_id, "name": name, "origin": origin})

    def remove_from_list(self, own, kind, title_id):
        return self.json("/api/lists/%s/items/%s/%s" % (quote(own, safe=""), quote(kind, safe=""), quote(title_id, safe="")),
                         method="DELETE")

    def save_title(self, kind, title_id, name, poster, wanted):
        return self.json("/api/watchlist", {"type": kind, "id": title_id, "name": name, "poster": poster, "favorite": wanted})

    def title_status(self, kind, title_id):
        return self.json("/api/title-status/%s/%s" % (quote(kind, safe=""), quote(title_id, safe="")))

    def save_title_status(self, kind, title_id, status, name=""):
        return self.json("/api/title-status/%s/%s" % (quote(kind, safe=""), quote(title_id, safe="")),
                         {"status": status, "name": name}, method="PUT")

    def follow_by_meta(self, kind, title_id):
        return self.json("/api/follows/by-meta/%s/%s" % (quote(kind, safe=""), quote(title_id, safe=""))).get("follow")

    def follow(self, kind, title_id=None, name=None, poster=None, addon_key=None):
        if isinstance(kind, dict):
            body = kind
        else:
            body = {"type": kind, "id": title_id, "name": name}
            if poster:
                body["poster"] = poster
            if addon_key:
                body["addonKey"] = addon_key
        return self.json("/api/follows", body)

    def update_follow(self, own, patch):
        return self.json("/api/follows/%s" % quote(own, safe=""), patch, method="PATCH")

    def unfollow(self, own):
        return self.json("/api/follows/%s" % quote(own, safe=""), method="DELETE")

    def follow_preview(self, own, start_mode, start_season=None, start_episode=None, ahead_count=None):
        asked = {"startMode": start_mode}
        if start_season is not None:
            asked["startSeason"] = start_season
        if start_episode is not None:
            asked["startEpisode"] = start_episode
        if ahead_count is not None:
            asked["aheadCount"] = ahead_count
        answer = self.json("/api/follows/%s/preview?%s" % (quote(own, safe=""), urlencode(asked)))
        return int(answer.get("count") or 0) if isinstance(answer, dict) else 0

    def libraries(self):
        return self.json("/api/libraries") or []

    def download(self, title, source_id=None, media=None, target=None):
        if isinstance(title, dict):
            body = title
        else:
            body = {"title": title, "sourceId": source_id, "media": media}
            if target:
                body["target"] = target
        return self.json("/api/downloads", body, timeout=30)

    def download_bulk(self, body):
        return self.json("/api/downloads/bulk", body, timeout=60)

    def prepare_bulk(self, body):
        return self.json("/api/downloads/bulk/prepare", body, timeout=60)

    def downloads(self):
        return self.json("/api/downloads")

    # Libraries: our own files, then those of Jellyfin, Emby and Plex.

    def library(self, path="", skip=0, series=None):
        """One page of a folder; without a path the libraries, or the content of the only one."""
        asked = {"path": path, "skip": skip, "limit": 60, "groupSeries": 1}
        if series is not None:
            asked["series"] = series
        return self.json("/api/library/browse?" + urlencode(asked), timeout=40)

    def library_title(self, path):
        """{"type", "id", "name", "videoId"?} of the title a file belongs to, or {}."""
        return self.json("/api/library/title?" + urlencode({"path": path}))

    def library_next(self, source_id):
        """{"path", "title"} of the file after a source from `library_source`, or None."""
        return self.json("/api/library/next/" + quote(source_id, safe=""))

    def start_shuffle(self, path):
        return self.json("/api/shuffle", {"path": path}, timeout=40)

    def start_remote_shuffle(self, library_id, parent_id=None):
        remote = {"libraryId": library_id}
        if parent_id is not None:
            remote["parentId"] = parent_id
        return self.json("/api/shuffle", {"remote": remote}, timeout=40)

    def shuffle_next(self, own):
        return self.json("/api/shuffle/%s/next" % quote(own, safe=""), {}, timeout=40)

    def delete_shuffle(self, own):
        return self.json("/api/shuffle/" + quote(own, safe=""), method="DELETE", timeout=10)

    def remote_libraries(self):
        return self.json("/api/remote-libraries", timeout=30).get("libraries") or []

    @staticmethod
    def _remote(library, *parts):
        return "/api/remote-libraries/" + "/".join(quote(str(part), safe="") for part in (library,) + parts)

    def remote_page(self, library, mode, parent=None, cursor=None, kind=None):
        """One page {items, cursor?}: every title of the library, or one of its folders. `mode` is "titles" or "folders"."""
        asked = {name: value for name, value in (("limit", 60), ("parentId", parent), ("mode", mode), ("cursor", cursor), ("type", kind)) if value}
        return self.json(self._remote(library, "browse") + "?" + urlencode(asked), timeout=40)

    def remote_preview(self, library, parent=None):
        """{"posters", "mosaic"?} for a library or a folder without a picture of its own."""
        return self.json(self._remote(library, "preview") + "?" + urlencode({"parentId": parent} if parent else {"artwork": "children"}), timeout=30) or {}

    def remote_item(self, library, item):
        return self.json(self._remote(library, "items", item), timeout=30).get("item") or {}

    def remote_episodes(self, library, item, cursor=None):
        """One page {items, cursor?} of the episodes of a series or a season."""
        asked = {name: value for name, value in (("limit", 100), ("cursor", cursor)) if value}
        return self.json(self._remote(library, "items", item, "episodes") + "?" + urlencode(asked), timeout=40)

    def remote_resume(self):
        """What the account has in progress on media servers, newest first."""
        return self.json("/api/remote-libraries/personal?filter=resume&limit=60", timeout=20).get("items") or []

    def remote_sources(self, library, item):
        return self.json(self._remote(library, "items", item, "sources"), timeout=40).get("streams") or []

    def remote_state(self, library, item):
        return self.json(self._remote(library, "items", item, "state"), timeout=20)

    def save_remote_state(self, library, item, patch):
        return self.json(self._remote(library, "items", item, "state"), patch, method="PATCH", timeout=15)

    def remote_playing(self, library, item, report):
        """Tells the media server what plays; `report` is what `readPlaybackReport` on the server takes."""
        return self.json(self._remote(library, "items", item, "playing"), report, timeout=10)
