#!/usr/bin/env python3
"""Copies colours, icons and shared texts from the Android TV app into Kodi's skin."""

import json
import math
import re
from pathlib import Path
from xml.etree import ElementTree

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
ANDROID = ROOT / "android-tv"
TV_JSON = HERE / "skin/tv.json"
TV_TEXT = HERE / "lib/tv_text.py"
FIRST_NUMBER = 33001

STRINGS = (
    "auth_add_account",
    "auth_brand_eyebrow",
    "auth_code_title",
    "auth_language",
    "auth_password",
    "auth_sign_in",
    "auth_sign_out",
    "auth_signed_in_as",
    "auth_username",
    "avatar_change",
    "avatar_pick",
    "avatar_title",
    "avatar_use_initial",
    "bulk_add",
    "bulk_title_episode",
    "bulk_title_movie",
    "catalog_all_addons",
    "catalog_all_catalogs",
    "catalog_all_genres",
    "catalog_genre",
    "catalog_only_when_picked",
    "catalog_search_scope",
    "catalog_suggest_recent",
    "catalog_title",
    "catalog_type",
    "catalog_type_movie",
    "catalog_type_series",
    "common_cancel",
    "common_loading",
    "common_remove",
    "common_retry",
    "common_save",
    "common_sorting",
    "detail_action_favorite",
    "detail_action_folder",
    "detail_action_from_start",
    "detail_action_list",
    "detail_action_unwatched",
    "detail_action_watched",
    "detail_in_library",
    "detail_next_episode",
    "detail_original_language",
    "detail_original_title",
    "detail_people",
    "detail_people_hint_tv",
    "detail_related",
    "detail_role_creator",
    "detail_role_director",
    "detail_role_novel",
    "detail_role_writer",
    "detail_row_cast",
    "detail_row_collection",
    "detail_row_empty",
    "detail_row_failed",
    "detail_row_show_all",
    "detail_row_studio",
    "detail_video_behind_the_scenes",
    "detail_video_clip",
    "detail_video_featurette",
    "detail_video_teaser",
    "detail_video_trailer",
    "detail_videos",
    "detail_will_play",
    "downloads_empty_active",
    "downloads_status_checking",
    "downloads_status_downloading",
    "downloads_status_failed",
    "downloads_status_paused",
    "downloads_status_queued",
    "downloads_status_waiting",
    "downloads_waiting_debrid",
    "episodes_mark_failed",
    "episodes_mark_season_unwatched",
    "episodes_mark_season_watched",
    "episodes_mark_show_unwatched",
    "episodes_mark_show_watched",
    "episodes_mark_specials_unwatched",
    "episodes_mark_specials_watched",
    "episodes_mark_up_to_watched",
    "episodes_rating",
    "episodes_season_number",
    "episodes_specials",
    "episodes_watched_menu",
    "err_bad_code",
    "err_bad_credentials",
    "err_bad_pin",
    "err_bulk_remote_not_in_rules",
    "err_challenge_expired",
    "err_chosen_library_gone",
    "err_debrid_timeout",
    "err_debrid_token_missing",
    "err_debrid_wrong_episode",
    "err_download_cleanup_failed",
    "err_download_incomplete",
    "err_download_library_not_allowed",
    "err_library_not_writable",
    "err_media_server_unavailable",
    "err_no_matching_source",
    "err_no_space",
    "err_person_lookup_failed",
    "err_person_unavailable",
    "err_profile_unavailable",
    "err_quota_spent",
    "err_restricted",
    "err_sign_in_banned",
    "err_sign_in_banned_permanent",
    "err_sign_in_unavailable",
    "err_source_connection_lost",
    "err_source_http",
    "err_source_stalled",
    "err_storage_unresponsive",
    "err_too_many_attempts",
    "favorites_empty_all_text",
    "favorites_empty_movies_text",
    "favorites_empty_series_text",
    "favorites_title",
    "follow_auto_disable",
    "follow_auto_edit",
    "follow_auto_enable",
    "follow_auto_on_hint",
    "follow_auto_summary",
    "follow_count_completed",
    "follow_count_queued",
    "follow_count_waiting",
    "follow_create_title",
    "follow_dialog_title",
    "follow_follow",
    "follow_follow_and_download",
    "follow_followed",
    "follow_following",
    "follow_mode_download",
    "follow_mode_download_hint",
    "follow_mode_notify",
    "follow_mode_notify_hint",
    "follow_next_episode",
    "follow_no_next_episode",
    "follow_paused",
    "follow_paused_badge",
    "follow_preview_count",
    "follow_preview_none",
    "follow_setup_title",
    "follow_start_ahead",
    "follow_start_from",
    "follow_start_heading",
    "follow_start_new",
    "follow_unfollow",
    "follow_unfollow_confirm",
    "genre_action",
    "genre_action_adventure",
    "genre_adventure",
    "genre_animation",
    "genre_biography",
    "genre_comedy",
    "genre_crime",
    "genre_documentary",
    "genre_drama",
    "genre_family",
    "genre_fantasy",
    "genre_film_noir",
    "genre_game_show",
    "genre_history",
    "genre_horror",
    "genre_kids",
    "genre_music",
    "genre_musical",
    "genre_mystery",
    "genre_news",
    "genre_reality",
    "genre_romance",
    "genre_scifi",
    "genre_scifi_fantasy",
    "genre_soap",
    "genre_sport",
    "genre_talk",
    "genre_thriller",
    "genre_tv_movie",
    "genre_war",
    "genre_war_politics",
    "genre_western",
    "home_because",
    "home_because_row",
    "home_child_empty_text",
    "home_continue",
    "home_empty_text",
    "home_empty_title",
    "home_favorites",
    "home_new_episode",
    "home_new_episodes",
    "home_next_episode",
    "home_open_detail",
    "home_partial",
    "home_ready_to_play",
    "home_recent",
    "home_retry",
    "home_row_failed",
    "home_to_confirm",
    "home_tonight",
    "library_child_empty_text",
    "library_play_random",
    "library_play_random_empty",
    "library_unreachable",
    "library_unreachable_title",
    "lists_add_to_title",
    "lists_empty",
    "lists_empty_list",
    "lists_linked",
    "lists_own",
    "lists_pin",
    "lists_pinned",
    "lists_shared",
    "lists_shared_by",
    "lists_unavailable",
    "lists_unpin",
    "media_server_download_disabled",
    "media_server_empty_items",
    "media_server_empty_shared",
    "media_server_error",
    "media_server_filter_all",
    "media_server_filter_movies",
    "media_server_filter_series",
    "media_server_personal_partial",
    "media_server_provider_unknown",
    "media_server_source_badge",
    "media_server_tab_files",
    "media_server_tab_servers",
    "media_server_version_number",
    "media_server_versions",
    "nav_catalog",
    "nav_downloads",
    "nav_favorites",
    "nav_home",
    "nav_library",
    "nav_lists",
    "nav_resume",
    "nav_settings",
    "pair_expires",
    "pair_instructions",
    "person_acting",
    "person_back_to",
    "person_crew",
    "person_empty",
    "person_hint_tv",
    "person_in_library",
    "person_label",
    "person_loading",
    "person_movie",
    "person_no_imdb",
    "person_opening",
    "person_retry",
    "person_search_as_text",
    "person_series",
    "player_play",
    "player_play_now",
    "player_skip_intro",
    "player_skip_outro",
    "player_skip_recap",
    "player_still_watching_body",
    "player_still_watching_continue",
    "player_still_watching_stop",
    "player_still_watching_title",
    "player_up_next",
    "player_up_next_countdown",
    "profiles_add_account",
    "profiles_back",
    "profiles_current",
    "profiles_empty",
    "profiles_expired",
    "profiles_expired_hint",
    "profiles_needs_password",
    "profiles_needs_pin",
    "profiles_password_for",
    "profiles_pin_for",
    "profiles_pin_locked",
    "profiles_remove",
    "profiles_remove_confirm",
    "profiles_remove_title",
    "profiles_sign_out_device",
    "profiles_switch",
    "profiles_who_is_watching",
    "resume_empty_all_text",
    "resume_empty_all_title",
    "resume_empty_movies_text",
    "resume_empty_movies_title",
    "resume_empty_series_text",
    "resume_empty_series_title",
    "resume_filter_all",
    "resume_filter_movies",
    "resume_filter_series",
    "resume_title",
    "rules_audio_only",
    "rules_audio_prefer",
    "rules_preset_balanced",
    "rules_preset_best",
    "rules_preset_maximum",
    "rules_preset_my_language",
    "rules_preset_smaller",
    "rules_preset_uhd",
    "rules_resolution_at_least",
    "rules_resolution_at_most",
    "rules_resolution_range",
    "rules_resolution_value",
    "rules_selected_source",
    "rules_summary_any_language",
    "rules_summary_from_episode",
    "rules_summary_join",
    "rules_summary_only_language",
    "rules_summary_prefer_language",
    "rules_summary_range_episode",
    "rules_summary_subtitles_language",
    "rules_summary_up_to_episode",
    "rules_title",
    "rules_unavailable",
    "rules_wait_for_audio",
    "rules_wait_for_audio_language",
    "rules_wait_none",
    "save_adding",
    "save_queued",
    "save_target_default_library",
    "save_target_no_library",
    "save_to_library",
    "search_all_people",
    "series_bulk_adding",
    "series_bulk_in_target",
    "series_bulk_incomplete",
    "series_bulk_nothing",
    "series_bulk_preparing",
    "series_bulk_queued",
    "series_bulk_reason_in_target",
    "series_bulk_reason_queued",
    "series_bulk_reason_unnumbered",
    "series_bulk_reason_unreleased",
    "series_bulk_sources_later",
    "series_bulk_this_source",
    "series_bulk_unnumbered",
    "series_bulk_unreleased",
    "settings_audio_fallback",
    "settings_audio_fallback_none",
    "settings_audio_language",
    "settings_clear_search_history",
    "settings_clear_search_history_hint",
    "settings_default_rules_hint",
    "settings_device_name",
    "settings_device_name_hint",
    "settings_device_name_placeholder",
    "settings_network_away",
    "settings_network_home",
    "settings_resume_open",
    "settings_resume_open_detail",
    "settings_resume_open_play",
    "settings_search_history",
    "settings_search_history_cleared",
    "settings_search_history_confirm",
    "settings_section_appearance",
    "settings_section_home",
    "settings_start_view",
    "settings_still_watching",
    "settings_still_watching_after",
    "settings_still_watching_off",
    "settings_stream_sort",
    "settings_stream_sort_away",
    "settings_stream_sort_away_device",
    "settings_stream_sort_away_device_hint",
    "settings_stream_sort_away_hint",
    "settings_stream_sort_away_same",
    "settings_stream_sort_device",
    "settings_stream_sort_device_account",
    "settings_stream_sort_device_hint",
    "settings_subtitle_fallback",
    "settings_subtitle_fallback_none",
    "settings_subtitle_language",
    "settings_ui_language",
    "settings_up_next_at",
    "settings_up_next_end",
    "settings_up_next_minutes",
    "settings_up_next_percent",
    "settings_up_next_seconds",
    "sources_addon",
    "sources_all_addons",
    "sources_any_language",
    "sources_codec_av1",
    "sources_codec_h264",
    "sources_codec_hevc",
    "sources_heading",
    "sources_local_badge",
    "sources_local_filter",
    "sources_none",
    "sources_of_total",
    "sources_range_dolby_vision",
    "sources_range_hdr",
    "sources_rule_breaks",
    "sources_rule_reason_cinema",
    "sources_rule_reason_codec",
    "sources_rule_reason_hdr",
    "sources_rule_reason_language",
    "sources_rule_reason_provider",
    "sources_rule_reason_resolution_high",
    "sources_rule_reason_resolution_low",
    "sources_rule_reason_sample",
    "sources_rule_reason_size",
    "sources_rule_reason_subtitles",
    "sources_rule_reason_torrent",
    "sources_sort_addon",
    "sources_sort_largest",
    "sources_sort_recommended",
    "sources_sort_smallest",
    "title_status_action",
    "title_status_dropped",
    "title_status_dropped_hint",
    "title_status_failed",
    "title_status_finished",
    "title_status_from_watching",
    "title_status_menu",
    "title_status_none",
    "title_status_planned",
    "title_status_watching",
    "trakt_attribution",
    "trakt_code_lead",
    "trakt_connect",
    "trakt_denied",
    "trakt_disconnect",
    "trakt_disconnect_confirm",
    "trakt_expired",
    "trakt_failed",
    "trakt_last_sync",
    "trakt_limit",
    "trakt_linked_as",
    "trakt_needs_sign_in",
    "trakt_no_client_id",
    "trakt_no_key",
    "trakt_not_linked",
    "trakt_not_synced",
    "trakt_skipped",
    "trakt_sync_now",
    "trakt_syncing",
    "trakt_title",
    "trakt_unavailable",
    "trakt_waiting",
    "tv_account",
    "tv_back",
    "tv_back_to_exit",
    "tv_change_server",
    "tv_change_server_text",
    "tv_code_or_recovery_hint",
    "tv_connect_title",
    "tv_default",
    "tv_detail_watched",
    "tv_download_all_episodes",
    "tv_download_from_episode",
    "tv_download_settings",
    "tv_download_this_episode",
    "tv_download_this_season",
    "tv_download_which_episodes",
    "tv_downloads_failed_other",
    "tv_downloads_left",
    "tv_downloads_load_error",
    "tv_downloads_manage_on_web",
    "tv_downloads_progress",
    "tv_err_bad_credentials",
    "tv_err_generic",
    "tv_err_incompatible",
    "tv_err_must_change_password",
    "tv_err_needs_setup",
    "tv_err_second_factor",
    "tv_err_session_expired",
    "tv_err_too_many",
    "tv_err_two_factor_setup",
    "tv_err_unreachable",
    "tv_global_search_all_addons",
    "tv_global_search_chooser_title",
    "tv_global_search_conflict",
    "tv_global_search_empty",
    "tv_global_search_episode_label",
    "tv_global_search_episode_range",
    "tv_global_search_hint",
    "tv_global_search_kind_all",
    "tv_global_search_kind_movies",
    "tv_global_search_kind_series",
    "tv_global_search_library_hint",
    "tv_global_search_limit_reached",
    "tv_global_search_load_more",
    "tv_global_search_member_label",
    "tv_global_search_open_failed",
    "tv_global_search_open_title_page",
    "tv_global_search_previous_query",
    "tv_global_search_reset",
    "tv_global_search_restart_failed",
    "tv_global_search_retry",
    "tv_global_search_source_all",
    "tv_global_search_source_catalog",
    "tv_global_search_source_libraries",
    "tv_global_search_state_exhausted",
    "tv_global_search_state_failed",
    "tv_global_search_state_indexing",
    "tv_global_search_state_loading",
    "tv_global_search_state_queued",
    "tv_global_search_state_ready",
    "tv_global_search_state_stalled",
    "tv_global_search_state_timed_out",
    "tv_global_search_state_unavailable",
    "tv_global_search_status_done",
    "tv_global_search_title",
    "tv_global_search_unidentified",
    "tv_hide_spoilers",
    "tv_home_hide",
    "tv_home_layout_hidden",
    "tv_home_layout_note",
    "tv_home_layout_reset",
    "tv_home_layout_shown",
    "tv_home_layout_unavailable",
    "tv_home_load_error",
    "tv_home_move_down",
    "tv_home_move_top",
    "tv_home_move_up",
    "tv_home_show",
    "tv_home_unavailable",
    "tv_library_empty",
    "tv_library_files",
    "tv_library_title",
    "tv_library_type_panel",
    "tv_load_error",
    "tv_nav_search",
    "tv_no_library_to_save",
    "tv_off",
    "tv_on",
    "tv_play_when_ready",
    "tv_resume",
    "tv_same_server",
    "tv_search_library_chip",
    "tv_search_library_clear",
    "tv_series_bulk_season_picker",
    "tv_series_bulk_seasons_title",
    "tv_series_bulk_skipped_row",
    "tv_server_address",
    "tv_settings_device_name_clear",
    "tv_settings_section_languages",
    "tv_settings_section_playback",
    "tv_settings_section_sources",
    "tv_sign_out_confirm",
    "tv_skip_segments_auto",
    "tv_sources_count",
    "tv_switch_second_factor",
    "tv_try_again",
    "tv_version",
    "tv_version_mismatch",
    "tv_version_row",
)

