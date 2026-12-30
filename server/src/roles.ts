import type { Request, RequestHandler } from "express";
import { AppError } from "./errors.js";
import type { Role } from "./users.js";

export class ForbiddenError extends AppError {
  constructor() { super("This account may not do that.", "err.notAllowed", 403); }
}

type Rule = { method: string; pattern: RegExp };
const match = (rules: Rule[], method: string, path: string) =>
  rules.some((rule) => rule.method === method.toUpperCase() && rule.pattern.test(path));

export const OPEN_PATHS: ReadonlySet<string> = new Set([
  "/status", "/auth/login", "/auth/login/code", "/auth/me", "/auth/setup", "/auth/pair/start", "/auth/pair/poll", "/auth/pair/cancel",
]);

export const DEVICE_PATHS: Rule[] = [
  { method: "GET", pattern: /^\/profiles$/ },
  { method: "POST", pattern: /^\/profiles\/switch$/ },
  { method: "POST", pattern: /^\/profiles\/forget$/ },
  { method: "POST", pattern: /^\/auth\/logout$/ },
];

/** What an ordinary user may reach. Anything not here is administrator-only:
 *  a route added later is refused until somebody decides otherwise, which is
 *  the safe direction for a gate whose failure mode is disclosure.
 *  Paths are Express-stripped of the `/api` mount, matching `restricted.ts`. */
