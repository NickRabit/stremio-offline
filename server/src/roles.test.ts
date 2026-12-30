import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Request, Response } from "express";
import { RestrictedError, restrictedMiddleware } from "./restricted.js";
import { AppError } from "./errors.js";
import {
  assertStillAdmin, CHILD_ALLOWED, CHILD_CATALOGUE_ALLOWED, DEVICE_PATHS, ForbiddenError, MUST_CHANGE_ALLOWED, OPEN_PATHS,
  TWO_FACTOR_SETUP_ALLOWED, USER_ALLOWED, isChildAllowed, isDeviceAllowed, isMustChangePathAllowed, isUserAllowed,
  passwordChangeMiddleware, roleMiddleware, twoFactorSetupMiddleware,
} from "./roles.js";
import type { Role } from "./users.js";

/** One concrete path per rule of USER_ALLOWED. The table is pinned in both directions, so
 *  a rule that matches no real path fails here instead of quietly widening the gate. */
const ALLOWED: Array<[string, string]> = [
  ["GET", "/auth/me"],
  ["POST", "/auth/login"],
  ["POST", "/auth/logout"],
  ["POST", "/auth/device"],
  ["PATCH", "/auth/password"],
  ["PATCH", "/auth/pin"],
  ["PATCH", "/auth/unlock"],
  ["GET", "/auth/two-factor"],
  ["POST", "/auth/two-factor/setup"],
  ["POST", "/auth/two-factor/enable"],
  ["POST", "/auth/two-factor/apps/setup"],
  ["POST", "/auth/two-factor/apps"],
  ["DELETE", "/auth/two-factor/apps/tfa_12345678"],
  ["POST", "/auth/two-factor/recovery-codes"],
  ["DELETE", "/auth/two-factor"],
  ["GET", "/auth/desktop-recovery-key"],
  ["POST", "/auth/desktop-recovery-key"],
  ["GET", "/auth/devices"],
  ["PUT", "/auth/devices/current/tv-update"],
  ["POST", "/auth/devices/Ab3dE5fG7hJ9/update-request"],
  ["PATCH", "/auth/devices/Ab3dE5fG7hJ9"],
  ["DELETE", "/auth/devices/Ab3dE5fG7hJ9"],
  ["POST", "/auth/devices/sign-out-others"],
  ["GET", "/live"],
  ["GET", "/live/targets"],
  ["POST", "/live/targets/Ab3dE5fG7hJ9/play"],
  ["PUT", "/live/receiver/state"],
  ["POST", "/live/receiver/reply"],
  ["POST", "/live/targets/Ab3dE5fG7hJ9/join"],
  ["GET", "/live/clock"],
  ["GET", "/parties"],
  ["POST", "/parties"],
  ["POST", "/parties/inspect"],
  ["POST", "/parties/join"],
  ["PATCH", "/parties/Ab3dE5fG"],
  ["POST", "/parties/Ab3dE5fG/code"],
  ["POST", "/parties/Ab3dE5fG/command"],
  ["PUT", "/parties/Ab3dE5fG/member"],
  ["DELETE", "/parties/Ab3dE5fG/member"],
  ["PATCH", "/auth/avatar"],
  ["PUT", "/auth/avatar/image"],
  ["GET", "/avatar/presets"],
  ["GET", "/avatar/usr_0000000a"],
  ["GET", "/profiles"],
  ["POST", "/profiles/switch"],
  ["POST", "/profiles/forget"],
  ["POST", "/auth/pair/start"],
  ["POST", "/auth/pair/poll"],
  ["POST", "/auth/pair/cancel"],
  ["POST", "/auth/pair/inspect"],
  ["POST", "/auth/pair/approve"],
  ["POST", "/auth/pair/deny"],
  ["GET", "/watchlist"],
  ["POST", "/watchlist"],
  ["POST", "/watchlist/offline"],
  ["GET", "/progress"],
  ["GET", "/progress/movie:tt1254207"],
  ["POST", "/progress"],
  ["POST", "/progress/batch"],
  ["POST", "/watched/batch"],
  ["POST", "/progress/offline"],
  ["POST", "/progress/forget"],
  ["DELETE", "/progress"],
  ["DELETE", "/progress/movie:tt1254207"],
  ["GET", "/watched/title/movie/tt1254207"],
  ["POST", "/watched"],
  ["GET", "/title-status/movie/tt1254207"],
  ["PUT", "/title-status/movie/tt1254207"],
  ["GET", "/title-rating/movie/tt1254207"],
  ["PUT", "/title-rating/movie/tt1254207"],
  ["GET", "/library/favorites"],
  ["GET", "/favorites"],
  ["GET", "/resume"],
  ["GET", "/library/resume"],
  ["POST", "/library/favorite"],
  ["GET", "/views"],
  ["PATCH", "/views"],
  ["GET", "/search/state"],
  ["GET", "/search/preferences"],
  ["PATCH", "/search/preferences"],
  ["POST", "/search/history"],
  ["POST", "/search/history/forget"],
  ["DELETE", "/search/history"],
  ["POST", "/search/everywhere"],
  ["POST", "/search/everywhere/ss_abc/poll"],
  ["POST", "/search/everywhere/ss_abc/page"],
  ["POST", "/search/everywhere/ss_abc/sources/s0/retry"],
  ["GET", "/search/everywhere/ss_abc/members/member_1"],
  ["DELETE", "/search/everywhere/ss_abc"],
  ["POST", "/search/catalog"],
  ["POST", "/search/catalog/cs_abc/poll"],
  ["POST", "/search/catalog/cs_abc/page"],
  ["DELETE", "/search/catalog/cs_abc"],
  ["GET", "/follows"],
  ["POST", "/follows"],
  ["GET", "/follows/defaults"],
  ["PUT", "/follows/defaults"],
  ["GET", "/source-profiles"],
  ["GET", "/follows/calendar"],
  ["GET", "/follows/calendar-feed"],
  ["POST", "/follows/calendar-feed"],
  ["DELETE", "/follows/calendar-feed"],
  ["GET", "/follows/activity"],
  ["GET", "/follows/new-episodes"],
  ["GET", "/follows/by-meta/series/tt1254207"],
  ["PATCH", "/follows/f-1"],
  ["DELETE", "/follows/f-1"],
  ["POST", "/follows/f-1/check"],
  ["GET", "/follows/f-1/episodes"],
  ["GET", "/follows/f-1/preview"],
  ["POST", "/follows/f-1/episodes/1:2/skip"],
  ["POST", "/follows/f-1/episodes/1:2/retry"],
  ["GET", "/lists"],
  ["POST", "/lists"],
  ["GET", "/lists/containing"],
  ["GET", "/mdblist/lists/search"],
  ["GET", "/mdblist/lists/resolve"],
  ["POST", "/lists/import"],
  ["POST", "/lists/lst_123456789012/sync"],
  ["GET", "/lists/lst_123456789012"],
  ["PATCH", "/lists/lst_123456789012"],
  ["DELETE", "/lists/lst_123456789012"],
  ["POST", "/lists/lst_123456789012/items"],
  ["POST", "/lists/lst_123456789012/offline"],
  ["DELETE", "/lists/lst_123456789012/items/movie/tt1254207"],
  ["PUT", "/lists/lst_123456789012/order"],
  ["PUT", "/lists/lst_123456789012/pin"],
  ["GET", "/share-targets"],
  ["GET", "/notifications/settings"],
  ["PATCH", "/notifications/settings"],
  ["POST", "/notifications/ntfy"],
  ["POST", "/notifications/push"],
  ["DELETE", "/notifications/push"],
  ["POST", "/notifications/pending"],
  ["PATCH", "/notifications/destinations/dest-1"],
  ["DELETE", "/notifications/destinations/dest-1"],
  ["POST", "/notifications/destinations/dest-1/test"],
  ["GET", "/trackers"],
  ["POST", "/trackers/trakt/connect"],
  ["GET", "/trackers/trakt/connect"],
  ["DELETE", "/trackers/trakt/connect"],
  ["POST", "/trackers/trakt/sync"],
  ["DELETE", "/trackers/trakt"],
  ["GET", "/library"],
  ["GET", "/library/browse"],
  ["GET", "/library/folders"],
  ["DELETE", "/library/item"],
  ["POST", "/library/rename"],
  ["POST", "/library/match"],
  ["GET", "/library/search"],
  ["GET", "/library/suggestions"],
  ["POST", "/library/folder"],
  ["POST", "/library/rename-plan"],
  ["POST", "/library/move"],
  ["DELETE", "/library/suggestion"],
  ["GET", "/library/ops"],
  ["POST", "/library/ops"],
  ["DELETE", "/library/ops/job-1"],
  ["GET", "/library/gallery"],
  ["GET", "/library/identity"],
  ["GET", "/library/mosaic"],
  ["GET", "/library/thumb"],
  ["GET", "/library/next/movie:tt1254207"],
  ["GET", "/library/previous/movie:tt1254207"],
  ["POST", "/library/source"],
  ["GET", "/libraries"],
  ["GET", "/remote-libraries"],
  ["GET", "/remote-libraries/rlib_00000000000000000000000000000001/browse"],
  ["GET", "/remote-libraries/rlib_00000000000000000000000000000001/preview"],
  ["GET", "/remote-libraries/rlib_00000000000000000000000000000001/items"],
  ["GET", "/remote-libraries/rlib_00000000000000000000000000000001/items/item-1"],
  ["GET", "/remote-libraries/rlib_00000000000000000000000000000001/items/item-1/episodes"],
  ["GET", "/remote-libraries/rlib_00000000000000000000000000000001/items/item-1/sources"],
  ["GET", "/remote-libraries/rlib_00000000000000000000000000000001/items/item-1/state"],
  ["GET", "/remote-libraries/rlib_00000000000000000000000000000001/artwork/Primary"],
  ["GET", "/remote-libraries/rlib_00000000000000000000000000000001/artwork/Backdrop"],
  ["GET", "/remote-libraries/rlib_00000000000000000000000000000001/artwork/Thumb"],
  ["GET", "/remote-libraries/rlib_00000000000000000000000000000001/items/item-1/artwork/Primary"],
  ["GET", "/remote-libraries/rlib_00000000000000000000000000000001/items/item-1/artwork/Backdrop"],
  ["GET", "/remote-libraries/rlib_00000000000000000000000000000001/items/item-1/artwork/Thumb"],
  ["GET", "/remote-libraries/rlib_00000000000000000000000000000001/mosaic"],
  ["GET", "/remote-libraries/rlib_00000000000000000000000000000001/streams/movie/tt1254207"],
  ["GET", "/remote-libraries/personal"],
  ["PATCH", "/remote-libraries/rlib_00000000000000000000000000000001/items/item-1/state"],
  ["POST", "/remote-libraries/rlib_00000000000000000000000000000001/items/item-1/playing"],
  ["POST", "/remote-libraries/rlib_00000000000000000000000000000001/items/item-1/deletion"],
  ["POST", "/remote-libraries/rlib_00000000000000000000000000000001/items/item-1/matches"],
  ["POST", "/remote-libraries/rlib_00000000000000000000000000000001/items/item-1/match"],
  ["POST", "/remote-libraries/rlib_00000000000000000000000000000001/items/item-1/refresh"],
  ["POST", "/remote-libraries/rlib_00000000000000000000000000000001/items/item-1/placement"],
  ["POST", "/remote-libraries/rlib_00000000000000000000000000000001/items/item-1/move"],
  ["POST", "/remote-libraries/rlib_00000000000000000000000000000001/items/item-1/rename"],
  ["POST", "/remote-libraries/rlib_00000000000000000000000000000001/items/item-1/delete"],
  ["GET", "/home"],
  ["GET", "/home/layout"],
  ["GET", "/catalogs"],
  ["GET", "/catalog"],
  ["GET", "/search"],
  ["GET", "/searchable"],
  ["GET", "/meta/movie/tt1254207"],
  ["GET", "/meta/movie/tt1254207/extras"],
  ["GET", "/meta/series/tt1254207/extras"],
  ["GET", "/meta/series/tt1254207/seasons/1/ratings"],
  ["GET", "/meta/movie/tt1254207/film-series"],
  ["GET", "/person/search"],
  ["GET", "/person/138"],
  ["GET", "/person/title/movie/680"],
  ["GET", "/links/movie/tt1254207"],
  ["GET", "/trailer/movie/tt1254207"],
  ["GET", "/intro-segments"],
  ["GET", "/library/links"],
  ["GET", "/library/trailer"],
  ["GET", "/library/title"],
  ["GET", "/image/poster"],
  ["GET", "/stream-sources/movie/tt1254207"],
  ["GET", "/streams/movie/tt1254207"],
  ["GET", "/local-streams/movie/tt1254207"],
  ["GET", "/local-streams/series/tt1254207%3A1%3A1"],
  ["GET", "/subtitles/movie/tt1254207"],
  ["GET", "/subtitle/sub-1"],
  ["GET", "/addons"],
  ["GET", "/addons/orders"],
  ["PUT", "/addons/order"],
  ["PUT", "/addons/orders/catalogs"],
  ["GET", "/languages"],
  ["GET", "/settings"],
  ["GET", "/tv-addon/installation"],
  ["POST", "/tv-addon/installation"],
  ["DELETE", "/tv-addon/installation"],
  ["POST", "/tv-addon/installation/reveal"],
  ["POST", "/inspect"],
  ["GET", "/network"],
  ["POST", "/playback"],
  ["GET", "/playback/abc/status"],
  ["POST", "/playback/abc/ping"],
  ["POST", "/playback/abc/seek"],
  ["POST", "/playback/abc/sidecar/seek"],
  ["POST", "/playback/abc/escalate"],
  ["POST", "/playback/abc/track"],
  ["POST", "/playback/abc/subtitle-sync"],
  ["POST", "/playback/abc/understood"],
  ["GET", "/playback/abc/preview"],
  ["GET", "/playback/abc/sidecar.vtt"],
  ["GET", "/playback/abc/sidecar.ass"],
  ["GET", "/playback/abc/font/0"],
  ["GET", "/playback/abc/1/master.m3u8"],
  ["DELETE", "/playback/abc"],
  ["POST", "/online"],
  ["GET", "/online/abc/dash/film/manifest.mpd"],
  ["GET", "/online/abc/manifest.m3u8"],
  ["GET", "/online/abc/playlist/0.m3u8"],
  ["GET", "/online/abc/certificate"],
  ["GET", "/online/abc/media/0/r0/1"],
  ["POST", "/online/abc/license"],
  ["POST", "/online/abc/ping"],
  ["DELETE", "/online/abc"],
  ["POST", "/shuffle"],
  ["POST", "/shuffle/abc/next"],
  ["POST", "/shuffle/abc/previous"],
  ["DELETE", "/shuffle/abc"],
  ["GET", "/media/abc"],
  ["GET", "/media/abc/u/signature"],
  ["POST", "/device-download"],
  ["POST", "/device-source"],
  ["GET", "/device-download/abc"],
  ["GET", "/device-next/tt1234567"],
  ["GET", "/device-list/lst_1"],
  ["GET", "/device-trip"],
  ["DELETE", "/device-transfers/abc"],
  ["DELETE", "/device-transfers"],
  ["POST", "/client-log"],
  ["POST", "/client-log/bundle"],
  ["GET", "/downloads"],
  ["POST", "/downloads"],
  ["POST", "/downloads/bulk"],
  ["POST", "/downloads/bulk/prepare"],
  ["POST", "/downloads/actions"],
  ["POST", "/downloads/job-1/pause"],
  ["POST", "/downloads/job-1/resume"],
  ["POST", "/downloads/job-1/retry"],
  ["POST", "/downloads/film-series"],
  ["POST", "/downloads/job-1/now"],
  ["DELETE", "/downloads/job-1"],
  ["PATCH", "/settings"],
];

