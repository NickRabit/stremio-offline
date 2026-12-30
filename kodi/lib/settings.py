"""The account settings and profile switch, kept in the side panel."""

import datetime
import os
import re
import threading
from urllib.parse import unquote

import xbmcgui

from . import compat, picture
from .api import ApiError
from .device import DevicePreferences
from .diagnostics import diagnostics
from .shell import ADDON, FOLDER, PROFILE, explain, language, language_name, say, text, tv, tv_count
from .side import option

UI_LANGUAGES = (
    ("en", "English"), ("cs", "Čeština"), ("sk", "Slovenčina"), ("de", "Deutsch"),
    ("es", "Español"), ("fr", "Français"), ("it", "Italiano"), ("pl", "Polski"),
    ("pt-BR", "Português (Brasil)"), ("ru", "Русский"),
)
STILL_WATCHING = ("off", "2", "3", "4", "5")
START_VIEWS = ("home", "catalog", "library")
UP_NEXT = ("end", "pct97", "pct98", "pct99", "sec30", "sec60", "sec120", "sec180")
TRAKT_STATUSES = ("none", "pending", "linked", "denied", "expired", "failed")
TRAKT_POLL = 3.0
PROFILE_NAMES = {
    "rules.preset.balanced": "balanced", "rules.preset.best": "best", "rules.preset.smaller": "smaller",
    "rules.preset.myLanguage": "my_language", "rules.preset.uhd": "uhd", "rules.preset.maximum": "maximum",
}
BUILT_IN_ROWS = {
    "home.continue": "home_continue", "home.favorites": "home_favorites", "home.becauseRow": "home_because_row",
    "home.tonight": "home_tonight", "home.newEpisodes": "home_new_episodes",
    "home.readyToPlay": "home_ready_to_play", "home.recent": "home_recent", "home.toConfirm": "home_to_confirm",
}
CONTENT_LANGUAGES = {
    "ar": ("Arabic", "arabština"), "bg": ("Bulgarian", "bulharština"), "cs": ("Czech", "čeština"),
    "da": ("Danish", "dánština"), "de": ("German", "němčina"), "el": ("Greek", "řečtina"),
    "en": ("English", "angličtina"), "es": ("Spanish", "španělština"), "fi": ("Finnish", "finština"),
    "fr": ("French", "francouzština"), "he": ("Hebrew", "hebrejština"), "hi": ("Hindi", "hindština"),
    "hr": ("Croatian", "chorvatština"), "hu": ("Hungarian", "maďarština"), "it": ("Italian", "italština"),
    "ja": ("Japanese", "japonština"), "ko": ("Korean", "korejština"), "nl": ("Dutch", "nizozemština"),
    "no": ("Norwegian", "norština"), "pl": ("Polish", "polština"), "pt": ("Portuguese", "portugalština"),
    "ro": ("Romanian", "rumunština"), "ru": ("Russian", "ruština"), "sk": ("Slovak", "slovenština"),
    "sr": ("Serbian", "srbština"), "sv": ("Swedish", "švédština"), "tr": ("Turkish", "turečtina"),
    "uk": ("Ukrainian", "ukrajinština"), "zh": ("Chinese", "čínština"),
}
AVATAR_PRESET = re.compile(r"^[a-z0-9-]+$")