export const USER_ALLOWED: Rule[] = [
  // Their own account and session.
  { method: "GET", pattern: /^\/auth\/me$/ },
  { method: "POST", pattern: /^\/auth\/login$/ },
  { method: "POST", pattern: /^\/auth\/logout$/ },
  { method: "POST", pattern: /^\/auth\/device$/ },
  { method: "PATCH", pattern: /^\/auth\/password$/ },
  { method: "PATCH", pattern: /^\/auth\/pin$/ },
  { method: "PATCH", pattern: /^\/auth\/unlock$/ },
  { method: "GET", pattern: /^\/auth\/two-factor$/ },
  { method: "POST", pattern: /^\/auth\/two-factor\/setup$/ },
  { method: "POST", pattern: /^\/auth\/two-factor\/enable$/ },
  { method: "POST", pattern: /^\/auth\/two-factor\/apps\/setup$/ },
  { method: "POST", pattern: /^\/auth\/two-factor\/apps$/ },
  { method: "DELETE", pattern: /^\/auth\/two-factor\/apps\/[^/]+$/ },
  { method: "POST", pattern: /^\/auth\/two-factor\/recovery-codes$/ },
  { method: "DELETE", pattern: /^\/auth\/two-factor$/ },
  { method: "GET", pattern: /^\/auth\/desktop-recovery-key$/ },
  { method: "POST", pattern: /^\/auth\/desktop-recovery-key$/ },
  // Their own signed-in devices; the handler refuses a child.
  { method: "GET", pattern: /^\/auth\/devices$/ },
  { method: "PUT", pattern: /^\/auth\/devices\/current\/tv-update$/ },
  { method: "POST", pattern: /^\/auth\/devices\/[^/]+\/update-request$/ },
  { method: "PATCH", pattern: /^\/auth\/devices\/[^/]+$/ },
  { method: "DELETE", pattern: /^\/auth\/devices\/[^/]+$/ },
  { method: "POST", pattern: /^\/auth\/devices\/sign-out-others$/ },
  // A television of their own account, played on and controlled from another of its devices.
  { method: "GET", pattern: /^\/live$/ },
  { method: "GET", pattern: /^\/live\/targets$/ },
  { method: "POST", pattern: /^\/live\/targets\/[^/]+\/(play|command|join)$/ },
  { method: "GET", pattern: /^\/live\/clock$/ },
  { method: "PUT", pattern: /^\/live\/receiver\/state$/ },
  { method: "POST", pattern: /^\/live\/receiver\/reply$/ },
  // Watching together; the handler checks the title for each account and who may do what.
  { method: "GET", pattern: /^\/parties$/ },
  { method: "POST", pattern: /^\/parties$/ },
  { method: "POST", pattern: /^\/parties\/(inspect|join)$/ },
  { method: "PATCH", pattern: /^\/parties\/[^/]+$/ },
  { method: "POST", pattern: /^\/parties\/[^/]+\/(code|command)$/ },
  { method: "PUT", pattern: /^\/parties\/[^/]+\/member$/ },
  { method: "DELETE", pattern: /^\/parties\/[^/]+\/member$/ },
  // Their own picture, and the pictures of the profiles they may switch to (the handler decides).
  { method: "PATCH", pattern: /^\/auth\/avatar$/ },
  { method: "PUT", pattern: /^\/auth\/avatar\/image$/ },
  { method: "GET", pattern: /^\/avatar\/presets$/ },
  { method: "GET", pattern: /^\/avatar\/usr_[0-9a-f]{8}$/ },
  { method: "GET", pattern: /^\/profiles$/ },
  { method: "POST", pattern: /^\/profiles\/switch$/ },
  { method: "POST", pattern: /^\/profiles\/forget$/ },
  { method: "POST", pattern: /^\/auth\/pair\/start$/ },
  { method: "POST", pattern: /^\/auth\/pair\/poll$/ },
  { method: "POST", pattern: /^\/auth\/pair\/cancel$/ },
  { method: "POST", pattern: /^\/auth\/pair\/inspect$/ },
  { method: "POST", pattern: /^\/auth\/pair\/approve$/ },
  { method: "POST", pattern: /^\/auth\/pair\/deny$/ },
  // Their own rows: watchlist, progress, favourites and resume.
  { method: "GET", pattern: /^\/watchlist$/ },
  { method: "POST", pattern: /^\/watchlist$/ },
  { method: "POST", pattern: /^\/watchlist\/offline$/ },
  { method: "GET", pattern: /^\/progress$/ },
  { method: "GET", pattern: /^\/progress\/[^/]+$/ },
  { method: "POST", pattern: /^\/progress$/ },
  { method: "POST", pattern: /^\/progress\/batch$/ },
  { method: "POST", pattern: /^\/watched\/batch$/ },
  { method: "POST", pattern: /^\/progress\/offline$/ },
  { method: "POST", pattern: /^\/progress\/forget$/ },
  { method: "DELETE", pattern: /^\/progress$/ },
  { method: "DELETE", pattern: /^\/progress\/[^/]+$/ },
  { method: "GET", pattern: /^\/watched\/title\/[^/]+\/[^/]+$/ },
  { method: "POST", pattern: /^\/watched$/ },
  { method: "GET", pattern: /^\/title-status\/(movie|series)\/[^/]+$/ },
  { method: "PUT", pattern: /^\/title-status\/(movie|series)\/[^/]+$/ },
  { method: "GET", pattern: /^\/title-rating\/(movie|series)\/[^/]+$/ },
  { method: "PUT", pattern: /^\/title-rating\/(movie|series)\/[^/]+$/ },
  { method: "GET", pattern: /^\/library\/favorites$/ },
  { method: "GET", pattern: /^\/favorites$/ },
  { method: "GET", pattern: /^\/resume$/ },
  { method: "GET", pattern: /^\/library\/resume$/ },
  { method: "POST", pattern: /^\/library\/favorite$/ },
  { method: "GET", pattern: /^\/views$/ },
  { method: "PATCH", pattern: /^\/views$/ },
  { method: "GET", pattern: /^\/search\/state$/ },
  { method: "GET", pattern: /^\/search\/preferences$/ },
  { method: "PATCH", pattern: /^\/search\/preferences$/ },
  { method: "POST", pattern: /^\/search\/history$/ },
  { method: "POST", pattern: /^\/search\/history\/forget$/ },
  { method: "DELETE", pattern: /^\/search\/history$/ },
  { method: "POST", pattern: /^\/search\/everywhere$/ },
  { method: "POST", pattern: /^\/search\/everywhere\/[^/]+\/poll$/ },
  { method: "POST", pattern: /^\/search\/everywhere\/[^/]+\/page$/ },
  { method: "POST", pattern: /^\/search\/everywhere\/[^/]+\/sources\/[^/]+\/retry$/ },
  { method: "GET", pattern: /^\/search\/everywhere\/[^/]+\/members\/[^/]+$/ },
  { method: "DELETE", pattern: /^\/search\/everywhere\/[^/]+$/ },
  { method: "POST", pattern: /^\/search\/catalog$/ },
  { method: "POST", pattern: /^\/search\/catalog\/[^/]+\/poll$/ },
  { method: "POST", pattern: /^\/search\/catalog\/[^/]+\/page$/ },
  { method: "DELETE", pattern: /^\/search\/catalog\/[^/]+$/ },
  // The series they follow, and the new episodes those turn up.
  { method: "GET", pattern: /^\/follows$/ },
  { method: "POST", pattern: /^\/follows$/ },
  { method: "GET", pattern: /^\/follows\/defaults$/ },
  { method: "PUT", pattern: /^\/follows\/defaults$/ },
  // The source profiles this account may choose; the answer is already projected to its own addons.
  { method: "GET", pattern: /^\/source-profiles$/ },
  { method: "GET", pattern: /^\/follows\/calendar$/ },
  { method: "GET", pattern: /^\/follows\/calendar-feed$/ },
  { method: "POST", pattern: /^\/follows\/calendar-feed$/ },
  { method: "DELETE", pattern: /^\/follows\/calendar-feed$/ },
  { method: "GET", pattern: /^\/follows\/activity$/ },
  { method: "GET", pattern: /^\/follows\/new-episodes$/ },
  { method: "GET", pattern: /^\/follows\/by-meta\/[^/]+\/[^/]+$/ },
  { method: "PATCH", pattern: /^\/follows\/[^/]+$/ },
  { method: "DELETE", pattern: /^\/follows\/[^/]+$/ },
  { method: "POST", pattern: /^\/follows\/[^/]+\/check$/ },
  { method: "GET", pattern: /^\/follows\/[^/]+\/episodes$/ },
  { method: "GET", pattern: /^\/follows\/[^/]+\/preview$/ },
  { method: "POST", pattern: /^\/follows\/[^/]+\/episodes\/[^/]+\/(skip|retry)$/ },
  // Their own lists and those shared with them.
  { method: "GET", pattern: /^\/lists$/ },
  { method: "POST", pattern: /^\/lists$/ },
  { method: "GET", pattern: /^\/lists\/containing$/ },
  { method: "GET", pattern: /^\/mdblist\/lists\/search$/ },
  { method: "GET", pattern: /^\/mdblist\/lists\/resolve$/ },
  { method: "POST", pattern: /^\/lists\/import$/ },
  { method: "POST", pattern: /^\/lists\/[^/]+\/sync$/ },
  { method: "GET", pattern: /^\/lists\/[^/]+$/ },
  { method: "PATCH", pattern: /^\/lists\/[^/]+$/ },
  { method: "DELETE", pattern: /^\/lists\/[^/]+$/ },
  { method: "POST", pattern: /^\/lists\/[^/]+\/items$/ },
  { method: "POST", pattern: /^\/lists\/[^/]+\/offline$/ },
  { method: "DELETE", pattern: /^\/lists\/[^/]+\/items\/[^/]+\/[^/]+$/ },
  { method: "PUT", pattern: /^\/lists\/[^/]+\/order$/ },
  { method: "PUT", pattern: /^\/lists\/[^/]+\/pin$/ },
  { method: "GET", pattern: /^\/share-targets$/ },
  // The account's own notification preferences and destinations.
  { method: "GET", pattern: /^\/notifications\/settings$/ },
  { method: "PATCH", pattern: /^\/notifications\/settings$/ },
  { method: "POST", pattern: /^\/notifications\/ntfy$/ },
  { method: "POST", pattern: /^\/notifications\/push$/ },
  { method: "DELETE", pattern: /^\/notifications\/push$/ },
  { method: "POST", pattern: /^\/notifications\/pending$/ },
  { method: "PATCH", pattern: /^\/notifications\/destinations\/[^/]+$/ },
  { method: "DELETE", pattern: /^\/notifications\/destinations\/[^/]+$/ },
  { method: "POST", pattern: /^\/notifications\/destinations\/[^/]+\/test$/ },
  // The account's own tracker links and device-code sign-in.
  { method: "GET", pattern: /^\/trackers$/ },
  { method: "POST", pattern: /^\/trackers\/trakt\/connect$/ },
  { method: "GET", pattern: /^\/trackers\/trakt\/connect$/ },
  { method: "DELETE", pattern: /^\/trackers\/trakt\/connect$/ },
  { method: "POST", pattern: /^\/trackers\/trakt\/sync$/ },
  { method: "DELETE", pattern: /^\/trackers\/trakt$/ },
  // Browsing and playing.
  { method: "GET", pattern: /^\/library$/ },
  { method: "GET", pattern: /^\/library\/browse$/ },
  { method: "GET", pattern: /^\/library\/mosaic$/ },
  { method: "GET", pattern: /^\/library\/gallery$/ },
  // The handler scopes the answer to the viewer.
  { method: "GET", pattern: /^\/library\/identity$/ },
  { method: "GET", pattern: /^\/library\/folders$/ },
  // Changing a library. The gate only opens the door: each handler asks for the right in the
  // library that owns the path, see library-rights.ts. Never on the child list.
  { method: "DELETE", pattern: /^\/library\/item$/ },
  { method: "POST", pattern: /^\/library\/(folder|rename|rename-plan|move|match)$/ },
  { method: "GET", pattern: /^\/library\/(search|suggestions|ops)$/ },
  { method: "DELETE", pattern: /^\/library\/suggestion$/ },
  { method: "POST", pattern: /^\/library\/ops$/ },
  { method: "DELETE", pattern: /^\/library\/ops\/[^/]+$/ },
  { method: "GET", pattern: /^\/library\/thumb$/ },
  { method: "GET", pattern: /^\/library\/next\/[^/]+$/ },
  { method: "GET", pattern: /^\/library\/previous\/[^/]+$/ },
  { method: "POST", pattern: /^\/library\/source$/ },
  { method: "GET", pattern: /^\/libraries$/ },
  // Remote media-server metadata an account was granted. Read-only and GET-only: every
  // administration path under /media-servers stays administrator-only by absence.
  { method: "GET", pattern: /^\/remote-libraries$/ },
  { method: "GET", pattern: /^\/remote-libraries\/personal$/ },
  { method: "GET", pattern: /^\/remote-libraries\/[^/]+\/items$/ },
  { method: "GET", pattern: /^\/remote-libraries\/[^/]+\/browse$/ },
  { method: "GET", pattern: /^\/remote-libraries\/[^/]+\/preview$/ },
  { method: "GET", pattern: /^\/remote-libraries\/[^/]+\/mosaic$/ },
  { method: "GET", pattern: /^\/remote-libraries\/[^/]+\/items\/[^/]+\/episodes$/ },
  { method: "GET", pattern: /^\/remote-libraries\/[^/]+\/items\/[^/]+$/ },
  { method: "GET", pattern: /^\/remote-libraries\/[^/]+\/items\/[^/]+\/sources$/ },
  { method: "GET", pattern: /^\/remote-libraries\/[^/]+\/artwork\/(Primary|Backdrop|Thumb)$/ },
  { method: "GET", pattern: /^\/remote-libraries\/[^/]+\/items\/[^/]+\/artwork\/(Primary|Backdrop|Thumb)$/ },
  { method: "GET", pattern: /^\/remote-libraries\/[^/]+\/streams\/[^/]+\/[^/]+$/ },
  { method: "GET", pattern: /^\/remote-libraries\/[^/]+\/items\/[^/]+\/state$/ },
  // The account's own position and favourite for a verified remote item: personal, not management.
  { method: "PATCH", pattern: /^\/remote-libraries\/[^/]+\/items\/[^/]+\/state$/ },
  { method: "POST", pattern: /^\/remote-libraries\/[^/]+\/items\/[^/]+\/playing$/ },
  // Changes of a title on its server. The right in that library decides.
  { method: "POST", pattern: /^\/remote-libraries\/[^/]+\/items\/[^/]+\/(deletion|delete|matches|match|refresh|placement|move|rename)$/ },
  { method: "GET", pattern: /^\/home$/ },
  { method: "GET", pattern: /^\/home\/layout$/ },
  { method: "GET", pattern: /^\/catalogs$/ },
  { method: "GET", pattern: /^\/catalog$/ },
  { method: "GET", pattern: /^\/search$/ },
  { method: "GET", pattern: /^\/searchable$/ },
  { method: "GET", pattern: /^\/meta\/[^/]+\/[^/]+$/ },
  { method: "GET", pattern: /^\/meta\/[^/]+\/[^/]+\/extras$/ },
  { method: "GET", pattern: /^\/meta\/series\/[^/]+\/seasons\/\d+\/ratings$/ },
  { method: "GET", pattern: /^\/meta\/[^/]+\/[^/]+\/film-series$/ },
  { method: "GET", pattern: /^\/person\/search$/ },
  { method: "GET", pattern: /^\/person\/\d+$/ },
  { method: "GET", pattern: /^\/person\/title\/(?:movie|series)\/\d+$/ },
  { method: "GET", pattern: /^\/links\/[^/]+\/[^/]+$/ },
  { method: "GET", pattern: /^\/trailer\/[^/]+\/[^/]+$/ },
  // Public intro timings for the player, keyed by catalogue id: nothing of any account.
  { method: "GET", pattern: /^\/intro-segments$/ },
  { method: "GET", pattern: /^\/library\/links$/ },
  { method: "GET", pattern: /^\/library\/trailer$/ },
  { method: "GET", pattern: /^\/library\/title$/ },
  { method: "GET", pattern: /^\/image\/[^/]+$/ },
  { method: "GET", pattern: /^\/stream-sources\/[^/]+\/[^/]+$/ },
  { method: "GET", pattern: /^\/streams\/[^/]+\/[^/]+$/ },
  { method: "GET", pattern: /^\/local-streams\/[^/]+\/[^/]+$/ },
  { method: "GET", pattern: /^\/subtitles\/[^/]+\/[^/]+$/ },
  { method: "GET", pattern: /^\/subtitle\/[^/]+$/ },
  { method: "GET", pattern: /^\/addons$/ },
  { method: "GET", pattern: /^\/addons\/orders$/ },
  { method: "PUT", pattern: /^\/addons\/order$/ },
  { method: "PUT", pattern: /^\/addons\/orders\/(?:catalogs|search)$/ },
  { method: "GET", pattern: /^\/languages$/ },
  { method: "GET", pattern: /^\/settings$/ },
  { method: "GET", pattern: /^\/tv-addon\/installation$/ },
  { method: "POST", pattern: /^\/tv-addon\/installation$/ },
  { method: "DELETE", pattern: /^\/tv-addon\/installation$/ },
  { method: "POST", pattern: /^\/tv-addon\/installation\/reveal$/ },
  { method: "POST", pattern: /^\/inspect$/ },
  { method: "GET", pattern: /^\/network$/ },
  { method: "POST", pattern: /^\/playback$/ },
  { method: "GET", pattern: /^\/playback\/[^/]+\/status$/ },
  { method: "POST", pattern: /^\/playback\/[^/]+\/(ping|seek|escalate|track)$/ },
  { method: "POST", pattern: /^\/playback\/[^/]+\/(subtitle-sync|understood)$/ },
  { method: "POST", pattern: /^\/playback\/[^/]+\/sidecar\/seek$/ },
  { method: "GET", pattern: /^\/playback\/[^/]+\/preview$/ },
  { method: "GET", pattern: /^\/playback\/[^/]+\/sidecar\.vtt$/ },
  { method: "GET", pattern: /^\/playback\/[^/]+\/sidecar\.ass$/ },
  { method: "GET", pattern: /^\/playback\/[^/]+\/font\/\d+$/ },
  { method: "GET", pattern: /^\/playback\/[^/]+\/[^/]+\/[^/]+$/ },
  { method: "DELETE", pattern: /^\/playback\/[^/]+$/ },
  { method: "POST", pattern: /^\/online$/ },
  { method: "GET", pattern: /^\/online\/[^/]+\/(dash\/film\/manifest\.mpd|manifest\.m3u8|playlist\/[^/]+\.m3u8|certificate)$/ },
  { method: "GET", pattern: /^\/online\/[^/]+\/media\/[^/]+\/.+$/ },
  { method: "POST", pattern: /^\/online\/[^/]+\/(license|ping)$/ },
  { method: "DELETE", pattern: /^\/online\/[^/]+$/ },
  { method: "POST", pattern: /^\/shuffle$/ },
  { method: "POST", pattern: /^\/shuffle\/[^/]+\/(next|previous)$/ },
  { method: "DELETE", pattern: /^\/shuffle\/[^/]+$/ },
  { method: "GET", pattern: /^\/media\/[^/]+$/ },
  { method: "GET", pattern: /^\/media\/[^/]+\/u\/[^/]+$/ },
  { method: "POST", pattern: /^\/device-download$/ },
  { method: "POST", pattern: /^\/device-source$/ },
  { method: "GET", pattern: /^\/device-download\/[^/]+$/ },
  { method: "GET", pattern: /^\/device-next\/[^/]+$/ },
  { method: "GET", pattern: /^\/device-list\/[^/]+$/ },
  { method: "GET", pattern: /^\/device-trip$/ },
  { method: "DELETE", pattern: /^\/device-transfers$/ },
  { method: "DELETE", pattern: /^\/device-transfers\/[^/]+$/ },
  { method: "POST", pattern: /^\/client-log$/ },
  // A batch of client lines: the whole bundle belongs to the account that sends it.
  { method: "POST", pattern: /^\/client-log\/bundle$/ },
  // Downloads. Which jobs are theirs is the next task; here only the path passes.
  { method: "GET", pattern: /^\/downloads$/ },
  { method: "POST", pattern: /^\/downloads$/ },
  { method: "POST", pattern: /^\/downloads\/bulk$/ },
  { method: "POST", pattern: /^\/downloads\/bulk\/prepare$/ },
  { method: "POST", pattern: /^\/downloads\/film-series$/ },
  { method: "POST", pattern: /^\/downloads\/actions$/ },
  { method: "POST", pattern: /^\/downloads\/[^/]+\/(pause|resume|retry|now)$/ },
  { method: "DELETE", pattern: /^\/downloads\/[^/]+$/ },
  // Settings: allowed at the path level, guarded per key inside the handler.
  { method: "PATCH", pattern: /^\/settings$/ },
];