/** What an ordinary user must not reach: the instance's configuration, the host's
 *  directories, the household's numbers and the rows that belong to everybody. */
const REFUSED: Array<[string, string]> = [
  ["GET", "/addons/example/export"],
  ["DELETE", "/users/usr_0000000a/trackers/trakt"],
  ["POST", "/addons"],
  ["POST", "/addons/example/move"],
  ["GET", "/roles"],
  ["POST", "/roles"],
  ["PUT", "/libraries/lib_00000001/roles/usr_0000000a"],
  ["POST", "/libraries"],
  ["GET", "/libraries/browse"],
  ["GET", "/libraries/grants"],
  ["GET", "/media-servers"],
  ["GET", "/media-servers/export"],
  ["GET", "/media-servers/libraries"],
  ["GET", "/media-servers/mconn_00000000000000000000000000000001/libraries"],
  ["GET", "/media-servers/mconn_00000000000000000000000000000001/changes"],
  ["POST", "/media-servers"],
  ["POST", "/media-servers/import"],
  ["POST", "/media-servers/mconn_00000000000000000000000000000001/reauthenticate"],
  ["POST", "/media-servers/mconn_00000000000000000000000000000001/libraries"],
  ["PATCH", "/media-servers/mconn_00000000000000000000000000000001"],
  ["DELETE", "/media-servers/mconn_00000000000000000000000000000001"],
  ["PATCH", "/remote-libraries/rlib_00000000000000000000000000000001"],
  ["DELETE", "/remote-libraries/rlib_00000000000000000000000000000001"],
  ["PUT", "/remote-libraries/rlib_00000000000000000000000000000001/folder-link"],
  ["POST", "/remote-libraries/rlib_00000000000000000000000000000001/browse"],
  ["PATCH", "/remote-libraries/rlib_00000000000000000000000000000001/browse"],
  ["POST", "/remote-libraries/rlib_00000000000000000000000000000001/preview"],
  ["GET", "/remote-libraries/rlib_00000000000000000000000000000001/items/item-1/artwork/Logo"],
  ["POST", "/remote-libraries/rlib_00000000000000000000000000000001/artwork/Primary"],
  ["POST", "/remote-libraries/rlib_00000000000000000000000000000001/items/item-1/artwork/Thumb"],
  ["POST", "/remote-libraries/rlib_00000000000000000000000000000001/mosaic"],
  ["GET", "/library/scan"],
  ["POST", "/library/scan"],
  ["POST", "/library/mosaic"],
  ["POST", "/library/gallery"],
  ["POST", "/meta/movie/tt1254207/extras"],
  ["POST", "/person/search"],
  ["POST", "/person/138"],
  ["POST", "/person/title/movie/680"],
  ["GET", "/logs"],
  ["GET", "/diagnostics"],
  ["GET", "/client-logs"],
  ["GET", "/client-logs/abc"],
  ["DELETE", "/client-logs/abc"],
  ["GET", "/stats/streams"],
  ["GET", "/stats/activity"],
  ["GET", "/settings/export"],
  ["GET", "/backups"],
  ["POST", "/backups"],
  ["POST", "/backups/2026-12-01_030000/check"],
  ["POST", "/backups/2026-12-01_030000/restore"],
  ["POST", "/backups/2026-12-01_030000/download"],
  ["GET", "/backups/files/ticket"],
  ["POST", "/backups/upload"],
  ["POST", "/downloads/job-1/move"],
  ["POST", "/downloads/reorder"],
  ["DELETE", "/downloads"],
];