class SettingsMixin:
    """The account item's settings, its nested lists and the profile switcher."""

    def __init__(self, *args, **about):
        super().__init__(*args, **about)
        self.profile_folder = about.get("profile") or PROFILE
        self._settings_epoch = 0
        self._settings_changed = False
        self._settings = {}
        self._settings_languages = []
        self._settings_profiles = []
        self._settings_account = {}
        self._settings_layout = None
        self._settings_away = False
        self._settings_search = None
        self._settings_server = None
        self._settings_trakt = None
        self._trakt_token = 0
        self._settings_panels = {}
        self._settings_slots = {}
        self._settings_lock = threading.RLock()
        self._profile_loads = {}
        self._profile_requests = 0
        self._profile_removes = 0
        self._avatar_requests = 0

    def open_settings(self):
        """Open the settings root and read the account's current values."""
        self._settings_epoch += 1
        epoch = self._settings_epoch
        self._settings_changed = False
        root = self.open_side(tv("nav_settings"), None, left=self._leave_settings)
        self.work(self._read_settings, epoch, root)

    def _leave_settings(self):
        """What the page shows may hang on what was just changed: Home's rows, the hidden spoilers."""
        if self._settings_changed:
            self._settings_changed = False
            self.work(self._show_again)

    def _show_again(self, turn):
        self._settle_writes()
        if self.current(turn):
            self.retry()

    def _settings_alive(self, turn, epoch, root):
        return self.current(turn) and epoch == self._settings_epoch and self.side_open(root)

    @staticmethod
    def _optional(read, fallback, alive):
        try:
            answer = read()
        except ApiError as error:
            if error.status == 401:
                raise
            return fallback, alive()
        return (answer if answer is not None else fallback), alive()

    def _read_settings(self, turn, epoch, root):
        self._settle_writes()
        if not self._settings_alive(turn, epoch, root):
            return
        try:
            settings = self.client.settings()
        except ApiError as error:
            if error.status == 401:
                raise
            if self._settings_alive(turn, epoch, root):
                self.fill_side(root, self._root_actions(), note=explain(error))
            return
        if not self._settings_alive(turn, epoch, root):
            return
        alive = lambda: self._settings_alive(turn, epoch, root)
        languages, ok = self._optional(self.client.languages, [], alive)
        if not ok:
            return
        profiles, ok = self._optional(self.client.source_profiles, [], alive)
        if not ok:
            return
        account, ok = self._optional(self.client.me, {}, alive)
        if not ok:
            return
        try:
            layout = self.client.home_layout()
        except ApiError as error:
            if error.status == 401:
                raise
            if not alive():
                return
            layout = {"unavailable": True} if error.status == 404 else {"error": explain(error)}
        if not alive():
            return
        away, ok = self._optional(self.client.network, self._client_away(), alive)
        if not ok:
            return
        search, ok = self._optional(self.client.search_state, None, alive)
        if not ok:
            return
        version, ok = self._optional(self.client.server_version, None, alive)
        if not ok:
            return
        trakt = self._read_trakt(account if isinstance(account, dict) else {})
        if not alive():
            return
        with self._settings_lock:
            self._settings = dict(settings) if isinstance(settings, dict) else {}
            self._settings_languages = languages if isinstance(languages, list) else []
            self._settings_profiles = profiles if isinstance(profiles, list) else []
            self._settings_account = account if isinstance(account, dict) else {}
            self._settings_layout = layout if isinstance(layout, dict) else {}
            self._settings_away = away if isinstance(away, bool) else self._settings_away
            self._settings_search = search if isinstance(search, dict) else None
            self._settings_server = str(version).strip() if isinstance(version, str) and str(version).strip() else None
            self._settings_trakt = trakt
        self.fill_side(root, self._root_options(epoch, root))

    def _read_trakt(self, account):
        if account.get("child") or self._child():
            return None
        try:
            overview = self.client.trackers()
        except ApiError as error:
            if error.status == 401:
                raise
            if error.status in (403, 404):
                return None
            return {"error": explain(error)}
        if not isinstance(overview, dict):
            return None
        return {"overview": overview, "connect": {}}

    def _child(self):
        live = getattr(self.session, "account", None) or {}
        return bool(self._settings_account.get("child") or isinstance(live, dict) and live.get("child"))

    def _client_away(self):
        value = getattr(self.client, "away", self._settings_away)
        return value if isinstance(value, bool) else self._settings_away

    def _settle_writes(self):
        with self._settings_lock:
            slots = list(self._settings_slots.values())
        for slot in slots:
            with slot["condition"]:
                while slot["sending"] <= slot["generation"]:
                    slot["condition"].wait()

    def _root_actions(self):
        return [
            option(tv("auth_sign_out"), self._sign_out),
            option(text(32020), lambda: self.session.leave("close")),
        ]

    def _root_options(self, epoch, root):
        sections = (
            ("account", tv("tv_account"), self._account_summary()),
            ("browsing", tv("settings_section_appearance"), self._ui_language_name()),
            ("languages", tv("tv_settings_section_languages"), self._language_summary()),
            ("playback", tv("tv_settings_section_playback"), self._still_watching_label()),
            ("sources", tv("tv_settings_section_sources"), self._source_order_value(self._value("streamSort", "recommended"))),
            ("about", text(32180), self.client.base),
        )
        if self._child():
            sections = tuple(one for one in sections if one[0] in ("account", "about"))
        return [option(label, do=lambda key=key: self._open_section(epoch, key), under=value, keep=True)
                for key, label, value in sections] + [
            option(text(32021), self.retry),
            option(tv("auth_sign_out"), self._sign_out),
            option(text(32020), lambda: self.session.leave("close")),
        ]

    def _account_summary(self):
        name = self._account_name()
        return tv("auth_signed_in_as") % name if name else ""

    def _account_name(self):
        account = self._settings_account or getattr(self.session, "account", None) or {}
        return str(account.get("username") or "").strip()

    def _open_section(self, epoch, key):
        title = {
            "account": tv("tv_account"),
            "browsing": tv("settings_section_appearance"),
            "languages": tv("tv_settings_section_languages"),
            "playback": tv("tv_settings_section_playback"),
            "sources": tv("tv_settings_section_sources"),
            "about": text(32180),
        }[key]
        menu = self.open_side(title, None)
        menu.settings_section = key
        self._settings_panels[key] = menu
        self._render_section(menu, epoch)

    def _render_section(self, menu, epoch):
        key = menu.settings_section
        if key == "account":
            options = self._account_options(epoch, menu)
        elif key == "browsing":
            options = self._browsing_options(epoch, menu)
        elif key == "languages":
            options = self._language_options(epoch, menu)
        elif key == "playback":
            options = self._playback_options(epoch, menu)
        elif key == "sources":
            options = self._source_options(epoch, menu)
        else:
            options = self._about_options(epoch, menu)
        note = self._version_warning() if key == "about" else None
        self.fill_side(menu, options, note=note)

    def _choice(self, label, value, epoch, menu, field, choices):
        return option(label, do=lambda: self._open_choice(epoch, menu, field, choices),
                      under=value, keep=True)

    def _account_options(self, epoch, menu):
        name = self._account_name()
        options = [
            option(tv("tv_server_address"), under=self.client.base, off=True) if self._child()
            else option(tv("tv_server_address"), self._ask_server, under=self.client.base),
            option(tv("tv_account"), self._sign_out, under=tv("auth_signed_in_as") % name if name else ""),
            option(tv("avatar_title"), do=lambda: self._open_avatar_picker(epoch, menu), keep=True),
        ]
        if self._settings_trakt is not None:
            options.append(option(tv("trakt_title"), do=lambda: self._open_trakt(epoch),
                                  under=self._trakt_value(), keep=True))
        if self._settings_account.get("canSwitch"):
            options.append(option(tv("profiles_switch"),
                                  do=lambda: self._open_profiles(epoch), keep=True))
        return options

    def _browsing_options(self, epoch, menu):
        ui = self._ui_language_name()
        start = self._start_view()
        resume = self._resume_value()
        options = [
            self._choice(tv("settings_ui_language"), ui, epoch, menu, "uiLanguage", list(UI_LANGUAGES)),
            self._choice(tv("settings_start_view"), self._start_view_name(start), epoch, menu, "startView",
                         [(value, self._start_view_name(value)) for value in START_VIEWS]),
            self._choice(tv("settings_section_home"), self._home_layout_summary(), epoch, menu, "homeLayout", None),
            option(tv("settings_resume_open"),
                   do=lambda: self._write_setting(epoch, menu, "resumeOpen",
                                                 "detail" if resume == "play" else "play"),
                   under=tv("settings_resume_open_play" if resume == "play" else "settings_resume_open_detail"),
                   on=resume == "play", keep=True),
            option(tv("tv_hide_spoilers"),
                   do=lambda: self._write_setting(epoch, menu, "hideSpoilers",
                                                 not bool(self._settings.get("hideSpoilers"))),
                   under=tv("tv_on" if self._settings.get("hideSpoilers") else "tv_off"),
                   on=bool(self._settings.get("hideSpoilers")), keep=True),
        ]
        if self._can_clear_search():
            options.append(option(tv("settings_clear_search_history"),
                                  do=lambda: self._open_clear_search(epoch, menu), keep=True,
                                  under=tv("settings_clear_search_history_hint")))
        return options

    def _can_clear_search(self):
        search = self._settings_search
        return (isinstance(search, dict) and search.get("saveHistory") is not False
                and isinstance(search.get("recent"), list) and bool(search["recent"]))

    def _language_options(self, epoch, menu):
        languages = [(str(one.get("code") or ""), self._language_name(one.get("code")))
                     for one in self._settings_languages if isinstance(one, dict) and one.get("code")]
        first_audio = self._value("audioLanguage")
        second_audio = self._value("secondAudioLanguage", "en") or "en"
        first_subtitle = self._value("subtitleLanguage")
        second_subtitle = self._value("secondSubtitleLanguage", "en") or "en"
        return [
            self._choice(tv("settings_audio_language"), self._language_code_name(first_audio),
                         epoch, menu, "audioLanguage", languages),
            self._choice(tv("settings_audio_fallback"), self._second_language_name(second_audio),
                         epoch, menu, "secondAudioLanguage", [("none", tv("settings_audio_fallback_none"))] + languages),
            self._choice(tv("settings_subtitle_language"), self._language_code_name(first_subtitle),
                         epoch, menu, "subtitleLanguage", languages),
            self._choice(tv("settings_subtitle_fallback"), self._second_language_name(second_subtitle),
                         epoch, menu, "secondSubtitleLanguage", [("none", tv("settings_subtitle_fallback_none"))] + languages),
        ]

    def _playback_options(self, epoch, menu):
        values = [(value, self._still_watching_value(value)) for value in STILL_WATCHING]
        skip = bool(self._settings.get("skipSegmentsAuto"))
        return [
            self._choice(tv("settings_up_next_at"), self._up_next_label(self._up_next_value()),
                         epoch, menu, "upNextAt", [(value, self._up_next_label(value)) for value in UP_NEXT]),
            self._choice(tv("settings_still_watching"), self._still_watching_label(),
                         epoch, menu, "stillWatching", values),
            option(tv("tv_skip_segments_auto"),
                   do=lambda: self._write_setting(epoch, menu, "skipSegmentsAuto", not bool(self._settings.get("skipSegmentsAuto"))),
                   under=tv("tv_on" if skip else "tv_off"), on=skip, keep=True),
        ]

    def _source_options(self, epoch, menu):
        away = self._value("streamSortAway", "") or ""
        device = self._valid_device_sort("deviceStreamSort")
        device_away = self._valid_device_sort("deviceStreamSortAway")
        choices = [("", tv("settings_stream_sort_away_same"))] + self._stream_sort_choices()
        return [
            self._choice(tv("settings_stream_sort"), self._source_order_value(self._value("streamSort", "recommended")),
                         epoch, menu, "streamSort", self._stream_sort_choices()),
            self._choice(tv("settings_stream_sort_device"),
                         self._source_order_value(device) if device else tv("settings_stream_sort_device_account"),
                         epoch, menu, "deviceStreamSort", None),
            self._choice(tv("settings_stream_sort_away"), self._source_order_value(away) or tv("settings_stream_sort_away_same"),
                         epoch, menu, "streamSortAway", choices),
            self._choice(tv("settings_stream_sort_away_device"),
                         self._source_order_value(device_away) if device_away else tv("settings_stream_sort_device_account"),
                         epoch, menu, "deviceStreamSortAway", None),
            option(tv("settings_network_away" if self._settings_away else "settings_network_home"), off=True),
        ]

    def _about_options(self, epoch, menu):
        version = self._app_version()
        if self._settings_server:
            version = tv("tv_version_row") % (version, self._settings_server)
        return [
            option(tv("settings_device_name"), do=lambda: self._open_device_name(epoch, menu), keep=True,
                   under=self._device_name() or tv("settings_device_name_placeholder")),
            option(tv("tv_version"), under=version, off=True),
            option(tv("tv_server_address"), under=self.client.base, off=True),
            option(text(32022), do=lambda: self._show_diagnostics(), keep=True),
        ]

    def _show_diagnostics(self):
        self.open_side(text(32022), [], diagnostics(self.session.art.count))

    def _sign_out(self):
        self.ask(tv("auth_sign_out"), tv("tv_sign_out_confirm"), tv("auth_sign_out"),
                 lambda: self.session.leave("signout"))

    def _ask_server(self):
        self.ask(tv("tv_change_server"), tv("tv_change_server_text"), tv("tv_change_server"),
                 lambda: self.session.leave("server"))

    def _open_device_name(self, epoch, section):
        menu = self.open_side(tv("settings_device_name"), None, note=tv("settings_device_name_hint"))
        menu.device_section = section
        menu.device_epoch = epoch
        self._render_device_name(menu)

    def _render_device_name(self, menu):
        current = self._device_name()
        self.fill_side(menu, [
            option(tv("settings_device_name"), do=lambda: self._edit_device_name(menu), keep=True,
                   under=current or tv("settings_device_name_placeholder")),
            option(tv("tv_settings_device_name_clear"), do=lambda: self._save_device_name(menu, None),
                   off=not current, keep=True),
        ], note=tv("settings_device_name_hint"))

    def _edit_device_name(self, menu):
        if getattr(menu, "_device_busy", False):
            return
        typed = xbmcgui.Dialog().input(tv("settings_device_name"), self._device_name() or "")
        if not typed:
            return
        self._save_device_name(menu, typed.strip() or None)

    def _save_device_name(self, menu, value):
        if getattr(menu, "_device_busy", False):
            return
        menu._device_busy = True
        self._device_prefs().set("deviceName", value)
        section = getattr(menu, "device_section", None)
        epoch = getattr(menu, "device_epoch", self._settings_epoch)
        if section and self.side_open(section):
            self._render_section(section, epoch)
        if self._menus and self._menus[-1] is menu:
            self.back_side()
        self.work(self._announce_device_name)

    def _announce_device_name(self, turn):
        try:
            self.client.me()
        except ApiError as error:
            if error.status == 401:
                raise
        if not self.current(turn):
            return

    def _open_clear_search(self, epoch, section):
        menu = self.open_side(tv("settings_search_history"), None, note=tv("settings_search_history_confirm"))
        self.fill_side(menu, [
            option(tv("common_cancel"), self.back_side, keep=True),
            option(tv("settings_clear_search_history"),
                   do=lambda: self._clear_search(epoch, section, menu), keep=True),
        ], note=tv("settings_search_history_confirm"))

    def history_cleared(self):
        """The recent searches are gone; the search page shows it."""

    def _clear_search(self, epoch, section, confirm):
        if self._menus and self._menus[-1] is confirm:
            self.back_side()
        root = self._root_menu()
        if root is None:
            return
        previous = self._settings_search
        if isinstance(previous, dict):
            with self._settings_lock:
                self._settings_search = dict(previous, recent=[])
            if self.side_open(section):
                self._render_section(section, epoch)
        self.work(self._clear_search_history, epoch, root, section, previous)

    def _clear_search_history(self, turn, epoch, root, section, previous):
        try:
            answer = self.client.clear_search_history()
        except ApiError as error:
            if error.status == 401:
                raise
            if not self._settings_alive(turn, epoch, root):
                return
            with self._settings_lock:
                self._settings_search = previous
            if self.side_open(section):
                self._render_section(section, epoch)
            self._settings_error(explain(error))
            return
        if not self._settings_alive(turn, epoch, root):
            return
        with self._settings_lock:
            if isinstance(answer, dict):
                self._settings_search = answer
            elif isinstance(previous, dict):
                self._settings_search = dict(previous, recent=[])
        if self.side_open(section):
            self._render_section(section, epoch)
        self.history_cleared()
        xbmcgui.Dialog().notification("Stremio Offline", tv("settings_search_history_cleared"), time=3000, sound=False)

    @staticmethod
    def _trakt_link(overview):
        links = overview.get("links") if isinstance(overview, dict) else None
        for one in links if isinstance(links, list) else []:
            if isinstance(one, dict) and one.get("provider") == "trakt":
                return one
        return None

    @staticmethod
    def _trakt_capability(overview):
        if not overview.get("enabled"):
            return tv("trakt_unavailable")
        if not overview.get("clientIdConfigured"):
            return tv("trakt_no_client_id")
        if not overview.get("keyAvailable"):
            return tv("trakt_no_key")
        return ""

    def _trakt_value(self):
        trakt = self._settings_trakt
        if not isinstance(trakt, dict):
            return ""
        if trakt.get("error"):
            return str(trakt["error"])
        overview = trakt.get("overview") if isinstance(trakt.get("overview"), dict) else {}
        unavailable = self._trakt_capability(overview)
        if unavailable:
            return unavailable
        link = self._trakt_link(overview)
        if link is not None:
            return tv("trakt_linked_as") % str(link.get("serviceUserName") or "")
        return tv("trakt_not_linked")

    @staticmethod
    def _trakt_attribution():
        return option(tv("trakt_attribution"), off=True)

    @staticmethod
    def _trakt_status(value):
        data = value if isinstance(value, dict) else {}
        if data.get("status") not in TRAKT_STATUSES:
            return {"status": "none"}
        return data

    def _trakt_snapshot(self):
        with self._settings_lock:
            return self._settings_trakt

    def _render_account(self, epoch, root):
        if not root or epoch != self._settings_epoch or not self.side_open(root):
            return
        menu = self._settings_panels.get("account")
        if menu and self.side_open(menu):
            self._render_section(menu, epoch)

    def _trakt_store(self, epoch, root, state):
        with self._settings_lock:
            self._settings_trakt = state
        self._render_account(epoch, root)

    def _trakt_alive(self, turn, epoch, root, panel, token):
        return (self._settings_alive(turn, epoch, root) and token == self._trakt_token
                and self.side_open(panel))

    def _trakt_hide(self, epoch, root, panel):
        with self._settings_lock:
            self._settings_trakt = None
        self._trakt_token += 1
        self._render_account(epoch, root)
        with self._side_lock:
            top = self._menus[-1] if self._menus else None
        if top is not None and getattr(top, "trakt_confirm", False):
            self.back_side()
        with self._side_lock:
            top = self._menus[-1] if self._menus else None
        if top is panel:
            self.back_side()

    def _trakt_fail(self, turn, epoch, root, panel, token, words):
        if not self._trakt_alive(turn, epoch, root, panel, token):
            return
        self._trakt_store(epoch, root, {"error": words})
        if self._trakt_alive(turn, epoch, root, panel, token):
            self.fill_side(panel, [self._trakt_attribution()], note=words)

    def _trakt_read(self, turn, epoch, root, panel, token, read, hide=False):
        """Reads one Trakt answer, or shows why it failed; (ok, answer)."""
        try:
            answer = read()
        except ApiError as error:
            if error.status == 401:
                raise
            if not self._trakt_alive(turn, epoch, root, panel, token):
                return False, None
            if hide and error.status in (403, 404):
                self._trakt_hide(epoch, root, panel)
            else:
                self._trakt_fail(turn, epoch, root, panel, token, explain(error))
            return False, None
        if not self._trakt_alive(turn, epoch, root, panel, token):
            return False, None
        return True, answer

    def _open_trakt(self, epoch):
        root = self._root_menu()
        if root is None:
            return
        self._trakt_token += 1
        token = self._trakt_token
        panel = self.open_side(tv("trakt_title"), None, note=tv("common_loading"))
        panel.trakt_panel = True
        self.work(self._read_trakt_panel, epoch, root, panel, token)

    def _read_trakt_panel(self, turn, epoch, root, panel, token):
        ok, overview = self._trakt_read(turn, epoch, root, panel, token, self.client.trackers, hide=True)
        if not ok:
            return
        ok, connect = self._trakt_read(turn, epoch, root, panel, token, self.client.trakt_connect_status)
        if not ok:
            return
        if not self._trakt_alive(turn, epoch, root, panel, token):
            return
        overview = overview if isinstance(overview, dict) else {}
        connect = self._trakt_status(connect)
        if connect.get("status") == "linked":
            self._trakt_fetch_linked(turn, epoch, root, panel, token)
            return
        self._trakt_store(epoch, root, {"overview": overview, "connect": connect})
        self._trakt_show_and_poll(turn, epoch, root, panel, token)

    def _trakt_fetch_linked(self, turn, epoch, root, panel, token):
        ok, overview = self._trakt_read(turn, epoch, root, panel, token, self.client.trackers)
        if not ok:
            return
        self._trakt_store(epoch, root, {"overview": overview if isinstance(overview, dict) else {}, "connect": {}})
        self._trakt_show_and_poll(turn, epoch, root, panel, token)

    def _start_trakt(self, epoch, root, panel, action):
        if epoch != self._settings_epoch or not self.side_open(panel):
            return
        self._trakt_token += 1
        token = self._trakt_token
        self.fill_side(panel, None, note=tv("common_loading"))
        self.work(self._run_trakt, epoch, root, panel, token, action)

    def _run_trakt(self, turn, epoch, root, panel, token, action):
        calls = {
            "connect": lambda: self.client.start_trakt_connect(),
            "cancel": lambda: self.client.cancel_trakt_connect() or {"status": "none"},
            "sync": self.client.sync_trakt,
            "disconnect": self.client.disconnect_trakt,
        }
        ok, result = self._trakt_read(turn, epoch, root, panel, token, calls[action])
        if not ok:
            return
        ready = self._trakt_snapshot()
        overview = ready.get("overview") if isinstance(ready, dict) and isinstance(ready.get("overview"), dict) else {}
        if action == "cancel":
            self._trakt_store(epoch, root, {"overview": overview, "connect": {"status": "none"}})
            self._trakt_show_and_poll(turn, epoch, root, panel, token)
            return
        if action == "connect":
            status = self._trakt_status(result)
            if status.get("status") != "linked":
                self._trakt_store(epoch, root, {"overview": overview, "connect": status})
                self._trakt_show_and_poll(turn, epoch, root, panel, token)
                return
        ok, overview = self._trakt_read(turn, epoch, root, panel, token, self.client.trackers)
        if not ok:
            return
        self._trakt_store(epoch, root, {"overview": overview if isinstance(overview, dict) else {}, "connect": {}})
        self._trakt_show_and_poll(turn, epoch, root, panel, token)

    def _trakt_show_and_poll(self, turn, epoch, root, panel, token):
        kind = self._show_trakt(turn, epoch, root, panel, token)
        while kind and self._trakt_alive(turn, epoch, root, panel, token):
            threading.Event().wait(TRAKT_POLL)
            if not self._trakt_alive(turn, epoch, root, panel, token):
                return
            try:
                if kind == "connect":
                    answer = self.client.trakt_connect_status()
                else:
                    answer = self.client.trackers()
            except ApiError as error:
                if error.status == 401:
                    raise
                if not self._trakt_alive(turn, epoch, root, panel, token):
                    return
                if kind == "sync":
                    continue
                self._trakt_fail(turn, epoch, root, panel, token, explain(error))
                return
            if not self._trakt_alive(turn, epoch, root, panel, token):
                return
            ready = self._trakt_snapshot()
            overview = ready.get("overview") if isinstance(ready, dict) and isinstance(ready.get("overview"), dict) else {}
            if kind == "connect":
                status = self._trakt_status(answer)
                if status.get("status") == "linked":
                    self._trakt_fetch_linked(turn, epoch, root, panel, token)
                    return
                self._trakt_store(epoch, root, {"overview": overview, "connect": status})
            else:
                self._trakt_store(epoch, root, {"overview": answer if isinstance(answer, dict) else {}, "connect": {}})
            kind = self._show_trakt(turn, epoch, root, panel, token)

    def _show_trakt(self, turn, epoch, root, panel, token):
        if not self._trakt_alive(turn, epoch, root, panel, token):
            return None
        options, note, poll = self._trakt_view(epoch, root, panel, self._trakt_snapshot())
        if not self._trakt_alive(turn, epoch, root, panel, token):
            return None
        if isinstance(note, dict):
            self.fill_side(panel, options, note="", scan=note)
        else:
            self.fill_side(panel, options, note=note)
        return poll

    @staticmethod
    def _trakt_number(value):
        try:
            return max(0, int(value or 0))
        except (TypeError, ValueError):
            return 0

    def _trakt_view(self, epoch, root, panel, trakt):
        attribution = self._trakt_attribution()
        if not isinstance(trakt, dict):
            return [attribution], tv("common_loading"), None
        if trakt.get("error"):
            return [attribution], str(trakt["error"]), None
        overview = trakt.get("overview") if isinstance(trakt.get("overview"), dict) else {}
        connect = trakt.get("connect") if isinstance(trakt.get("connect"), dict) else {}
        unavailable = self._trakt_capability(overview)
        if unavailable:
            return [attribution], unavailable, None
        status = str(connect.get("status") or "none")
        if status == "pending":
            url = str(connect.get("verificationUrl") or "")
            return [
                option(tv("common_cancel"), do=lambda: self._start_trakt(epoch, root, panel, "cancel"), keep=True),
                attribution,
            ], {"lead": tv("trakt_code_lead"), "picture": picture.qr_file(PROFILE, url) if url else "",
                "code": str(connect.get("userCode") or ""), "link": url, "after": tv("trakt_waiting")}, "connect"
        terminal = {"denied": "trakt_denied", "expired": "trakt_expired", "failed": "trakt_failed"}.get(status)
        if terminal:
            return [
                option(tv("trakt_connect"), do=lambda: self._start_trakt(epoch, root, panel, "connect"), keep=True),
                attribution,
            ], tv(terminal), None
        link = self._trakt_link(overview)
        linked_name = str((link or {}).get("serviceUserName") or "").strip()
        if not linked_name and status == "linked":
            linked_name = str(connect.get("serviceUserName") or "").strip()
        if not linked_name:
            return [
                option(tv("trakt_connect"), do=lambda: self._start_trakt(epoch, root, panel, "connect"), keep=True),
                attribution,
            ], tv("trakt_not_linked"), None
        options = [option(tv("trakt_linked_as") % linked_name, off=True)]
        link_state = link.get("state") if isinstance(link, dict) else None
        if link_state == "needs-sign-in":
            options.append(option(tv("trakt_needs_sign_in"), off=True))
        elif link_state == "limit":
            options.append(option(tv("trakt_limit"), off=True))
        pending = self._trakt_number(link.get("pending")) if isinstance(link, dict) else 0
        if pending > 0:
            options.append(option(tv_count("trakt_pending", pending), off=True))
        failed = self._trakt_number(link.get("couldNotSend")) if isinstance(link, dict) else 0
        if failed > 0:
            options.append(option(tv_count("trakt_could_not_send", failed), off=True))
        options.append(option(self._trakt_sync_line(link), off=True))
        skipped = self._trakt_number(link.get("skipped")) if isinstance(link, dict) else 0
        if skipped > 0:
            options.append(option(tv("trakt_skipped") % skipped, off=True))
        if link is not None and link_state != "needs-sign-in":
            options.append(option(tv("trakt_sync_now"),
                                  do=lambda: self._start_trakt(epoch, root, panel, "sync"),
                                  off=link.get("syncing") is True, keep=True))
        if link is not None and link_state == "needs-sign-in":
            options.append(option(tv("trakt_connect"),
                                  do=lambda: self._start_trakt(epoch, root, panel, "connect"), keep=True))
        options.append(option(tv("trakt_disconnect"),
                              do=lambda: self._trakt_ask_disconnect(epoch, root, panel), keep=True))
        options.append(attribution)
        poll = "sync" if isinstance(link, dict) and link.get("syncing") is True else None
        return options, "", poll

    @staticmethod
    def _trakt_sync_line(link):
        if not isinstance(link, dict):
            return tv("trakt_not_synced")
        if link.get("syncing") is True:
            return tv("trakt_syncing")
        formatted = SettingsMixin._trakt_last_sync(link.get("lastSyncAt"))
        return tv("trakt_last_sync") % formatted if formatted else tv("trakt_not_synced")

    @staticmethod
    def _trakt_last_sync(value):
        text = str(value or "")[:19]
        if len(text) < 19:
            return ""
        try:
            when = datetime.datetime.strptime(text, "%Y-%m-%dT%H:%M:%S")
        except ValueError:
            return ""
        return when.replace(tzinfo=datetime.timezone.utc).astimezone().strftime("%x %X")

    def _trakt_ask_disconnect(self, epoch, root, panel):
        if epoch != self._settings_epoch or not self.side_open(panel):
            return
        confirm = self.open_side(tv("trakt_title"), None, note=tv("trakt_disconnect_confirm"))
        confirm.trakt_confirm = True
        self.fill_side(confirm, [
            option(tv("common_cancel"), self.back_side, keep=True),
            option(tv("trakt_disconnect"),
                   do=lambda: self._trakt_confirm_disconnect(epoch, root, panel, confirm), keep=True),
        ], note=tv("trakt_disconnect_confirm"))

    def _trakt_confirm_disconnect(self, epoch, root, panel, confirm):
        if self._menus and self._menus[-1] is confirm:
            self.back_side()
        self._start_trakt(epoch, root, panel, "disconnect")

    def _open_choice(self, epoch, section, field, choices):
        if field == "homeLayout":
            self._open_home_layout(epoch, section)
            return
        title = {
            "uiLanguage": tv("settings_ui_language"),
            "startView": tv("settings_start_view"),
            "audioLanguage": tv("settings_audio_language"),
            "secondAudioLanguage": tv("settings_audio_fallback"),
            "subtitleLanguage": tv("settings_subtitle_language"),
            "secondSubtitleLanguage": tv("settings_subtitle_fallback"),
            "stillWatching": tv("settings_still_watching"),
            "streamSort": tv("settings_stream_sort"),
            "streamSortAway": tv("settings_stream_sort_away"),
            "upNextAt": tv("settings_up_next_at"),
            "deviceStreamSort": tv("settings_stream_sort_device"),
            "deviceStreamSortAway": tv("settings_stream_sort_away_device"),
        }[field]
        if field in ("deviceStreamSort", "deviceStreamSortAway"):
            choices = [("", tv("settings_stream_sort_device_account"))] + self._stream_sort_choices()
            current = self._valid_device_sort(field)
        else:
            current = self._choice_current(field)
        menu = self.open_side(title, None)
        options = [option(label, do=lambda value=value: self._pick(epoch, section, field, value),
                          on=value == current, keep=True)
                   for value, label in choices]
        self.fill_side(menu, options, note=self._choice_note(field))

    @staticmethod
    def _choice_note(field):
        return {
            "streamSort": tv("settings_default_rules_hint"),
            "deviceStreamSort": tv("settings_stream_sort_device_hint"),
            "streamSortAway": tv("settings_stream_sort_away_hint"),
            "deviceStreamSortAway": tv("settings_stream_sort_away_device_hint"),
        }.get(field, "")

    def _choice_current(self, field):
        value = self._value(field, "")
        if field == "streamSort":
            options = self._stream_sort_choices()
            wanted = value
            if wanted not in [wire for wire, _ in options]:
                wanted = options[0][0] if options else wanted
            return wanted
        if field == "streamSortAway":
            return value or ""
        if field == "startView":
            value = str(value or "home")
            return value if value in START_VIEWS else "home"
        if field == "upNextAt":
            value = str(value or "end")
            return value if value in UP_NEXT else "end"
        return value

    def _pick(self, epoch, section, field, value):
        if not (self.side_open(section) and epoch == self._settings_epoch):
            return
        self.back_side()
        if field in ("deviceStreamSort", "deviceStreamSortAway"):
            self._device_prefs().set(field, value or None)
            self._render_section(section, epoch)
            return
        self._write_setting(epoch, section, field, value)

    def _write_setting(self, epoch, menu, field, value):
        root = self._root_menu()
        if root is None:
            return
        self._settings_changed = self._settings_changed or field in ("hideSpoilers", "resumeOpen")
        slot = self._slot(field, self._value(field))
        with self._settings_lock:
            old = self._settings.get(field, slot["confirmed"])
            slot["generation"] += 1
            token = slot["generation"]
            self._settings[field] = value
        self._update_root(epoch, root)
        menu.note = ""
        self._render_section(menu, epoch)
        self.work(self._save_setting, epoch, root, menu, field, value, old, token)

    def _save_setting(self, turn, epoch, root, menu, field, value, old, token):
        slot = self._slot(field, old)
        with slot["condition"]:
            while slot["sending"] != token:
                slot["condition"].wait()
            slot["sending"] = token
        error = None
        answer = None
        try:
            answer = self.client.update_settings({field: value})
            accepted = self._accepted(field, answer)
            slot["confirmed"] = accepted
        except ApiError as caught:
            if caught.status == 401:
                with slot["condition"]:
                    slot["sending"] = token + 1
                    slot["condition"].notify_all()
                raise
            error = caught
        finally:
            with slot["condition"]:
                if slot["sending"] == token:
                    slot["sending"] = token + 1
                    slot["condition"].notify_all()
        if not self._settings_alive(turn, epoch, root):
            return
        with self._settings_lock:
            latest = token == slot["generation"]
            if latest:
                self._settings[field] = slot["confirmed"] if error else self._accepted(field, answer)
        if latest and self.side_open(menu):
            if not error:
                menu.note = ""
            self._render_section(menu, epoch)
        if error:
            self._settings_error(explain(error))

    def _accepted(self, field, answer):
        said = answer if isinstance(answer, dict) else {}
        if field == "streamSortAway":
            return said.get(field, "") or ""
        if field == "resumeOpen":
            return "play" if said.get(field) == "play" else "detail"
        if field == "startView":
            value = said.get(field, "home")
            return value if value in START_VIEWS else "home"
        if field == "upNextAt":
            value = said.get(field, "end")
            return value if value in UP_NEXT else "end"
        if field in ("hideSpoilers", "skipSegmentsAuto"):
            return bool(said.get(field, False))
        return said.get(field, self._settings.get(field))

    def _slot(self, key, initial):
        with self._settings_lock:
            slot = self._settings_slots.get(key)
            if slot is None:
                slot = {"generation": 0, "sending": 1, "confirmed": initial,
                        "condition": threading.Condition(self._settings_lock)}
                self._settings_slots[key] = slot
            return slot

    def _settings_error(self, words):
        with self._side_lock:
            top = self._menus[-1] if self._menus else None
        if top and getattr(top, "settings_root", False):
            top.note = words
            self.fill_side(top, self._root_options(self._settings_epoch, top), note=words)
        elif top and hasattr(top, "settings_section"):
            self._render_section(top, self._settings_epoch)
            top.note = words
            self.fill_side(top, top.options, note=words)
        elif top:
            top.note = words
            self.fill_side(top, top.options, note=words)
        else:
            say(words)

    def _root_menu(self):
        with self._side_lock:
            for menu in self._menus:
                if getattr(menu, "settings_root", False):
                    return menu
            if self._menus:
                self._menus[0].settings_root = True
                return self._menus[0]
        return None

    def _update_root(self, epoch, root):
        if root and self.side_open(root):
            root.note = ""
            self.fill_side(root, self._root_options(epoch, root), note="")

    def _value(self, field, fallback=None):
        with self._settings_lock:
            return self._settings.get(field, fallback)

    def _ui_language_name(self):
        code = self._value("uiLanguage")
        return next((name for own, name in UI_LANGUAGES if own == code), str(code or "English"))

    def _language_summary(self):
        audio = self._language_code_name(self._value("audioLanguage"))
        subtitle = self._language_code_name(self._value("subtitleLanguage"))
        return " · ".join(one for one in (audio, subtitle) if one)

    def _language_code_name(self, code):
        if not code:
            return ""
        return self._language_name(code)

    @staticmethod
    def _language_name(code):
        code = str(code or "").lower()
        if code in CONTENT_LANGUAGES:
            return CONTENT_LANGUAGES[code][1 if language() == "cs" else 0]
        words = language_name(str(code or ""))
        return words[:1].upper() + words[1:] if words else str(code or "").upper()

    def _second_language_name(self, code):
        if code == "none":
            return tv("settings_audio_fallback_none")
        return self._language_code_name(code)

    def _resume_value(self):
        return "play" if self._value("resumeOpen") == "play" else "detail"

    def _start_view(self):
        value = self._value("startView", "home")
        return value if value in START_VIEWS else "home"

    @staticmethod
    def _start_view_name(value):
        return tv({"home": "nav_home", "catalog": "nav_catalog", "library": "nav_library"}[value])

    @staticmethod
    def _still_watching_value(value):
        if value == "off":
            return tv("settings_still_watching_off")
        return tv("settings_still_watching_after") % value

    def _still_watching_label(self):
        value = str(self._value("stillWatching", "3") or "3")
        if value not in STILL_WATCHING:
            value = "3"
        return self._still_watching_value(value)

    def _up_next_value(self):
        value = str(self._value("upNextAt", "end") or "end")
        return value if value in UP_NEXT else "end"

    @staticmethod
    def _up_next_label(value):
        if value == "end":
            return tv("settings_up_next_end")
        if value.startswith("pct") and value[3:] in ("97", "98", "99"):
            return tv("settings_up_next_percent") % int(value[3:])
        if value == "sec30":
            return tv("settings_up_next_seconds") % 30
        return tv("settings_up_next_minutes") % {"sec60": 1, "sec120": 2, "sec180": 3}.get(value, 3)

    def _device_prefs(self):
        return DevicePreferences(os.path.join(self.profile_folder, "device.json"))

    def _device_name(self):
        return self._device_prefs().get("deviceName")

    def _profile_ids(self):
        return [str(one.get("id")) for one in self._settings_profiles if isinstance(one, dict) and one.get("id")]

    def _valid_device_sort(self, field):
        value = self._device_prefs().get(field) or ""
        if value in ("size-desc", "size-asc", "addon"):
            return value
        if value.startswith("rule:") and len(value) > 5:
            profiles = self._profile_ids()
            if not profiles or value[5:] in profiles:
                return value
        return ""

    @staticmethod
    def _app_version():
        return str(ADDON.getAddonInfo("version") or "")

    @staticmethod
    def _differs_in_minor(app, server):
        own, theirs = str(app or "").strip().split("."), str(server or "").strip().split(".")
        if len(own) < 2 or len(theirs) < 2:
            return False
        try:
            return (int(own[0]), int(own[1])) != (int(theirs[0]), int(theirs[1]))
        except ValueError:
            return False

    def _version_warning(self):
        app, server = self._app_version(), self._settings_server
        if server and self._differs_in_minor(app, server):
            return tv("tv_version_mismatch") % (server, app)
        return ""

    def _profile_name(self, profile):
        known = PROFILE_NAMES.get(str(profile.get("nameKey") or ""))
        if known:
            return tv("rules_preset_" + known)
        return str(profile.get("name") or profile.get("id") or "")

    def _stream_sort_choices(self):
        options = [("rule:" + str(one["id"]), self._profile_name(one))
                   for one in self._settings_profiles if isinstance(one, dict) and one.get("id")]
        options += [
            ("size-desc", tv("sources_sort_largest")),
            ("size-asc", tv("sources_sort_smallest")),
            ("addon", tv("sources_sort_addon")),
        ]
        return options

    def _source_order_value(self, value):
        value = str(value or "")
        choices = self._stream_sort_choices()
        if value == "recommended":
            first = next((label for wire, label in choices if wire.startswith("rule:")), None)
            return first or tv("sources_sort_recommended")
        # A child does not get the family's rules, so its own has no name here.
        return dict(choices).get(value, "" if value.startswith("rule:") else value)

    def _home_layout_summary(self):
        layout = self._settings_layout or {}
        if layout.get("unavailable"):
            return tv("tv_home_layout_unavailable")
        if layout.get("error"):
            return layout["error"]
        rows = [one for one in layout.get("rows", []) if isinstance(one, dict) and one.get("added")]
        return text(32181) % sum(1 for one in rows if one.get("shown"))

    def _open_home_layout(self, epoch, section):
        layout = self._settings_layout or {}
        if layout.get("unavailable") or layout.get("error"):
            return
        menu = self.open_side(tv("settings_section_home"), None)
        menu.home_layout = True
        self._settings_panels["homeLayout"] = menu
        self._render_home_layout(epoch, section, menu)

    def _render_home_layout(self, epoch, section, menu):
        rows = [one for one in (self._settings_layout or {}).get("rows", [])
                if isinstance(one, dict) and one.get("added") and one.get("id")]
        options = [option(self._home_row_name(row),
                          do=lambda own=row["id"], label=self._home_row_name(row):
                              self._open_home_actions(epoch, section, menu, own, label),
                          under=tv("tv_home_layout_shown" if row.get("shown") else "tv_home_layout_hidden"),
                          keep=True)
                   for row in rows]
        options.append(option(tv("tv_home_layout_reset"),
                              do=lambda: self._reset_home_layout(epoch, section), keep=True))
        self.fill_side(menu, options, note=tv("tv_home_layout_note"))

    def _home_row_name(self, row):
        label = str(row.get("label") or "")
        if row.get("kind") in ("list", "filter"):
            return label
        if row.get("kind") == "builtin":
            key = BUILT_IN_ROWS.get(label)
            return tv(key) if key else compat.without_prefix(label, "home.")
        parts = str(row.get("id") or "").split(":")
        if len(parts) == 4 and parts[0] == "catalog":
            kind = unquote(parts[2])
            named = {"movie": "catalog_type_movie", "series": "catalog_type_series"}.get(kind)
            return "%s (%s)" % (label, tv(named) if named else kind)
        return label or str(row.get("id") or "")

    def _open_home_actions(self, epoch, section, layout_menu, own, label):
        rows = [one for one in (self._settings_layout or {}).get("rows", [])
                if isinstance(one, dict) and one.get("added")]
        ids = [str(one.get("id")) for one in rows]
        row = next((one for one in rows if one.get("id") == own), None)
        if row is None:
            return
        at = ids.index(own) if own in ids else -1
        menu = self.open_side(label, None)
        options = [
            option(tv("tv_home_hide" if row.get("shown") else "tv_home_show"),
                   do=lambda: self._change_home_layout(epoch, section, layout_menu, "toggle", own), keep=True),
        ]
        if own != "confirm":
            options += [
                option(tv("tv_home_move_up"),
                       do=lambda: self._change_home_layout(epoch, section, layout_menu, "up", own),
                       off=at <= 0, keep=True),
                option(tv("tv_home_move_down"),
                       do=lambda: self._change_home_layout(epoch, section, layout_menu, "down", own),
                       off=at < 0 or at + 1 >= len(rows), keep=True),
                option(tv("tv_home_move_top"),
                       do=lambda: self._change_home_layout(epoch, section, layout_menu, "top", own),
                       off=at <= 0, keep=True),
            ]
        self.fill_side(menu, options)

    def _change_home_layout(self, epoch, section, layout_menu, action, own):
        layout = self._layout_arrays()
        rows = [dict(one) for one in (self._settings_layout or {}).get("rows", [])
                if isinstance(one, dict) and one.get("added")]
        if action == "toggle":
            hidden = list(layout["hidden"])
            if own in hidden:
                hidden.remove(own)
            else:
                hidden.append(own)
            layout["hidden"] = hidden
            for row in rows:
                if row.get("id") == own:
                    row["shown"] = own not in hidden
        else:
            order = list(layout["order"])
            if own in order:
                at = order.index(own)
                to = max(0, at - 1) if action == "up" else min(len(order) - 1, at + 1)
                if action == "top":
                    to = 0
                order.pop(at)
                order.insert(to, own)
                layout["order"] = order
                rows = [next((row for row in rows if row.get("id") == one), None) for one in order]
                rows = [row for row in rows if row]
        self._save_layout(epoch, section, layout_menu, layout, rows)

    def _reset_home_layout(self, epoch, section):
        rows = [dict(one, shown=True) for one in (self._settings_layout or {}).get("rows", [])
                if isinstance(one, dict) and one.get("added")]
        self._save_layout(epoch, section, self._settings_panels.get("homeLayout"), None, rows)

    def _layout_arrays(self):
        state = (self._settings_layout or {}).get("layout") or {}
        return {"order": list(state.get("order") or []), "hidden": list(state.get("hidden") or []),
                "feeds": list(state.get("feeds") or [])}

    def _save_layout(self, epoch, section, menu, layout, rows):
        root = self._root_menu()
        if root is None:
            return
        self._settings_changed = True
        slot = self._slot("homeLayout", self._layout_arrays())
        old = self._layout_snapshot()
        shown = layout if layout is not None else {"order": [], "hidden": [], "feeds": []}
        with self._settings_lock:
            slot["generation"] += 1
            token = slot["generation"]
            current = self._settings_layout or {}
            self._settings_layout = {"rows": rows, "layout": shown, **((
                {"unavailable": True} if current.get("unavailable") else {"error": current["error"]}
            ) if current.get("error") else {})}
        self._update_root(epoch, root)
        if menu:
            menu.note = tv("tv_home_layout_note")
            self._render_home_layout(epoch, section, menu)
            if self._menus and self._menus[-1] is not menu:
                self.back_side()
        self.work(self._write_layout, epoch, root, menu, None if layout is None else dict(layout), token, old)

    def _layout_snapshot(self):
        current = self._settings_layout or {}
        return {"rows": [dict(one) for one in current.get("rows", []) if isinstance(one, dict)],
                "layout": self._layout_arrays()}

    def _write_layout(self, turn, epoch, root, menu, layout, token, old):
        slot = self._slot("homeLayout", old["layout"])
        with slot["condition"]:
            while slot["sending"] != token:
                slot["condition"].wait()
            slot["sending"] = token
        error = None
        answer = None
        fresh_rows = None
        try:
            answer = self.client.update_settings({"homeLayout": layout})
            saved = self._saved_layout(answer)
            if layout is None:
                fresh = self.client.home_layout()
                saved = self._saved_layout(fresh)
                fresh_rows = [
                    dict(one) for one in (fresh or {}).get("rows", [])
                    if isinstance(one, dict) and one.get("added") and one.get("id")
                ]
            slot["confirmed"] = saved if saved is not None else (
                layout if layout is not None else {"order": [], "hidden": [], "feeds": []}
            )
        except ApiError as caught:
            if caught.status == 401:
                with slot["condition"]:
                    slot["sending"] = token + 1
                    slot["condition"].notify_all()
                raise
            error = caught
        finally:
            with slot["condition"]:
                if slot["sending"] == token:
                    slot["sending"] = token + 1
                    slot["condition"].notify_all()
        if not self._settings_alive(turn, epoch, root):
            return
        with self._settings_lock:
            latest = token == slot["generation"]
            if latest and error:
                confirmed = slot["confirmed"]
                self._settings_layout = {"rows": self._rows_for_layout(old["rows"], confirmed),
                                         "layout": confirmed}
            elif latest:
                saved = self._saved_layout(answer)
                if fresh_rows is not None:
                    self._settings_layout = {"rows": fresh_rows, "layout": slot["confirmed"]}
                elif saved:
                    current_rows = (self._settings_layout or {}).get("rows", [])
                    rows = [next((one for one in current_rows if one.get("id") == row_id), None)
                            for row_id in saved["order"]]
                    self._settings_layout = {"rows": [one for one in rows if one],
                                             "layout": saved}
        if latest and menu and self.side_open(menu):
            self._render_home_layout(epoch, self._settings_panels.get("browsing"), menu)
        if error:
            self._settings_error(explain(error))

    @staticmethod
    def _saved_layout(answer):
        layout = (answer or {}).get("homeLayout") if isinstance(answer, dict) else None
        if not isinstance(layout, dict) and isinstance(answer, dict):
            layout = answer.get("layout")
        if not isinstance(layout, dict):
            return None
        return {"order": list(layout.get("order") or []), "hidden": list(layout.get("hidden") or []),
                "feeds": list(layout.get("feeds") or [])}

    @staticmethod
    def _rows_for_layout(rows, layout):
        hidden = set(layout.get("hidden") or [])
        kept = [dict(row, shown=str(row.get("id")) not in hidden) for row in rows]
        order = [str(one) for one in layout.get("order") or []]
        return sorted(kept, key=lambda row: order.index(row["id"]) if row["id"] in order else len(order))

    def _open_profiles(self, epoch):
        root = self._root_menu()
        if root is None:
            return
        menu = self.open_side(tv("profiles_switch"), None)
        self._load_profiles(epoch, root, menu)

    def _load_profiles(self, epoch, root, menu, retry=False):
        if retry:
            self.fill_side(menu, None)
        generation = self._profile_loads.get(menu, 0) + 1
        self._profile_loads[menu] = generation
        self.work(self._read_profiles, epoch, root, menu, generation)

    def _read_profiles(self, turn, epoch, root, menu, generation):
        try:
            answer = self.client.profiles()
        except ApiError as error:
            if error.status == 401:
                raise
            if (self._settings_alive(turn, epoch, root) and self.side_open(menu)
                    and self._profile_loads.get(menu) == generation):
                self.fill_side(menu, [option(tv("common_retry"), do=lambda: self._load_profiles(epoch, root, menu, True),
                                             keep=True)], note=self._profile_error(error))
            return
        if (not self._settings_alive(turn, epoch, root) or not self.side_open(menu)
                or self._profile_loads.get(menu) != generation):
            return
        profiles = [dict(one) for one in (answer or {}).get("profiles", []) if isinstance(one, dict) and one.get("id")]
        if getattr(menu, "chooser", False) and not profiles:
            self.client.forget()
            if not self.session.closing:
                self.session.leave("auth")
            return
        self._show_profiles(epoch, root, menu, profiles, answer if isinstance(answer, dict) else {})

    def _show_profiles(self, epoch, root, menu, profiles, answer):
        switchable = [one for one in profiles if not one.get("current")]
        menu.profiles = profiles
        menu.can_add = bool(answer.get("canAdd"))
        menu.can_remove = bool(answer.get("canRemove"))
        menu.can_sign_out = bool(answer.get("canSignOut"))
        live = getattr(self.session, "account", None) or {}
        menu.child = bool(live.get("child") or self._settings_account.get("child"))
        menu.settings_epoch = epoch
        menu.profile_root = root
        options = self._profile_options(epoch, root, menu, profiles)
        note = tv("profiles_empty") if not switchable and not (menu.can_add and not menu.child) else ""
        self.fill_side(menu, options, note=note)

    def _profile_options(self, epoch, root, menu, profiles):
        options = [option(str(one.get("username") or ""),
                          do=lambda profile=one: self._choose_profile(epoch, root, menu, profile),
                          under=self._profile_hint(one), on=bool(one.get("current")),
                          off=bool(one.get("current")), keep=True)
                   for one in profiles]
        if getattr(menu, "can_add", False) and not getattr(menu, "child", False):
            options.append(option(tv("profiles_add_account"),
                                  do=lambda: self._start_add_account(epoch, root, menu), keep=True))
        if getattr(menu, "chooser", False) and getattr(menu, "can_sign_out", False):
            options.append(option(tv("profiles_sign_out_device"),
                                  do=lambda: self._begin_device_sign_out(epoch, root, menu), keep=True))
        return options

    def _profile_hint(self, profile):
        if profile.get("current"):
            return tv("profiles_current")
        if profile.get("expired"):
            return tv("profiles_expired")
        return {"pin": tv("profiles_needs_pin"), "password": tv("profiles_needs_password")}.get(
            str(profile.get("unlock") or ""), "")

    def _choose_profile(self, epoch, root, menu, profile):
        if profile.get("current"):
            return
        unlock = str(profile.get("unlock") or "none")
        password = profile.get("expired") or unlock == "password" or (unlock == "pin" and profile.get("pinLocked"))
        if password:
            hint = (tv("profiles_expired_hint") if profile.get("expired")
                    else tv("profiles_pin_locked") if unlock == "pin" and profile.get("pinLocked") else "")
            if hint:
                self.fill_side(menu, menu.options, note=hint)
            heading = tv("profiles_password_for") % str(profile.get("username") or "")
            secret = xbmcgui.Dialog().input(heading, option=xbmcgui.ALPHANUM_HIDE_INPUT)
            if secret:
                self._begin_profile_switch(epoch, root, menu, profile, "password", secret)
            return
        if unlock == "pin":
            heading = tv("profiles_pin_for") % str(profile.get("username") or "")
            secret = xbmcgui.Dialog().numeric(0, heading, "", True)
            if secret:
                self._begin_profile_switch(epoch, root, menu, profile, "pin", secret)
            return
        self._begin_profile_switch(epoch, root, menu, profile, "none", None)

    def _begin_profile_switch(self, epoch, root, menu, profile, method, secret):
        self._profile_requests += 1
        request = self._profile_requests
        self.fill_side(menu, None)
        self.work(self._switch_profile, epoch, root, menu, request, profile, method, secret)

    def _switch_profile(self, turn, epoch, root, menu, request, profile, method, secret):
        try:
            outcome = self.client.switch_profile(str(profile.get("id")), secret if method == "pin" else None,
                                                 secret if method == "password" else None)
        except ApiError as error:
            if error.status == 401:
                raise
            if not self._settings_alive(turn, epoch, root):
                return
            if self._profile_requests != request:
                return
            self._profiles_after_failure(menu, self._profile_error(error))
            return
        status = outcome.get("status") if isinstance(outcome, dict) else ""
        if status == "ok":
            if not self.session.closing:
                self.session.leave("profile")
            return
        if (not self._settings_alive(turn, epoch, root) or not self.side_open(menu)
                or self._profile_requests != request):
            return
        if status == "locked":
            profile["pinLocked"] = True
        elif status == "unavailable":
            menu.profiles = [one for one in menu.profiles if one is not profile]
        words = {
            "pin": tv("err_bad_pin"),
            "password": tv("err_bad_credentials"),
            "locked": tv("profiles_pin_locked"),
            "second": tv("tv_switch_second_factor"),
            "unavailable": tv("err_profile_unavailable"),
        }.get(status)
        if status == "wait":
            words = tv("err_too_many_attempts") % outcome.get("seconds", 0)
        self._profiles_after_failure(menu, words or tv("tv_err_generic"))

    @staticmethod
    def _profile_error(error):
        if error.key == "storage":
            return str(error)
        return tv("tv_err_unreachable" if error.status == 0 else "tv_err_generic")

    def _profiles_after_failure(self, menu, words):
        profiles = list(getattr(menu, "profiles", []))
        switchable = [one for one in profiles if not one.get("current")]
        epoch = getattr(menu, "settings_epoch", self._settings_epoch)
        root = getattr(menu, "profile_root", None) or self._root_menu()
        options = self._profile_options(epoch, root, menu, profiles)
        empty = not switchable and not (getattr(menu, "can_add", False) and not getattr(menu, "child", False))
        note = (words + "\n" if words else "") + (tv("profiles_empty") if empty else "")
        self.fill_side(menu, options, note=note)

    def side_action(self, action):
        from .shell import MENU
        if action.getId() != MENU:
            return False
        with self._side_lock:
            menu = self._menus[-1] if self._menus else None
        if (not menu or not getattr(menu, "profiles", None) or not getattr(menu, "can_remove", False)
                or getattr(menu, "child", False)):
            return False
        at = self._side_at()
        profile = menu.profiles[at] if 0 <= at < len(menu.profiles) else None
        if not profile or profile.get("current"):
            return False
        self._open_profile_actions(menu, profile)
        return True

    def _open_profile_actions(self, profiles, profile):
        epoch = getattr(profiles, "settings_epoch", self._settings_epoch)
        root = getattr(profiles, "profile_root", None) or self._root_menu()
        menu = self.open_side(str(profile.get("username") or ""), None)
        menu.profile_actions = True
        self.fill_side(menu, [
            option(tv("profiles_remove"),
                   do=lambda: self._take_profile_action(epoch, root, profiles, menu, profile), keep=True),
        ])

    def _take_profile_action(self, epoch, root, profiles, actions, profile):
        if self._menus and self._menus[-1] is actions:
            self.back_side()
        self._start_profile_removal(epoch, root, profiles, profile)

    def _begin_device_sign_out(self, epoch, root, menu):
        self.fill_side(menu, None)
        self.work(self._device_sign_out, epoch, root, menu)

    def _device_sign_out(self, turn, epoch, root, menu):
        try:
            self.client.sign_out(device=True)
        except ApiError:
            pass
        self.client.forget()
        from .app import clear_local_data
        clear_local_data()
        if self.current(turn):
            self.session.leave("auth")

    def _start_profile_removal(self, epoch, root, menu, profile):
        if profile.get("current") or not getattr(menu, "can_remove", False) or getattr(menu, "child", False):
            return
        unlock = str(profile.get("unlock") or "none")
        password = profile.get("expired") or unlock == "password" or (unlock == "pin" and profile.get("pinLocked"))
        if password:
            hint = (tv("profiles_expired_hint") if profile.get("expired")
                    else tv("profiles_pin_locked") if unlock == "pin" and profile.get("pinLocked") else "")
            secret = self._remove_secret(profile, "password", hint)
            if secret:
                self._begin_profile_removal(epoch, root, menu, profile, "password", secret)
            return
        if unlock == "pin":
            secret = self._remove_secret(profile, "pin")
            if secret:
                self._begin_profile_removal(epoch, root, menu, profile, "pin", secret)
            return
        name = str(profile.get("username") or "")
        confirm = self.open_side(tv("profiles_remove_title") % name, None)
        confirm.profile_confirmation = True
        self.fill_side(confirm, [
            option(tv("profiles_back"), do=self.back_side, keep=True),
            option(tv("profiles_remove"),
                   do=lambda: self._begin_profile_removal(epoch, root, menu, profile, "none", None), keep=True),
        ], note=tv("profiles_remove_confirm") % name)

    def _remove_secret(self, profile, method, hint=""):
        name = str(profile.get("username") or "")
        heading = tv("profiles_remove_title") % name
        if method == "pin":
            return xbmcgui.Dialog().numeric(0, heading, "", True)
        if hint:
            self._say_profile_hint(hint)
        return xbmcgui.Dialog().input(heading, option=xbmcgui.ALPHANUM_HIDE_INPUT)

    def _say_profile_hint(self, words):
        with self._side_lock:
            top = self._menus[-1] if self._menus else None
        if top:
            self.fill_side(top, top.options, note=words)

    def _begin_profile_removal(self, epoch, root, menu, profile, method, secret):
        with self._side_lock:
            top = self._menus[-1] if self._menus else None
        if top is not None and getattr(top, "profile_confirmation", False):
            self.back_side()
        self._profile_removes += 1
        request = self._profile_removes
        self.fill_side(menu, None)
        self.work(self._remove_profile, epoch, root, menu, request, profile, method, secret)

    def _remove_profile(self, turn, epoch, root, menu, request, profile, method, secret):
        try:
            outcome = self.client.forget_profile(str(profile.get("id")), secret if method == "pin" else None,
                                                 secret if method == "password" else None)
        except ApiError as error:
            if error.status == 401:
                raise
            if self._settings_alive(turn, epoch, root) and self._profile_removes == request:
                self._profiles_after_failure(menu, self._profile_error(error))
            return
        if (not self._settings_alive(turn, epoch, root) or not self.side_open(menu)
                or self._profile_removes != request):
            return
        status = outcome.get("status") if isinstance(outcome, dict) else ""
        if status == "ok":
            self._load_profiles(epoch, root, menu)
            return
        if status == "locked":
            profile["pinLocked"] = True
            self._profiles_after_failure(menu, tv("profiles_pin_locked"))
            password = self._remove_secret(profile, "password", tv("profiles_pin_locked"))
            if not self.current(turn) or self._profile_removes != request:
                return
            if password:
                self._begin_profile_removal(epoch, root, menu, profile, "password", password)
            return
        if status == "unavailable":
            self._profiles_after_failure(menu, tv("err_profile_unavailable"))
            return
        if status == "wait":
            words = tv("err_too_many_attempts") % outcome.get("seconds", 0)
        else:
            words = {"pin": tv("err_bad_pin"), "password": tv("err_bad_credentials")}.get(status)
        self._profiles_after_failure(menu, words or tv("tv_err_generic"))

    def _start_add_account(self, epoch, root, menu):
        if not getattr(menu, "can_add", False) or getattr(menu, "child", False):
            return
        staged = self.client.staged_for_add() if hasattr(self.client, "staged_for_add") else None
        if staged is None:
            menu.note = tv("tv_err_generic")
            self.fill_side(menu, menu.options, note=menu.note)
            return
        from .pairing import Pairing
        window = Pairing("stremio-pair.xml", FOLDER, "Default", "1080i", client=staged, add=True)
        self.session.handing = True
        window.doModal()
        if window.done and self.current(self.turn):
            self.fill_side(menu, None)
            self.work(self._adopt_added_account, epoch, root, menu, staged)
            return
        self.session.handing = False
        if window.error and self._settings_alive(self.turn, epoch, root):
            self.fill_side(menu, menu.options, note=self._profile_error(window.error))

    def _adopt_added_account(self, turn, epoch, root, menu, staged):
        try:
            self._adopt_account(turn, menu, staged)
        finally:
            self.session.handing = False

    def _adopt_account(self, turn, menu, staged):
        try:
            account = staged.me()
        except ApiError as error:
            if self.current(turn):
                self._profiles_after_failure(menu, self._profile_error(error))
            return
        if (not isinstance(account, dict) or account.get("setup") or not account.get("username")
                or not self.current(turn) or self.session.closing):
            if self.current(turn):
                self._profiles_after_failure(menu, tv("tv_err_generic"))
            return
        self.client.adopt(staged)
        self.session.account = account
        self.session.leave("profile")

    def _avatar_preset_path(self, own):
        if not AVATAR_PRESET.fullmatch(str(own)):
            return ""
        path = os.path.join(FOLDER, "resources", "skins", "Default", "media", "avatars", own + ".png")
        return path if os.path.isfile(path) else ""

    def _open_avatar_picker(self, epoch, section):
        picker = self.open_side(tv("avatar_pick"), None)
        picker.avatar_picker = True
        picker.settings_epoch = epoch
        picker.avatar_section = section
        self._avatar_requests += 1
        request = self._avatar_requests
        self.work(self._read_avatar_presets, epoch, picker, request)

    def _read_avatar_presets(self, turn, epoch, picker, request):
        error = None
        try:
            presets = self.client.avatar_presets()
        except ApiError as caught:
            if caught.status == 401:
                raise
            error = caught
            presets = []
        if (not self.current(turn) or epoch != self._settings_epoch or not self.side_open(picker)
                or request != self._avatar_requests):
            return
        picker.avatar_presets = [str(one) for one in presets if AVATAR_PRESET.fullmatch(str(one))]
        options = self._avatar_options(epoch, picker, picker.avatar_presets)
        self.fill_side(picker, options, note=self._profile_error(error) if error else "")

    def _avatar_options(self, epoch, picker, presets):
        account = getattr(self.session, "account", None) or self._settings_account or {}
        avatar = account.get("avatar") if isinstance(account, dict) else None
        avatar = avatar if isinstance(avatar, dict) else {}
        selected = avatar.get("id") if avatar.get("kind") == "preset" else None
        options = [option(tv("avatar_use_initial"),
                          do=lambda: self._pick_avatar(epoch, picker, None), on=not selected, keep=True)]
        options += [option(own, do=lambda value=own: self._pick_avatar(epoch, picker, value),
                           art=self._avatar_preset_path(own), on=selected == own, keep=True)
                    for own in presets]
        return options

    def _pick_avatar(self, epoch, picker, preset):
        if getattr(picker, "avatar_busy", False):
            return
        picker.avatar_busy = True
        self._avatar_requests += 1
        request = self._avatar_requests
        self.work(self._save_avatar, epoch, picker, request, preset)

    def _save_avatar(self, turn, epoch, picker, request, preset):
        try:
            avatar = self.client.set_avatar(preset)
        except ApiError as caught:
            if caught.status == 401:
                raise
            if request == self._avatar_requests:
                picker.avatar_busy = False
            if (self.current(turn) and epoch == self._settings_epoch and self.side_open(picker)
                    and request == self._avatar_requests):
                self.fill_side(picker, self._avatar_options(epoch, picker, getattr(picker, "avatar_presets", [])),
                               note=self._profile_error(caught))
            return
        if not self.current(turn) or request != self._avatar_requests:
            return
        picker.avatar_busy = False
        account = dict(self._settings_account or getattr(self.session, "account", None) or {})
        if isinstance(avatar, dict):
            account["avatar"] = dict(avatar)
        else:
            account.pop("avatar", None)
        with self._settings_lock:
            self._settings_account = dict(account)
        self.session.account = dict(account)
        draw = getattr(self, "draw_rail", None)
        if draw:
            draw()
        if self._settings_alive(turn, epoch, picker):
            self.back_side()