const rulesFor = (entries: Array<[string, string]>): Rule[] =>
  entries.map(([method, path]) => {
    const rule = USER_ALLOWED.find((candidate) => candidate.method === method && candidate.pattern.test(path));
    if (!rule) throw new Error(`No user rule for ${method} ${path}`);
    return rule;
  });

export const CHILD_ALLOWED: Rule[] = rulesFor([
  ["GET", "/auth/me"],
  ["POST", "/auth/login"],
  ["POST", "/auth/logout"],
  ["GET", "/profiles"],
  ["POST", "/profiles/switch"],
  ["POST", "/profiles/forget"],
  ["POST", "/notifications/pending"],
  // A child picks a picture from the set; uploading its own stays refused.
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
  ["GET", "/library/mosaic"],
  ["GET", "/library/gallery"],
  ["GET", "/library/identity"],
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
  // Its own account's television; what may be sent there is what the account may open.
  ["GET", "/live"],
  ["GET", "/live/targets"],
  ["POST", "/live/targets/abc/play"],
  ["POST", "/live/targets/abc/command"],
  ["PUT", "/live/receiver/state"],
  ["POST", "/live/receiver/reply"],
  ["POST", "/live/targets/abc/join"],
  ["GET", "/live/clock"],
  // A child joins a party for a title it could open itself; starting, inviting and changing one
  // stay with adults.
  ["GET", "/parties"],
  ["POST", "/parties/inspect"],
  ["POST", "/parties/join"],
  ["PUT", "/parties/abc/member"],
  ["DELETE", "/parties/abc/member"],
  // Read only: both clients read these on the way in, and the player takes its languages
  // from them. Changing either stays refused.
  ["GET", "/settings"],
  ["GET", "/languages"],
]);