# Texts that count something; Kodi has no plurals, so each form is a text of its own: "lists_count#few".
COUNTED = (
    "episodes_bulk_added",
    "episodes_bulk_skipped",
    "follow_ahead_count",
    "follow_grace_summary",
    "follow_start_ahead_summary",
    "lists_count",
    "person_title_count",
    "rules_wait_days",
    "search_all_status_failed",
    "series_bulk_add",
    "series_bulk_partly_added",
    "series_bulk_ready",
    "trakt_could_not_send",
    "trakt_pending",
    "tv_downloads_in_queue",
    "tv_downloads_running",
    "tv_global_search_episodes",
    "tv_global_search_folder_items",
    "tv_global_search_status_loading",
)
FORMS = ("one", "few", "other")

ICONS = {
    "rail-search": ("shell/Shell.kt", "Search"),
    "rail-home": ("shell/Shell.kt", "Home"),
    "rail-catalog": ("shell/Shell.kt", "Catalog"),
    "rail-library": ("shell/Shell.kt", "Library"),
    "rail-history": ("shell/Shell.kt", "History"),
    "rail-star": ("shell/Shell.kt", "Star"),
    "rail-list": ("shell/Shell.kt", "List"),
    "rail-download": ("shell/Shell.kt", "Download"),
    "replay": ("catalog/DetailActions.kt", "Replay"),
    "eye": ("catalog/DetailActions.kt", "Eye"),
    "eye-off": ("catalog/DetailActions.kt", "EyeOff"),
    "bell": ("catalog/DetailActions.kt", "Bell"),
    "bell-ring": ("catalog/DetailActions.kt", "BellRing"),
    "forget": ("catalog/DetailActions.kt", "Forget"),
    "download": ("catalog/DetailActions.kt", "Download"),
    "check": ("catalog/DetailActions.kt", "Check"),
    "folder": ("catalog/DetailActions.kt", "Folder"),
    "film": ("components/TvIcons.kt", "Film"),
    "shuffle": ("components/TvIcons.kt", "Shuffle"),
    "list-add": ("catalog/AddToListPanel.kt", "AddToList"),
    "status": ("catalog/TitleStatusPanel.kt", "TitleStatus"),
    "reset": ("catalog/VoiceSearch.kt", "Reset"),
}