/** One concrete path per child rule, in the same order as the allow-list. */
const CHILD_ALLOWED_PATHS: Array<[string, string]> = [
  ["GET", "/auth/me"],
  ["POST", "/auth/login"],
  ["POST", "/auth/logout"],
  ["GET", "/profiles"],
  ["POST", "/profiles/switch"],
  ["POST", "/profiles/forget"],
  ["POST", "/notifications/pending"],
  ["PATCH", "/auth/avatar"],
  ["GET", "/avatar/presets"],
  ["GET", "/avatar/usr_0000000a"],
  ["GET", "/progress"],
  ["GET", "/progress/movie:tt1254207"],
  ["POST", "/progress"],
  ["POST", "/progress/batch"],
  ["POST", "/watched/batch"],
  ["POST", "/progress/offline"],
  ["POST", "/progress/forget"],
  ["DELETE", "/progress"],
  ["DELETE", "/progress/movie:tt1254207"],
  ["GET", "/watched/title/movie/tt1254207"],
  ["POST", "/watched"],
  ["GET", "/title-status/movie/tt1254207"],
  ["PUT", "/title-status/movie/tt1254207"],
  ["GET", "/title-rating/movie/tt1254207"],
  ["PUT", "/title-rating/movie/tt1254207"],
  ["GET", "/library/favorites"],
  ["GET", "/favorites"],
  ["GET", "/resume"],
  ["GET", "/library/resume"],
  ["POST", "/library/favorite"],
  ["GET", "/views"],
  ["PATCH", "/views"],
  ["GET", "/search/state"],
  ["GET", "/search/preferences"],
  ["POST", "/search/history"],
  ["POST", "/search/history/forget"],
  ["DELETE", "/search/history"],
  ["POST", "/search/everywhere"],
  ["POST", "/search/everywhere/ss_abc/poll"],
  ["POST", "/search/everywhere/ss_abc/page"],
  ["POST", "/search/everywhere/ss_abc/sources/s0/retry"],
  ["GET", "/search/everywhere/ss_abc/members/member_1"],
  ["DELETE", "/search/everywhere/ss_abc"],
  ["GET", "/library"],
  ["GET", "/library/browse"],
  ["GET", "/library/gallery"],
  ["GET", "/library/identity"],
  ["GET", "/library/mosaic"],
  ["GET", "/library/thumb"],
  ["GET", "/library/next/movie:tt1254207"],
  ["GET", "/library/previous/movie:tt1254207"],
  ["POST", "/library/source"],
  ["GET", "/libraries"],
  ["GET", "/library/title"],
  ["GET", "/remote-libraries"],
  ["GET", "/remote-libraries/personal"],
  ["GET", "/remote-libraries/rlib_00000000000000000000000000000001/items"],
  ["GET", "/remote-libraries/rlib_00000000000000000000000000000001/browse"],
  ["GET", "/remote-libraries/rlib_00000000000000000000000000000001/preview"],
  ["GET", "/remote-libraries/rlib_00000000000000000000000000000001/mosaic"],
  ["GET", "/remote-libraries/rlib_00000000000000000000000000000001/items/item-1/episodes"],
  ["GET", "/remote-libraries/rlib_00000000000000000000000000000001/items/item-1"],
  ["GET", "/remote-libraries/rlib_00000000000000000000000000000001/items/item-1/sources"],
  ["GET", "/remote-libraries/rlib_00000000000000000000000000000001/artwork/Primary"],
  ["GET", "/remote-libraries/rlib_00000000000000000000000000000001/artwork/Backdrop"],
  ["GET", "/remote-libraries/rlib_00000000000000000000000000000001/artwork/Thumb"],
  ["GET", "/remote-libraries/rlib_00000000000000000000000000000001/items/item-1/artwork/Primary"],
  ["GET", "/remote-libraries/rlib_00000000000000000000000000000001/items/item-1/artwork/Backdrop"],
  ["GET", "/remote-libraries/rlib_00000000000000000000000000000001/items/item-1/artwork/Thumb"],
  ["GET", "/remote-libraries/rlib_00000000000000000000000000000001/streams/movie/tt1254207"],
  ["GET", "/remote-libraries/rlib_00000000000000000000000000000001/items/item-1/state"],
  ["PATCH", "/remote-libraries/rlib_00000000000000000000000000000001/items/item-1/state"],
  ["POST", "/remote-libraries/rlib_00000000000000000000000000000001/items/item-1/playing"],
  ["GET", "/home"],
  ["GET", "/home/layout"],
  ["POST", "/inspect"],
  ["GET", "/network"],
  ["POST", "/playback"],
  ["GET", "/playback/abc/status"],
  ["POST", "/playback/abc/ping"],
  ["POST", "/playback/abc/sidecar/seek"],
  ["POST", "/playback/abc/subtitle-sync"],
  ["POST", "/playback/abc/understood"],
  ["GET", "/playback/abc/preview"],
  ["GET", "/playback/abc/sidecar.vtt"],
  ["GET", "/playback/abc/sidecar.ass"],
  ["GET", "/playback/abc/font/0"],
  ["GET", "/playback/abc/1/master.m3u8"],
  ["DELETE", "/playback/abc"],
  ["POST", "/shuffle"],
  ["POST", "/shuffle/abc/next"],
  ["DELETE", "/shuffle/abc"],
  ["GET", "/media/abc"],
  ["GET", "/media/abc/u/signature"],
  ["GET", "/intro-segments"],
  ["GET", "/image/poster"],
  ["GET", "/local-streams/movie/tt1254207"],
  ["GET", "/local-streams/series/tt1254207%3A1%3A1"],
  ["GET", "/subtitle/sub-1"],
  ["POST", "/client-log"],
  ["POST", "/client-log/bundle"],
  ["DELETE", "/device-transfers"],
  ["DELETE", "/device-transfers/abc"],
  ["GET", "/live"],
  ["GET", "/live/targets"],
  ["POST", "/live/targets/abc/play"],
  ["POST", "/live/targets/abc/command"],
  ["PUT", "/live/receiver/state"],
  ["POST", "/live/receiver/reply"],
  ["POST", "/live/targets/abc/join"],
  ["GET", "/live/clock"],
  ["GET", "/parties"],
  ["POST", "/parties/inspect"],
  ["POST", "/parties/join"],
  ["PUT", "/parties/abc/member"],
  ["DELETE", "/parties/abc/member"],
  ["GET", "/settings"],
  ["GET", "/languages"],
];