export const CHILD_CATALOGUE_ALLOWED: Rule[] = [
  ...CHILD_ALLOWED,
  ...rulesFor([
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
    // An online source comes from an addon only, so it goes with the catalogue.
    ["POST", "/online"],
    ["GET", "/online/abc/dash/film/manifest.mpd"],
    ["GET", "/online/abc/manifest.m3u8"],
    ["GET", "/online/abc/playlist/0.m3u8"],
    ["GET", "/online/abc/certificate"],
    ["GET", "/online/abc/media/0/r0/1"],
    ["POST", "/online/abc/license"],
    ["POST", "/online/abc/ping"],
    ["DELETE", "/online/abc"],
    // The star on a catalogue title: the account's own rows, and nothing without the catalogue.
    ["GET", "/watchlist"],
    ["POST", "/watchlist"],
    // Read only and already projected to the account's own addons: the player orders addon
    // sources by it.
    ["GET", "/source-profiles"],
    // Following a series reads its episodes from the addons, so it goes with the catalogue.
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
  ]),
];

export const isUserAllowed = (method: string, path: string) => match(USER_ALLOWED, method, path);
export const isDeviceAllowed = (method: string, path: string) => match(DEVICE_PATHS, method, path);
export const isChildAllowed = (method: string, path: string, catalogue: boolean) =>
  match(catalogue ? CHILD_CATALOGUE_ALLOWED : CHILD_ALLOWED, method, path);