CALL = re.compile(r"([A-Za-z_][A-Za-z0-9_]*)\s*\(([^()]*)\)")
COLOR = re.compile(r"\bval\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*Color\(\s*0x([0-9A-Fa-f]{8})\s*\)")
ALIASES = {"x": "x1", "y": "y1", "dx": "dx1", "dy": "dy1", "theta": "ellipseRotation"}


def _clean(value):
    if isinstance(value, float):
        value = round(value, 6)
        return int(value) if value.is_integer() else value
    return value


def _number(word):
    word = word.strip()
    if word.endswith(("f", "F")):
        word = word[:-1]
    value = float(word)
    if not math.isfinite(value):
        raise ValueError("non-finite path number: %s" % word)
    return value


def _boolean(word):
    word = word.strip().lower()
    if word in ("true", "1"):
        return True
    if word in ("false", "0"):
        return False
    raise ValueError("invalid path flag: %s" % word)


def _values(raw, names):
    named, loose = {}, []
    for argument in raw.split(","):
        argument = argument.strip()
        if not argument:
            continue
        if "=" in argument:
            name, value = (part.strip() for part in argument.split("=", 1))
            name = ALIASES.get(name, name)
            if name in named:
                raise ValueError("duplicate path argument: %s" % name)
            named[name] = value
        else:
            loose.append(argument)
    unknown = set(named) - set(names)
    if unknown:
        raise ValueError("unknown path argument: %s" % sorted(unknown)[0])
    found = []
    for name in names:
        if name in named:
            found.append(named[name])
        elif loose:
            found.append(loose.pop(0))
        else:
            raise ValueError("missing path argument: %s" % name)
    if loose:
        raise ValueError("too many path arguments")
    return found