const CHILD_CATALOGUE_EXTRA: Array<[string, string]> = [
  ["GET", "/catalogs"],
  ["GET", "/catalog"],
  ["GET", "/search"],
  ["GET", "/searchable"],
  ["POST", "/search/catalog"],
  ["POST", "/search/catalog/cs_abc/poll"],
  ["POST", "/search/catalog/cs_abc/page"],
  ["DELETE", "/search/catalog/cs_abc"],
  ["GET", "/meta/movie/tt1254207"],
  ["GET", "/stream-sources/movie/tt1254207"],
  ["GET", "/streams/movie/tt1254207"],
  ["GET", "/subtitles/movie/tt1254207"],
  ["GET", "/addons"],
  ["GET", "/watchlist"],
  ["POST", "/watchlist"],
  ["POST", "/online"],
  ["GET", "/online/abc/dash/film/manifest.mpd"],
  ["GET", "/online/abc/manifest.m3u8"],
  ["GET", "/online/abc/playlist/0.m3u8"],
  ["GET", "/online/abc/certificate"],
  ["GET", "/online/abc/media/0/r0/1"],
  ["POST", "/online/abc/license"],
  ["POST", "/online/abc/ping"],
  ["DELETE", "/online/abc"],
  ["GET", "/source-profiles"],
  ["GET", "/follows"],
  ["POST", "/follows"],
  ["GET", "/follows/defaults"],
  ["GET", "/follows/calendar"],
  ["DELETE", "/follows/calendar-feed"],
  ["GET", "/follows/activity"],
  ["GET", "/follows/new-episodes"],
  ["GET", "/follows/by-meta/series/tt1254207"],
  ["PATCH", "/follows/f-1"],
  ["DELETE", "/follows/f-1"],
  ["POST", "/follows/f-1/check"],
  ["GET", "/follows/f-1/episodes"],
  ["GET", "/follows/f-1/preview"],
];