/** What an account whose password an administrator chose may still reach: the three calls
 *  that let it read its own name, replace that password and sign out. Everything else is
 *  refused, because the password it carries is one two people know. */
export const MUST_CHANGE_ALLOWED: Rule[] = [
  { method: "GET", pattern: /^\/auth\/me$/ },
  { method: "PATCH", pattern: /^\/auth\/password$/ },
  { method: "POST", pattern: /^\/auth\/logout$/ },
];

export const isMustChangePathAllowed = (method: string, path: string) => match(MUST_CHANGE_ALLOWED, method, path);

export const TWO_FACTOR_SETUP_ALLOWED: Rule[] = [
  { method: "GET", pattern: /^\/auth\/me$/ },
  { method: "POST", pattern: /^\/auth\/logout$/ },
  { method: "PATCH", pattern: /^\/auth\/password$/ },
  { method: "GET", pattern: /^\/auth\/two-factor$/ },
  { method: "POST", pattern: /^\/auth\/two-factor\/setup$/ },
  { method: "POST", pattern: /^\/auth\/two-factor\/enable$/ },
];

/** The gate again, at the moment of the write.
 *
 *  The middleware answers once, at the start of the request. An administrator route that
 *  awaits before it writes -- hashing a password, fetching a manifest, probing a folder --
 *  can have that answer go stale inside the request: the account is demoted or switched off
 *  while it waits, and the write still lands on the authority of a role it no longer has.
 *
 *  Called inside the same mutator as the write, where the list cannot move again. The secret
 *  is compared too, so a password change or a sign-out everywhere invalidates it as surely
 *  as a demotion does. The actor is the one the request resolved at its start: reading it
 *  again here would answer nobody in exactly the cases worth catching, and a record compared
 *  against itself proves nothing.
 *
 *  Where it belongs: every administrator-only route that awaits *before* its first side
 *  effect. Routes whose first await is the write itself have no window to close and are left
 *  alone -- moving an addon, deleting one, clearing the log, reordering the queue, and the
 *  account edits, whose checks are all synchronous up to the mutator. A read-only route has
 *  nothing to guard at all.
 *
 *  It deliberately does not cover work that has already touched the disk. A rename, a move
 *  and a library re-root write files first and the state afterwards, and refusing the second
 *  half would leave the state describing a tree that is no longer there. Those finish on the
 *  authority they started with; the gate at the door is what decides whether they start. */