def _commentless(body):
    return re.sub(r"/\*.*?\*/|//[^\n]*", " ", body, flags=re.DOTALL)


def parse_path(body):
    """Turn PathBuilder calls into absolute M, L, C, A and Z commands."""
    body = _commentless(body)
    commands, calls, current = [], [], (0.0, 0.0)
    start = last_control = None
    for call in CALL.finditer(body):
        calls.append(call.span())
        name, raw = call.group(1), call.group(2)
        if name in ("moveTo", "moveToRelative"):
            x, y = map(_number, _values(raw, ("x1", "y1") if name == "moveTo" else ("dx1", "dy1")))
            if name == "moveToRelative":
                x, y = current[0] + x, current[1] + y
            current = start = (x, y)
            last_control = None
            commands.append(["M", _clean(x), _clean(y)])
        elif name in ("lineTo", "lineToRelative"):
            x, y = map(_number, _values(raw, ("x1", "y1") if name == "lineTo" else ("dx1", "dy1")))
            if name == "lineToRelative":
                x, y = current[0] + x, current[1] + y
            current = (x, y)
            last_control = None
            commands.append(["L", _clean(x), _clean(y)])
        elif name in ("horizontalLineTo", "horizontalLineToRelative"):
            x = _number(_values(raw, ("x1",) if name == "horizontalLineTo" else ("dx1",))[0])
            if name == "horizontalLineToRelative":
                x += current[0]
            current = (x, current[1])
            last_control = None
            commands.append(["L", _clean(x), _clean(current[1])])
        elif name in ("verticalLineTo", "verticalLineToRelative"):
            y = _number(_values(raw, ("y1",) if name == "verticalLineTo" else ("dy1",))[0])
            if name == "verticalLineToRelative":
                y += current[1]
            current = (current[0], y)
            last_control = None
            commands.append(["L", _clean(current[0]), _clean(y)])
        elif name in ("curveTo", "curveToRelative"):
            names = ("x1", "y1", "x2", "y2", "x3", "y3") if name == "curveTo" else ("dx1", "dy1", "dx2", "dy2", "dx3", "dy3")
            x1, y1, x2, y2, x3, y3 = map(_number, _values(raw, names))
            if name == "curveToRelative":
                x1, y1 = current[0] + x1, current[1] + y1
                x2, y2 = current[0] + x2, current[1] + y2
                x3, y3 = current[0] + x3, current[1] + y3
            current, last_control = (x3, y3), (x2, y2)
            commands.append(["C", _clean(x1), _clean(y1), _clean(x2), _clean(y2), _clean(x3), _clean(y3)])
        elif name in ("reflectiveCurveTo", "reflectiveCurveToRelative"):
            names = ("x1", "y1", "x2", "y2") if name == "reflectiveCurveTo" else ("dx1", "dy1", "dx2", "dy2")
            x1, y1, x2, y2 = map(_number, _values(raw, names))
            if name == "reflectiveCurveToRelative":
                x1, y1 = current[0] + x1, current[1] + y1
                x2, y2 = current[0] + x2, current[1] + y2
            first = last_control or current
            opposite = (2 * current[0] - first[0], 2 * current[1] - first[1])
            current, last_control = (x2, y2), (x1, y1)
            commands.append(["C", _clean(opposite[0]), _clean(opposite[1]), _clean(x1), _clean(y1), _clean(x2), _clean(y2)])
        elif name in ("quadTo", "quadToRelative"):
            names = ("x1", "y1", "x2", "y2") if name == "quadTo" else ("dx1", "dy1", "dx2", "dy2")
            x1, y1, x2, y2 = map(_number, _values(raw, names))
            if name == "quadToRelative":
                x1, y1 = current[0] + x1, current[1] + y1
                x2, y2 = current[0] + x2, current[1] + y2
            x, y = current
            c1 = (x + 2 * (x1 - x) / 3, y + 2 * (y1 - y) / 3)
            c2 = (x2 + 2 * (x1 - x2) / 3, y2 + 2 * (y1 - y2) / 3)
            current, last_control = (x2, y2), (x1, y1)
            commands.append(["C", _clean(c1[0]), _clean(c1[1]), _clean(c2[0]), _clean(c2[1]), _clean(x2), _clean(y2)])
        elif name in ("reflectiveQuadTo", "reflectiveQuadToRelative"):
            names = ("x1", "y1") if name == "reflectiveQuadTo" else ("dx1", "dy1")
            x, y = map(_number, _values(raw, names))
            if name == "reflectiveQuadToRelative":
                x, y = current[0] + x, current[1] + y
            first = last_control or current
            control = (2 * current[0] - first[0], 2 * current[1] - first[1])
            c1 = (current[0] + 2 * (control[0] - current[0]) / 3, current[1] + 2 * (control[1] - current[1]) / 3)
            c2 = (x + 2 * (control[0] - x) / 3, y + 2 * (control[1] - y) / 3)
            current, last_control = (x, y), control
            commands.append(["C", _clean(c1[0]), _clean(c1[1]), _clean(c2[0]), _clean(c2[1]), _clean(x), _clean(y)])
        elif name in ("arcTo", "arcToRelative"):
            absolute = name == "arcTo"
            names = ("horizontalEllipseRadius", "verticalEllipseRadius", "ellipseRotation", "isMoreThanHalf", "isPositiveArc",
                     "x1" if absolute else "dx1", "y1" if absolute else "dy1")
            rx, ry, rotation, large, sweep, x, y = _values(raw, names)
            x, y = _number(x), _number(y)
            if not absolute:
                x, y = current[0] + x, current[1] + y
            current, last_control = (x, y), None
            commands.append(["A", _clean(_number(rx)), _clean(_number(ry)), _clean(_number(rotation)),
                             int(_boolean(large)), int(_boolean(sweep)), _clean(x), _clean(y)])
        elif name == "close":
            if raw.strip():
                raise ValueError("close takes no arguments")
            if start is None:
                raise ValueError("close before moveTo")
            current, last_control = start, None
            commands.append(["Z"])
        else:
            raise ValueError("unknown path command: %s" % name)
    left = list(body)
    for begin, end in calls:
        left[begin:end] = " " * (end - begin)
    if "".join(left).strip(" \t\r\n;"):
        raise ValueError("unexpected path syntax: %s" % "".join(left).strip())
    return commands