const CHILD_REFUSED: Array<[string, string]> = [
  ["POST", "/watchlist/offline"],
  ["POST", "/lists/lst_123456789012/offline"],
  ["POST", "/remote-libraries/rlib_00000000000000000000000000000001/items/item-1/deletion"],
  ["POST", "/remote-libraries/rlib_00000000000000000000000000000001/items/item-1/matches"],
  ["POST", "/remote-libraries/rlib_00000000000000000000000000000001/items/item-1/match"],
  ["POST", "/remote-libraries/rlib_00000000000000000000000000000001/items/item-1/refresh"],
  ["POST", "/remote-libraries/rlib_00000000000000000000000000000001/items/item-1/placement"],
  ["POST", "/remote-libraries/rlib_00000000000000000000000000000001/items/item-1/move"],
  ["POST", "/remote-libraries/rlib_00000000000000000000000000000001/items/item-1/rename"],
  ["POST", "/remote-libraries/rlib_00000000000000000000000000000001/items/item-1/delete"],
  ["POST", "/parties"],
  ["PATCH", "/parties/abc"],
  ["POST", "/parties/abc/code"],
  ["POST", "/parties/abc/command"],
  // Open paths in the running server, so a television can still sign a child in; they are
  // simply not on the child list.
  ["POST", "/auth/pair/start"],
  ["POST", "/auth/pair/poll"],
  ["POST", "/auth/pair/cancel"],
  ["GET", "/downloads"],
  ["POST", "/downloads"],
  ["POST", "/downloads/bulk"],
  ["POST", "/downloads/bulk/prepare"],
  ["POST", "/downloads/actions"],
  ["POST", "/downloads/job-1/pause"],
  ["POST", "/downloads/job-1/resume"],
  ["POST", "/downloads/job-1/retry"],
  ["POST", "/downloads/film-series"],
  ["POST", "/downloads/job-1/now"],
  ["DELETE", "/downloads/job-1"],
  ["POST", "/device-download"],
  ["POST", "/device-source"],
  ["GET", "/device-download/abc"],
  ["GET", "/device-next/tt1234567"],
  ["GET", "/device-list/lst_1"],
  ["GET", "/device-trip"],
  ["GET", "/library/folders"],
  ["DELETE", "/library/item"],
  ["POST", "/library/rename"],
  ["POST", "/library/match"],
  ["GET", "/library/search"],
  ["GET", "/library/suggestions"],
  ["POST", "/library/folder"],
  ["POST", "/library/rename-plan"],
  ["POST", "/library/move"],
  ["DELETE", "/library/suggestion"],
  ["GET", "/library/ops"],
  ["POST", "/library/ops"],
  ["DELETE", "/library/ops/job-1"],
  ["GET", "/links/movie/tt1254207"],
  ["GET", "/library/links"],
  ["GET", "/trailer/movie/tt1254207"],
  ["GET", "/library/trailer"],
  ["GET", "/meta/movie/tt1254207/extras"],
  ["GET", "/meta/series/tt1254207/extras"],
  ["GET", "/meta/series/tt1254207/seasons/1/ratings"],
  ["GET", "/meta/movie/tt1254207/film-series"],
  ["GET", "/person/search"],
  ["GET", "/person/search"],
  ["GET", "/person/138"],
  ["GET", "/person/title/movie/680"],
  ["GET", "/follows/calendar-feed"],
  ["POST", "/follows/calendar-feed"],
  ["POST", "/follows/f-1/episodes/1:2/skip"],
  ["POST", "/follows/f-1/episodes/1:2/retry"],
  ["GET", "/lists"],
  ["POST", "/lists"],
  ["GET", "/lists/containing"],
  ["GET", "/mdblist/lists/search"],
  ["GET", "/mdblist/lists/resolve"],
  ["POST", "/lists/import"],
  ["POST", "/lists/lst_123456789012/sync"],
  ["GET", "/lists/lst_123456789012"],
  ["PATCH", "/lists/lst_123456789012"],
  ["DELETE", "/lists/lst_123456789012"],
  ["POST", "/lists/lst_123456789012/items"],
  ["DELETE", "/lists/lst_123456789012/items/movie/tt1254207"],
  ["PUT", "/lists/lst_123456789012/order"],
  ["PUT", "/lists/lst_123456789012/pin"],
  ["GET", "/share-targets"],
  ["GET", "/notifications/settings"],
  ["PATCH", "/notifications/settings"],
  ["POST", "/notifications/ntfy"],
  ["POST", "/notifications/push"],
  ["DELETE", "/notifications/push"],
  ["PATCH", "/notifications/destinations/dest-1"],
  ["DELETE", "/notifications/destinations/dest-1"],
  ["POST", "/notifications/destinations/dest-1/test"],
  ["GET", "/trackers"],
  ["POST", "/trackers/trakt/connect"],
  ["GET", "/trackers/trakt/connect"],
  ["DELETE", "/trackers/trakt/connect"],
  ["POST", "/trackers/trakt/sync"],
  ["DELETE", "/trackers/trakt"],
  ["PATCH", "/settings"],
  ["GET", "/tv-addon/installation"],
  ["POST", "/tv-addon/installation"],
  ["DELETE", "/tv-addon/installation"],
  ["POST", "/tv-addon/installation/reveal"],
  ["PATCH", "/search/preferences"],
  ["PUT", "/follows/defaults"],
  ["PATCH", "/auth/password"],
  ["PATCH", "/auth/pin"],
  ["PATCH", "/auth/unlock"],
  ["GET", "/auth/two-factor"],
  ["POST", "/auth/two-factor/setup"],
  ["POST", "/auth/two-factor/enable"],
  ["POST", "/auth/two-factor/apps/setup"],
  ["POST", "/auth/two-factor/apps"],
  ["DELETE", "/auth/two-factor/apps/tfa_12345678"],
  ["POST", "/auth/two-factor/recovery-codes"],
  ["DELETE", "/auth/two-factor"],
  ["GET", "/auth/desktop-recovery-key"],
  ["POST", "/auth/desktop-recovery-key"],
  ["GET", "/auth/devices"],
  ["PUT", "/auth/devices/current/tv-update"],
  ["POST", "/auth/devices/Ab3dE5fG7hJ9/update-request"],
  ["PATCH", "/auth/devices/Ab3dE5fG7hJ9"],
  ["DELETE", "/auth/devices/Ab3dE5fG7hJ9"],
  ["POST", "/auth/devices/sign-out-others"],
  ["POST", "/auth/device"],
  ["PUT", "/auth/avatar/image"],
  ["PUT", "/addons/order"],
  ["GET", "/addons/orders"],
  ["PUT", "/addons/orders/catalogs"],
  ["POST", "/auth/pair/inspect"],
  ["POST", "/auth/pair/approve"],
  ["POST", "/auth/pair/deny"],
];

