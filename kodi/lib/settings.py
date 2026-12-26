"""The account settings and profile switch, kept in the side panel."""

import os
import re
import threading
from urllib.parse import unquote

import xbmcgui

from .api import ApiError
from .diagnostics import diagnostics
from .shell import ADDON, FOLDER, explain, language, language_name, say, text, tv
from .side import option

UI_LANGUAGES = (
    ("en", "English"), ("cs", "Čeština"), ("sk", "Slovenčina"), ("de", "Deutsch"),
    ("es", "Español"), ("fr", "Français"), ("it", "Italiano"), ("pl", "Polski"),
    ("pt-BR", "Português (Brasil)"), ("ru", "Русский"),
)
STILL_WATCHING = ("off", "2", "3", "4", "5")
START_VIEWS = ("home", "catalog", "library")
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
        self._settings_epoch = 0
        self._settings_changed = False
        self._settings = {}
        self._settings_languages = []
        self._settings_profiles = []
        self._settings_account = {}
        self._settings_layout = None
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
        account, ok = self._optional(self.client.me, {}, alive)
        if not ok:
            return
        with self._settings_lock:
            self._settings = dict(settings) if isinstance(settings, dict) else {}
            self._settings_languages = languages if isinstance(languages, list) else []
            self._settings_profiles = profiles if isinstance(profiles, list) else []
            self._settings_account = account if isinstance(account, dict) else {}
            self._settings_layout = layout if isinstance(layout, dict) else {}
        self.fill_side(root, self._root_options(epoch, root))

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
        self.fill_side(menu, options)

    def _choice(self, label, value, epoch, menu, field, choices):
        return option(label, do=lambda: self._open_choice(epoch, menu, field, choices),
                      under=value, keep=True)

    def _account_options(self, epoch, menu):
        name = self._account_name()
        options = [
            option(tv("tv_server_address"), self._sign_out, under=self.client.base),
            option(tv("tv_account"), self._sign_out, under=tv("auth_signed_in_as") % name if name else ""),
            option(tv("avatar_change"), do=lambda: self._open_avatar_picker(epoch, menu), keep=True),
        ]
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
        return options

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
        return [self._choice(tv("settings_still_watching"), self._still_watching_label(),
                             epoch, menu, "stillWatching", values)]

    def _source_options(self, epoch, menu):
        away = self._value("streamSortAway", "") or ""
        choices = [("", tv("settings_stream_sort_away_same"))] + self._stream_sort_choices()
        return [
            self._choice(tv("settings_stream_sort"), self._source_order_value(self._value("streamSort", "recommended")),
                         epoch, menu, "streamSort", self._stream_sort_choices()),
            self._choice(tv("settings_stream_sort_away"), self._source_order_value(away) or tv("settings_stream_sort_away_same"),
                         epoch, menu, "streamSortAway", choices),
        ]

    def _about_options(self, epoch, menu):
        return [
            option(tv("tv_version"), under=ADDON.getAddonInfo("version"), off=True),
            option(tv("tv_server_address"), under=self.client.base, off=True),
            option(text(32022), do=lambda: self._show_diagnostics(), keep=True),
        ]

    def _show_diagnostics(self):
        self.open_side(text(32022), [], diagnostics(self.session.art.count))

    def _sign_out(self):
        self.ask(tv("auth_sign_out"), tv("tv_sign_out_confirm"), tv("auth_sign_out"),
                 lambda: self.session.leave("signout"))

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
        }[field]
        current = self._choice_current(field)
        menu = self.open_side(title, None)
        options = [option(label, do=lambda value=value: self._pick(epoch, section, field, value),
                          on=value == current, keep=True)
                   for value, label in choices]
        self.fill_side(menu, options)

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
        return value

    def _pick(self, epoch, section, field, value):
        if self.side_open(section) and epoch == self._settings_epoch:
            self.back_side()
            self._write_setting(epoch, section, field, value)

    def _write_setting(self, epoch, menu, field, value):
        root = self._root_menu()
        if root is None:
            return
        self._settings_changed = self._settings_changed or field == "hideSpoilers"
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
        if field in ("hideSpoilers",):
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
            return tv(key) if key else label.removeprefix("home.")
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
        try:
            answer = self.client.update_settings({"homeLayout": layout})
            saved = self._saved_layout(answer)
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
                if saved:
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
        window = Pairing("stremio-pair.xml", FOLDER, "Default", "1080i", client=staged)
        window.doModal()
        if not window.done:
            if window.error and self._settings_alive(self.turn, epoch, root):
                self.fill_side(menu, menu.options, note=self._profile_error(window.error))
            return
        if self.current(self.turn):
            self.fill_side(menu, None)
            self.work(self._adopt_added_account, epoch, root, menu, staged)

    def _adopt_added_account(self, turn, epoch, root, menu, staged):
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