export const assertStillAdmin = (
  users: Array<{ id: string; role: Role; secret: string; disabled?: boolean }>,
  // Nullable on purpose. The caller resolves the actor at the start of the request, and a
  // request that reaches a write with nobody to speak for it is refused rather than trusted --
  // a missing actor must not become a TypeError answered as 500.
  actor: { id: string; secret: string } | undefined,
): void => {
  if (!actor) throw new ForbiddenError();
  const now = users.find((user) => user.id === actor.id);
  if (!now || now.disabled || now.role !== "admin" || now.secret !== actor.secret) throw new ForbiddenError();
};

export const roleMiddleware = (opts: {
  isOpen: (req: Request) => boolean;
  isInternal: (req: Request) => boolean;
  roleOf: (req: Request) => Role | undefined;
  childOf: (req: Request) => { child: boolean; catalogue: boolean } | undefined;
}): RequestHandler =>
  (req, _res, next) => {
    if (opts.isOpen(req) || opts.isInternal(req)) return next();
    if (opts.roleOf(req) !== "user") return next();
    const child = opts.childOf(req);
    if (child?.child ? isChildAllowed(req.method, req.path, child.catalogue) : isUserAllowed(req.method, req.path)) return next();
    next(new ForbiddenError());
  };

/** The gate beside the role gate: a session that still owes a password change reaches only
 *  the account endpoints, whatever its role is. Refused rather than redirected, so a client
 *  that never saw the flag cannot browse or download behind it. */
export const passwordChangeMiddleware = (opts: {
  isOpen: (req: Request) => boolean;
  isInternal: (req: Request) => boolean;
  mustChange: (req: Request) => boolean | undefined;
}): RequestHandler =>
  (req, _res, next) => {
    if (opts.isOpen(req) || opts.isInternal(req)) return next();
    if (!opts.mustChange(req)) return next();
    if (isMustChangePathAllowed(req.method, req.path)) return next();
    next(new AppError("Change your password before continuing.", "err.mustChangePassword", 403));
  };

export const twoFactorSetupMiddleware = (opts: {
  isOpen: (req: Request) => boolean;
  isInternal: (req: Request) => boolean;
  required: (req: Request) => boolean | undefined;
}): RequestHandler =>
  (req, _res, next) => {
    if (opts.isOpen(req) || opts.isInternal(req)) return next();
    if (!opts.required(req)) return next();
    if (match(TWO_FACTOR_SETUP_ALLOWED, req.method, req.path)) return next();
    next(new AppError("Set up two-factor sign-in before continuing.", "err.twoFactorSetupRequired", 403));
  };