const invoke = (method: string, path: string, opts?: {
  role?: Role;
  child?: boolean;
  catalogue?: boolean;
  isOpen?: boolean;
  isInternal?: boolean;
}) => {
  let passed: unknown = "not-called";
  roleMiddleware({
    isOpen: () => Boolean(opts?.isOpen),
    isInternal: () => Boolean(opts?.isInternal),
    roleOf: () => opts?.role,
    childOf: () => opts?.child ? { child: true, catalogue: Boolean(opts.catalogue) } : undefined,
  })({ method, path } as Request, {} as Response, ((error?: unknown) => { passed = error; }) as () => void);
  return passed;
};

test("ForbiddenError is a 403 with err.notAllowed", () => {
  const error = new ForbiddenError();
  assert.equal(error.status, 403);
  assert.equal(error.messageKey, "err.notAllowed");
  assert.equal(error.message, "This account may not do that.");
});

test("USER_ALLOWED matches every allowed path and holds no orphan rule", () => {
  for (const [method, path] of ALLOWED) assert.equal(isUserAllowed(method, path), true, `${method} ${path}`);
  for (const rule of USER_ALLOWED) {
    assert.ok(
      ALLOWED.some(([method, path]) => rule.method === method && rule.pattern.test(path)),
      `orphan USER_ALLOWED ${rule.method} ${rule.pattern}`,
    );
  }
});

test("ordinary and child accounts may read and set a title status and a rating", () => {
  for (const [method, path] of ["GET", "PUT"].flatMap((method) => [[method, "/title-status/movie/tt1254207"], [method, "/title-rating/movie/tt1254207"]] as const)) {
    assert.equal(isUserAllowed(method, path), true);
    assert.equal(isChildAllowed(method, path, false), true);
  }
});

test("DEVICE_PATHS admits only its four exact device calls", () => {
  const paths = [
    ["GET", "/profiles"],
    ["POST", "/profiles/switch"],
    ["POST", "/profiles/forget"],
    ["POST", "/auth/logout"],
  ] as const;
  for (const [method, path] of paths) assert.equal(isDeviceAllowed(method, path), true, `${method} ${path}`);
  for (const [method, path] of [...REFUSED, ["POST", "/profiles"], ["GET", "/profiles/switch"], ["GET", "/auth/device"]] as Array<[string, string]>) {
    assert.equal(isDeviceAllowed(method, path), false, `${method} ${path}`);
  }
  assert.equal(DEVICE_PATHS.length, paths.length);
});

test("an administrator passes every allowed path and the ones outside the table", () => {
  for (const [method, path] of [...ALLOWED, ...REFUSED, ["POST", "/something-new"] as [string, string]]) {
    assert.equal(invoke(method, path, { role: "admin" }), undefined, `${method} ${path}`);
  }
});

test("CHILD_ALLOWED and CHILD_CATALOGUE_ALLOWED are pinned rule by rule", () => {
  for (const [method, path] of CHILD_ALLOWED_PATHS) {
    assert.equal(isChildAllowed(method, path, false), true, `${method} ${path}`);
  }
  for (const [method, path] of CHILD_CATALOGUE_EXTRA) {
    assert.equal(isChildAllowed(method, path, false), false, `${method} ${path} without catalogue`);
    assert.equal(isChildAllowed(method, path, true), true, `${method} ${path} with catalogue`);
  }
  const represented = [...CHILD_ALLOWED_PATHS, ...CHILD_CATALOGUE_EXTRA];
  for (const rule of CHILD_CATALOGUE_ALLOWED) {
    assert.ok(
      represented.some(([method, path]) => rule.method === method && rule.pattern.test(path)),
      `orphan child rule ${rule.method} ${rule.pattern}`,
    );
  }
});

test("every child rule is an ordinary-user rule", () => {
  for (const rule of CHILD_CATALOGUE_ALLOWED) {
    assert.ok(USER_ALLOWED.includes(rule), `${rule.method} ${rule.pattern} is not in USER_ALLOWED`);
  }
  assert.equal(CHILD_ALLOWED.length, CHILD_ALLOWED_PATHS.length);
  assert.equal(CHILD_CATALOGUE_ALLOWED.length, CHILD_ALLOWED.length + CHILD_CATALOGUE_EXTRA.length);
});

test("every ordinary-user rule is either open to a child or named in the refused table", () => {
  const named = [...CHILD_ALLOWED_PATHS, ...CHILD_CATALOGUE_EXTRA, ...CHILD_REFUSED];
  const unclassified = USER_ALLOWED
    .filter((rule) => !named.some(([method, path]) => rule.method === method && rule.pattern.test(path)))
    .map((rule) => `${rule.method} ${rule.pattern}`);
  assert.deepEqual(unclassified, []);
});

test("a child is refused every route in the policy's refused table while an ordinary account passes", () => {
  for (const [method, path] of CHILD_REFUSED) {
    const refused = invoke(method, path, { role: "user", child: true, catalogue: true });
    assert.ok(refused instanceof ForbiddenError, `${method} ${path}`);
    assert.equal(refused.status, 403, `${method} ${path}`);
    assert.equal(refused.messageKey, "err.notAllowed", `${method} ${path}`);
    assert.equal(invoke(method, path, { role: "user" }), undefined, `${method} ${path}`);
  }
});

test("an administrator is never checked against the child list", () => {
  assert.equal(invoke("GET", "/downloads", { role: "admin", child: true }), undefined);
});

test("an ordinary user reaches the allowed paths and is refused the rest", () => {
  for (const [method, path] of ALLOWED) assert.equal(invoke(method, path, { role: "user" }), undefined, `${method} ${path}`);
  for (const [method, path] of REFUSED) {
    const error = invoke(method, path, { role: "user" });
    assert.ok(error instanceof ForbiddenError, `${method} ${path}`);
    assert.equal(error.status, 403, `${method} ${path}`);
    assert.equal(error.messageKey, "err.notAllowed", `${method} ${path}`);
  }
});

test("an ordinary account cannot set another account's PIN", () => {
  assert.equal(isUserAllowed("PATCH", "/users/usr_12345678/pin"), false);
});

/** The property the allow-list exists for: a route nobody has classified yet closes. */
test("a path nobody has classified is refused for an ordinary user", () => {
  const error = invoke("POST", "/something-new", { role: "user" });
  assert.ok(error instanceof ForbiddenError);
  assert.equal(error.status, 403);
  assert.equal(error.messageKey, "err.notAllowed");
});