def _outline_icons(source):
    found = {}
    pattern = re.compile(r"\boutlineIcon\s*\(\s*\"([^\"]+)\"\s*\)\s*\{")
    at = 0
    while True:
        match = pattern.search(source, at)
        if not match:
            return found
        depth, pos = 1, match.end()
        while pos < len(source) and depth:
            char = source[pos]
            if source.startswith("//", pos):
                end = source.find("\n", pos)
                pos = len(source) if end < 0 else end + 1
                continue
            if source.startswith("/*", pos):
                end = source.find("*/", pos + 2)
                if end < 0:
                    raise ValueError("unterminated comment in icon %s" % match.group(1))
                pos = end + 2
                continue
            if char == '"':
                pos += 1
                while pos < len(source):
                    if source[pos] == "\\":
                        pos += 2
                    elif source[pos] == '"':
                        pos += 1
                        break
                    else:
                        pos += 1
                continue
            if char == "{":
                depth += 1
            elif char == "}":
                depth -= 1
            pos += 1
        if depth:
            raise ValueError("unterminated icon %s" % match.group(1))
        name = match.group(1)
        if name in found:
            raise ValueError("duplicate icon: %s" % name)
        found[name] = parse_path(source[match.end():pos - 1])
        at = pos


def android_text(words):
    """Convert Android string escapes and placeholders for Python formatting."""
    out, at = [], 0
    escapes = {"n": "\n", "t": "\t", "\\": "\\", "'": "'", '"': '"'}
    while at < len(words):
        if words[at] == "\\" and at + 1 < len(words) and words[at + 1] in escapes:
            out.append(escapes[words[at + 1]])
            at += 2
        else:
            out.append(words[at])
            at += 1
    return re.sub(r"%([0-9]+)\$([sd])", r"%\2", "".join(out))