test("the search everywhere routes match exact parameter counts only", () => {
  assert.equal(isUserAllowed("GET", "/search/preferences"), true);
  assert.equal(isUserAllowed("PATCH", "/search/preferences"), true, "the existing preference write stays");
  assert.equal(isUserAllowed("GET", "/search/state"), true);
  assert.equal(isUserAllowed("POST", "/search/history"), true);
  assert.equal(isUserAllowed("GET", "/search/everywhere/x/y/z"), false);
  assert.equal(isUserAllowed("POST", "/search/everywhere/x/y/z"), false);
  assert.equal(isUserAllowed("POST", "/search/everywhere/x/poll/extra"), false);
  assert.equal(isUserAllowed("GET", "/search/everywhere/x/members/y/extra"), false);
  assert.equal(isUserAllowed("POST", "/search/catalog/x/poll/extra"), false);
  assert.equal(isUserAllowed("POST", "/search/catalog/x/page/extra"), false);
  assert.equal(isUserAllowed("DELETE", "/search/catalog/x/extra"), false);
});

test("an open path, an internal read and a request with no role pass through", () => {
  assert.equal(invoke("GET", "/status", { isOpen: true }), undefined);
  assert.equal(invoke("POST", "/auth/login", { isOpen: true }), undefined);
  assert.equal(invoke("GET", "/media/abc", { isInternal: true }), undefined);
  assert.equal(invoke("POST", "/addons"), undefined, "the auth gate ahead has already answered");
});

const invokePasswordChange = (method: string, path: string, opts?: { mustChange?: boolean; isOpen?: boolean; isInternal?: boolean }) => {
  let passed: unknown = "not-called";
  passwordChangeMiddleware({
    isOpen: () => Boolean(opts?.isOpen),
    isInternal: () => Boolean(opts?.isInternal),
    mustChange: () => opts?.mustChange,
  })({ method, path } as Request, {} as Response, ((error?: unknown) => { passed = error; }) as () => void);
  return passed;
};

const MUST_CHANGE_PATHS: Array<[string, string]> = [["GET", "/auth/me"], ["PATCH", "/auth/password"], ["POST", "/auth/logout"]];

test("an account that must change its password reaches the account endpoints and nothing else", () => {
  for (const [method, path] of MUST_CHANGE_PATHS) {
    assert.equal(isMustChangePathAllowed(method, path), true, `${method} ${path}`);
    assert.equal(invokePasswordChange(method, path, { mustChange: true }), undefined, `${method} ${path}`);
  }
  // Paths the role gate lets an ordinary user reach are refused here: the two gates answer
  // different questions, and a password somebody else chose closes browsing and downloading.
  const otherPaths = ALLOWED.filter(([method, path]) => !MUST_CHANGE_PATHS.some(([m, p]) => m === method && p === path));
  for (const [method, path] of otherPaths) assert.equal(isMustChangePathAllowed(method, path), false, `${method} ${path}`);
  assert.equal(MUST_CHANGE_ALLOWED.length, MUST_CHANGE_PATHS.length);
  const error = invokePasswordChange("GET", "/library", { mustChange: true });
  assert.ok(error instanceof AppError, "a third endpoint is refused");
  assert.equal(error.status, 403);
  assert.equal(error.messageKey, "err.mustChangePassword");
  assert.equal(error.message, "Change your password before continuing.");
});

test("the password-change gate passes an account that owes nothing, an open path and an internal read", () => {
  assert.equal(invokePasswordChange("GET", "/library"), undefined, "nothing is owed");
  assert.equal(invokePasswordChange("GET", "/library", { mustChange: false }), undefined);
  assert.equal(invokePasswordChange("GET", "/library", { mustChange: true, isOpen: true }), undefined);
  assert.equal(invokePasswordChange("GET", "/media/abc", { mustChange: true, isInternal: true }), undefined);
});

const invokeTwoFactorSetup = (method: string, path: string, opts?: {
  required?: boolean;
  isOpen?: boolean;
  isInternal?: boolean;
}) => {
  let passed: unknown = "not-called";
  twoFactorSetupMiddleware({
    isOpen: () => Boolean(opts?.isOpen),
    isInternal: () => Boolean(opts?.isInternal),
    required: () => opts?.required,
  })({ method, path } as Request, {} as Response, ((error?: unknown) => { passed = error; }) as () => void);
  return passed;
};

test("the two-factor setup gate reaches only the account and enrolment endpoints", () => {
  const allowed: Array<[string, string]> = [
    ["GET", "/auth/me"], ["POST", "/auth/logout"], ["PATCH", "/auth/password"],
    ["GET", "/auth/two-factor"], ["POST", "/auth/two-factor/setup"], ["POST", "/auth/two-factor/enable"],
  ];
  for (const [method, path] of allowed) assert.equal(invokeTwoFactorSetup(method, path, { required: true }), undefined);
  assert.equal(TWO_FACTOR_SETUP_ALLOWED.length, allowed.length);
  const refused = invokeTwoFactorSetup("GET", "/users", { required: true });
  assert.ok(refused instanceof AppError);
  assert.equal(refused.status, 403);
  assert.equal(refused.messageKey, "err.twoFactorSetupRequired");
  assert.equal(invokeTwoFactorSetup("GET", "/users"), undefined);
  assert.equal(invokeTwoFactorSetup("GET", "/users", { required: true, isOpen: true }), undefined);
  assert.equal(invokeTwoFactorSetup("GET", "/users", { required: true, isInternal: true }), undefined);
  assert.equal(OPEN_PATHS.has("/auth/login/code"), true);
});

test("the role gate and the restricted gate are independent", (t) => {
  const previous = process.env.RESTRICTED_MODE;
  t.after(() => {
    if (previous === undefined) delete process.env.RESTRICTED_MODE;
    else process.env.RESTRICTED_MODE = previous;
  });

  /** Both gates in the order index.ts mounts them. `POST /addons` is outside USER_ALLOWED
   *  and is also not an allowed mutation, so only an administrator ever reaches the second. */
  const run = (role: Role | undefined) => {
    let result: unknown = "not-called";
    const request = { method: "POST", path: "/addons" } as Request;
    roleMiddleware({
      isOpen: () => false, isInternal: () => false, roleOf: () => role, childOf: () => undefined,
    })(request, {} as Response, (error?: unknown) => {
      if (error !== undefined) { result = error; return; }
      restrictedMiddleware({ isOpen: () => false, isInternal: () => false })(request, {} as Response, (denied?: unknown) => { result = denied; });
    });
    return result;
  };

  delete process.env.RESTRICTED_MODE;
  assert.equal(run("admin"), undefined, "an administrator is not stopped by the role gate");
  process.env.RESTRICTED_MODE = "1";
  assert.ok(run("admin") instanceof RestrictedError, "and is still stopped by the restricted gate");
  assert.ok(run("user") instanceof ForbiddenError, "an ordinary user is stopped by the role gate");
});

test("the write-time role check refuses every way an actor can have gone stale", () => {
  const ada = { id: "usr_00000001", role: "admin" as Role, secret: "ada-secret" };
  const users = [ada, { id: "usr_00000002", role: "user" as Role, secret: "bob-secret" }];

  assert.equal(assertStillAdmin(users, ada), undefined, "an administrator who is still one passes");

  // Every one of these is a state the request could have entered while it was awaiting, and
  // each has to answer 403 rather than throw its way to a 500.
  assert.throws(() => assertStillAdmin(users, undefined), ForbiddenError,
    "a request that reaches the write with nobody to speak for it");
  assert.throws(() => assertStillAdmin(users, { id: "usr_00000009", secret: "gone" }), ForbiddenError,
    "an account deleted while the request waited");
  assert.throws(() => assertStillAdmin(users, { id: ada.id, secret: "an-older-secret" }), ForbiddenError,
    "a password change or a sign-out everywhere rotated the secret");
  assert.throws(() => assertStillAdmin([{ ...ada, role: "user" }], ada), ForbiddenError, "a demotion");
  assert.throws(() => assertStillAdmin([{ ...ada, disabled: true }], ada), ForbiddenError, "the account switched off");
});

/** Every route the server registers must be classified: reachable by an ordinary account
 *  through USER_ALLOWED, or named below as administrator-only. A new route that is neither
 *  fails here, so the decision is made in the pull request that adds it rather than by a
 *  non-admin account meeting a 403 in production. Paths are as registered, without `/api`. */
const ADMIN_ONLY = new Set([
  // Answered before the role gate (OPEN_PATHS), so the allowlist never sees them.
  "POST /auth/setup",
  "POST /auth/login/code",
  "GET /status",
  // Addons, accounts, servers, logs and statistics.
  "POST /addons", "PATCH /addons/:key", "DELETE /addons/:key", "POST /addons/:key/move",
  "POST /addons/:key/refresh", "POST /addons/refresh", "GET /addons/:key/export",
  "GET /admin/source-profiles", "POST /admin/source-profiles", "PATCH /admin/source-profiles/:id",
  "DELETE /admin/source-profiles/:id", "POST /admin/source-profiles/:id/duplicate",
  "GET /users", "POST /users", "PATCH /users/:id", "DELETE /users/:id", "PATCH /users/:id/password",
  "PATCH /users/:id/pin", "DELETE /users/:id/two-factor", "DELETE /users/:id/trackers/:provider",
  "GET /users/:id/devices", "POST /users/:id/devices/:deviceId/update-request", "PATCH /users/:id/devices/:deviceId",
  "DELETE /users/:id/devices/:deviceId", "POST /users/:id/sign-out",
  "GET /users/two-factor-requirement", "PUT /users/two-factor-requirement",
  "PATCH /users/:id/avatar",
  "GET /roles", "POST /roles", "PATCH /roles/:id", "DELETE /roles/:id",
  "PUT /libraries/:id/roles/:userId", "PUT /remote-libraries/:id/roles/:userId",
  "PUT /users/:id/avatar/image",
  "GET /logs", "DELETE /logs", "GET /client-logs", "GET /client-logs/:id", "DELETE /client-logs/:id",
  "GET /diagnostics", "GET /stats", "GET /stats/activity", "GET /stats/streams",
  "GET /security/sign-ins", "GET /security/sign-ins/summary",
  "GET /security/rules", "GET /security/locks",
  "POST /security/bans", "DELETE /security/bans/:id",
  "POST /security/exceptions", "DELETE /security/exceptions/:id",
  "DELETE /security/locks/:userId",
  "GET /settings/export", "POST /settings/export", "POST /settings/import", "POST /settings/import/preview",
  "GET /backups", "PATCH /backups", "POST /backups",
  "POST /backups/:name/check", "POST /backups/:name/restore", "POST /backups/:name/download",
  "GET /backups/files/:ticket", "POST /backups/upload",
  "GET /notifications/admin", "PATCH /notifications/admin",
  // Libraries and their curation.
  "POST /libraries", "PATCH /libraries/:id", "DELETE /libraries/:id", "GET /libraries/:id/split-plan",
  "POST /libraries/:id/reroot",
  "GET /libraries/browse", "POST /libraries/preview",
  "GET /libraries/grants", "POST /libraries/grants", "DELETE /libraries/grants",
  "GET /library/scan", "POST /library/scan", "POST /library/scan/stop",
  "DELETE /downloads", "POST /downloads/:id/move", "POST /downloads/reorder",
  // Media-server administration.
  "GET /media-servers", "POST /media-servers", "PATCH /media-servers/:id", "DELETE /media-servers/:id",
  "GET /media-servers/:id/changes", "GET /media-servers/:id/libraries", "POST /media-servers/:id/libraries",
  "POST /media-servers/:id/reauthenticate", "GET /media-servers/export", "POST /media-servers/import",
  "GET /media-servers/libraries", "POST /media-servers/plex/pins",
  "GET /media-servers/plex/pins/:handle", "PATCH /remote-libraries/:id", "DELETE /remote-libraries/:id",
  "PUT /remote-libraries/:id/folder-link",
]);

/** A concrete value for a route parameter whose rule accepts only some values. */
const SAMPLE_PARAMS: Record<string, string> = { imageType: "Primary", resource: "catalogs", season: "1", tmdbId: "138", type: "movie", userId: "usr_0000000a" };

const registeredRoutes = async (): Promise<string[]> => {
  const root = path.dirname(fileURLToPath(import.meta.url));
  const files = (await readdir(root, { recursive: true }))
    .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"));
  const routes = new Set<string>();
  for (const file of files) {
    const source = await readFile(path.join(root, file), "utf8");
    // One call may register several paths, given as an array.
    for (const [, method, paths] of source.matchAll(/\bapp\.(get|post|put|patch|delete)\(\s*("[^"]*"|\[[^\]]*\])/g)) {
      for (const [, route] of paths.matchAll(/"\/api(\/[^"]*)"/g)) routes.add(`${method.toUpperCase()} ${route}`);
    }
  }
  return [...routes].sort();
};

test("every registered route is either open to ordinary accounts or named administrator-only", async () => {
  const routes = await registeredRoutes();
  // A broken scan would pass vacuously; the server registers well over a hundred routes.
  assert.ok(routes.length > 150, `only ${routes.length} routes found`);
  const unclassified = routes.filter((route) => {
    if (ADMIN_ONLY.has(route)) return false;
    const [method, pattern] = route.split(" ");
    const sample = pattern.replace(/:([A-Za-z]+)/g, (_, name: string) => SAMPLE_PARAMS[name] ?? "x");
    return !isUserAllowed(method, sample);
  });
  assert.deepEqual(unclassified, [],
    "Add each route to USER_ALLOWED (with a viewer-scoped handler) or to ADMIN_ONLY in roles.test.ts");
  // The list stays honest: no stale entry, and nothing listed that users can in fact reach.
  for (const route of ADMIN_ONLY) {
    assert.ok(routes.includes(route), `${route} is no longer registered`);
    const [method, pattern] = route.split(" ");
    assert.ok(!isUserAllowed(method, pattern.replace(/:([A-Za-z]+)/g, "x")), `${route} is listed as admin-only but users reach it`);
  }
});