def _resource_strings(path):
    root = ElementTree.parse(str(path)).getroot()
    found = {item.attrib["name"]: android_text("".join(item.itertext()))
             for item in root.findall("string")}
    for counted in root.findall("plurals"):
        forms = {item.attrib["quantity"]: android_text("".join(item.itertext())) for item in counted.findall("item")}
        for form in FORMS:
            found["%s#%s" % (counted.attrib["name"], form)] = forms.get(form, forms["other"])
    return found


def keys():
    """Every text Kodi gets, sorted."""
    return sorted(STRINGS + tuple("%s#%s" % (name, form) for name in COUNTED for form in FORMS))


def _theme_source(ui):
    for name in ("Tokens.kt", "Theme.kt"):
        path = ui / "theme" / name
        if path.exists():
            return path
    raise FileNotFoundError("Android TV colour tokens")


def _colors(path):
    source = path.read_text(encoding="utf-8")
    match = re.search(r"\bobject\s+Tokens\s*\{", source)
    if not match:
        raise ValueError("no object Tokens in %s" % path)
    end = source.find("}", match.end())
    if end < 0:
        raise ValueError("unterminated object Tokens in %s" % path)
    colors = {name: value.upper() for name, value in COLOR.findall(source[match.end():end])}
    if not colors:
        raise ValueError("no Color tokens in %s" % path)
    return colors


def _numbers(previous):
    if previous is None:
        previous = json.loads(TV_JSON.read_text(encoding="utf-8")) if TV_JSON.exists() else {}
    old = previous.get("strings", {}) if isinstance(previous, dict) else {}
    found = {}
    for key, entry in old.items():
        if isinstance(entry, list) and len(entry) == 3 and isinstance(entry[0], int) and not isinstance(entry[0], bool):
            found[key] = entry[0]
    occupied = set(found.values())
    following = max([FIRST_NUMBER - 1] + list(occupied)) + 1
    numbers = {}
    for key in keys():
        if key in found:
            numbers[key] = found[key]
        else:
            while following in occupied:
                following += 1
            numbers[key] = following
            occupied.add(following)
            following += 1
    if len(set(numbers.values())) != len(numbers):
        raise ValueError("duplicate Kodi text number in existing tv.json")
    return numbers


def sync(android_root=ANDROID, previous=None):
    """Read the Android TV sources and return the data and generated text module."""
    ui = android_root / "app/src/main/java/cz/stremiooffline/tv/ui"
    resources = android_root / "app/src/main/res"
    colors = _colors(_theme_source(ui))
    parsed = {}
    icons = {}
    for name, (relative, kotlin_name) in ICONS.items():
        if relative not in parsed:
            parsed[relative] = _outline_icons((ui / relative).read_text(encoding="utf-8"))
        if kotlin_name not in parsed[relative]:
            raise KeyError("missing icon %s in %s" % (kotlin_name, relative))
        icons[name] = parsed[relative][kotlin_name]
    english = _resource_strings(resources / "values/strings.xml")
    czech = _resource_strings(resources / "values-cs/strings.xml")
    numbers = _numbers(previous)
    strings = {}
    for key in keys():
        if key not in english:
            raise KeyError("missing English TV string: %s" % key)
        if key not in czech:
            raise KeyError("missing Czech TV string: %s" % key)
        strings[key] = [numbers[key], english[key], czech[key]]
    data = {"colors": colors, "icons": icons, "strings": strings}
    return data, render_numbers(data)


def render_json(data):
    return json.dumps(data, ensure_ascii=False, indent=2) + "\n"


def render_numbers(data):
    lines = ['"""Stable Kodi text numbers for shared TV texts."""', "", "NUMBERS = {"]
    for key, entry in sorted(data["strings"].items()):
        lines.append("    %s: %d," % (json.dumps(key), entry[0]))
    lines += ["}", ""]
    return "\n".join(lines)


def write(android_root=ANDROID, previous=None):
    data, numbers = sync(android_root, previous)
    TV_JSON.parent.mkdir(parents=True, exist_ok=True)
    TV_JSON.write_text(render_json(data), encoding="utf-8")
    TV_TEXT.write_text(numbers, encoding="utf-8")
    return data


if __name__ == "__main__":
    write()
