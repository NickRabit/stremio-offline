# Roadmap

A living backlog, not a sprint commitment. Update this file when something ships
or when a new pain shows up in daily use.

The target platform remains a Synology NAS with an Intel Celeron (QuickSync on a
DS220+ or DS920+). Direct play and remux are the common path; a real transcode
needs VAAPI. See [Hardware acceleration](hardware-acceleration.md) for the setup.

## Direction and delivery order

Rechecked against `origin/main` at `324b4d8b9` (0.9.2) and the merged pull
requests on 2026-12-26. The latest release is v0.9.0; 0.9.1 and 0.9.2 are merged
and wait for the next one.

Everything the owner put in order between 2026-11-29 and 2026-12-23 has shipped,
except styled subtitles on Android TV: notifications, following from the
television, collections and lists, the addon for Stremio and Nuvio, watch history,
Trakt, the second languages, remembered accounts, playing on the television and
watching together, and NFO files. On 2026-12-24 and 2026-12-25 the owner added
roles with changes on media servers and a Kodi client; both have shipped as well.
Simkl was declined on 2026-12-19.

### What is left

| State | Item | What remains |
| --- | --- | --- |
| In progress | [iPhone and iPad playback](#playback-on-iphone-ipad-and-apple-tv) | The app has a native offline library and a web player. Since 0.9.76 it can prepare supported MKV files on the device. Since 0.9.79 it syncs offline catalogue stars, list membership and linked resume positions with the app account. Verify [offline use](ios-app-spec.md#how-offline-is-proven) on an iPad and long downloads. A native video surface is proposed. [Guide](ios-app.md). |
| In progress | [One title detail](#one-title-detail) | The own library shows the catalogue's episode data since 0.9.2, titles of Jellyfin, Emby and Plex have a status since 0.9.3, shared watched marks since 0.9.10 and episode ratings since 0.9.12. Matching and deleting in the own-library detail came in 0.9.17, downloading missing episodes in 0.9.18. |
| In progress | [Security assurance](#security-assurance-and-release-supply-chain) | The release path is built and used. The threat model is written and the clients and the release path were attacked against it. Left: the same for the server, a scan of the Kotlin code (waits for CodeQL), signed desktop packages. |
| Waiting | [Styled subtitles on Android TV](#subtitles) | A stable library for our Media3 1.11. Checked on 2026-12-26: 0.6.0 is still a release candidate. |
| Waiting | [Kodi client](#kodi-client) | A try on the Vero 4K+. Then the desktop builds and its tests on GitHub. |
| In progress | Apple TV app | The native player now opens supported MKV files. [Measure long playback](#playback-on-iphone-ipad-and-apple-tv), HDR and frame-rate switching on a real television. Installation without Xcode is still open. [Specification](apple-tv-spec.md). |
| Proposed | [Quality gates](#platform-enforced-quality-gates-and-test-effectiveness), [architecture checks](#architecture-fitness-checks) | Not started. `main` has no required checks and the repository no rulesets. |
| Proposed | Title detail | An unwatched count on series posters, quality chips, and the poster beside the title on Android TV ([specification](title-detail-poster-spec.md)). |
| Proposed | [Home rows](#smarter-home-rows) | Jellyfin, Emby and Plex libraries in filter rows, automatic MDBList rows, a one-tap action for a missing next episode. |
| Proposed | [Subtitles](#subtitles) | Automatic timing for addon and media-server sources; own fonts, outline width and subtitles on trailers. |
| Proposed | Sources and library | A [source filter by description text](#rechecked-on-2026-11-29), a [bulk rename](#library) that swaps names, and the open [media-server follow-ups](#next-media-server-work). |
| Later | Films in a TV box for travelling | After the library in the iPhone, on the same server part. Android TV first, in its memory or on a USB disk. Apple TV only if a trial on a real box shows that the system does not delete the files; until then AirPlay from the phone. [Analysis](ios-app-analysis.md#boxes-that-travel). |
| Later | [Native Mac app](#native-mac-app) | Direction approved on 2026-12-30: a Swift app in place of the Electron one on the Mac, with the server inside and films kept for a trip from a server elsewhere. It waits for direct playback on Apple TV, iPhone and iPad. A trial comes first. [Specification](mac-app-spec.md). |
| Later | [Access and multi-instance](#access-and-multi-instance), [*arr](#external-automation), [desktop](#desktop) | Age filter, locking a device to a child, a home-network address, one instance using another, the *arr bridge, signed packages. |

Much of what shipped since 0.8.0 was tried only in browsers, emulators and
throwaway servers. Still to be tried for real: a television (the sleep timer,
voice search, the two sound switches, a similar version for a lost source), an
iPhone, the Stremio and Nuvio position reports, and changes on a media server that
is in use.

The **Proposed** rows have no order until the owner sets one. They come from the
comparisons under [Ideas from comparable apps](#ideas-from-comparable-apps) and
from this project's own reviews. [Implementation risk](#implementation-risk) says
which items need the strongest model for design and review. The dated engineering
audit later in this file is a historical record, not a description of today's
stores, probes or file counts.

The core product is now broad: following and automatic episode downloads,
Home, enhanced search, and desktop apps for macOS, Windows, and Linux have
shipped. The next work should improve household safety and fit-and-finish,
while keeping data recovery and the existing queue contracts reliable. Keep
desktop clients on the same server contracts; do not create a second downloader,
metadata store, or scheduler for each platform.

### Every item and its state

| State | Item | What it is and what remains |
| --- | --- | --- |
| Implemented | Trakt; Simkl declined | Trakt shipped in six slices ([trakt-simkl-spec.md](trakt-simkl-spec.md)): connect and send on the web and desktop (0.7.246); history import with a sync every three hours and **Sync now**, the watchlist as a synced list pinned to Home, and connecting from the Android TV settings with a code and QR (0.7.254); *Mark unwatched* as a history removal, editing the watchlist from here and live scrobbling (0.7.259). The owner declined Simkl on 2026-12-19. Later, not planned: ratings, a one-time Stremio import. See [Trakt and Simkl](#trakt-and-simkl). |
| Implemented | Second audio language | When a file has no audio track in the first language, the player starts the account's second one instead of a hard-coded English; English by default, can be set to none. Web, desktop and Android TV settings; source ranking and downloads are unchanged (0.7.276). See [Audio tracks and subtitles](playback.md#audio-tracks-and-subtitles). |
| Implemented | Still watching? | After several episodes in a row that the player started by itself, with no input from the viewer, it pauses and asks whether anyone is still watching instead of counting down to the next one, on the web, desktop and Android TV (0.7.268). Per account: never, or after 2 to 5 episodes, after 3 by default. See [Player controls](playback.md#player-controls). |
| Implemented | Remembered accounts per device | A device remembers only the accounts that signed in there with their password and second factor or with a phone-approved pairing. Each opens with *Nothing* or a PIN; administrators and two-step accounts require a PIN once one is set and otherwise use the password. One live session per device, expiry, sign-out, removal and migration from the old switcher group are enforced by the server, on the web, desktop and Android TV (0.7.271). [Specification](remembered-accounts-spec.md), [accounts](users.md#switching-profiles). |
| Implemented | Title detail poster and episode cards | The full detail of every catalogue, library and media-server title shows the poster beside the title; series episodes appear as cards with a frame, code, title, synopsis and facts, while the side panel stays unchanged. The chosen-episode card reserves its height while metadata loads, frames shimmer until their image arrives, and 780 px stills no longer need an unnecessary FFmpeg pass (0.7.272 and 0.7.273). [Specification](title-detail-poster-spec.md), [title detail](title-detail-spec.md). |
| Implemented | Android TV self-updates | The TV app updates itself from the APK attached to the release matching the signed-in server's version. It verifies the package, version and signing certificate; on Android 12 and newer it installs automatically after the viewer leaves the app or the screen turns off outside playback, while Android 7 to 11 offers the update on Home and in Settings. Automatic updates can be switched off (0.7.274). [Updates](install-android-tv.md#updates), [Android TV](android-tv-spec.md#distribution-and-versions). |
| Implemented | Collections, lists and smarter Home rows | Four steps in the order the owner set on 2026-12-04: film series in the title detail (shipped in 0.7.187 on the web and the Android TV catalogue detail) and then optionally grouped in the library (0.7.188, web); lists an adult shares read-only and pins to Home, with one list as a child's fourth Home row chosen by an administrator (0.7.189, web and Android TV); a "Because you watched" row from TMDB recommendations of a recently finished title, local copies first (0.7.190, web and Android TV); Home rows from a filter (0.7.191, edited on the web, drawn on both). Since 0.7.194, **To list** sits in the library menus as well. Still open: Jellyfin and Emby libraries in filter rows and an automatic MDBList Home row. Missing films of a series can be downloaded from its row in the title detail since 0.8.30, on the web and desktop. Linked MDBList lists already reach Home by pinning. [Specification](collections-lists-spec.md); see also [Collections and lists](#collections-and-lists) and [Smarter Home rows](#smarter-home-rows). |
| Implemented | Notifications | ntfy (0.7.177) and Web Push in desktop browsers, Android Chrome and the iPhone home-screen app (0.7.185). The owner closed this track on 2026-12-03: no Telegram or desktop system notifications are planned. See [Notifications](#notifications). |
| Implemented | Following a series from the television | A bell on the Android TV catalogue detail follows a series, only to be told or with automatic downloads (start, rules, audio wait, library), and shows, changes, pauses or ends an existing follow (0.7.186). On the web the library and media-server details offer it too since 0.8.78. See [Android TV](#android-tv). |
| Implemented | Player extras on the web | Playback speed, picture in picture and subtitle styling (size, colour, background, edge and position, with a separate HDR style) on the web and desktop (0.7.170). Since 0.7.171, picture in picture follows Safari's own answer, so an iPhone home-screen app hides the button it cannot use. Speed and subtitle styling followed on Android TV in 0.7.213, with night audio. Dialogue boost, loudness levelling and the bitrate cap outside the home network followed in 0.7.282. See [Player extras](#player-extras). |
| Implemented | Queue controls: download window, speed limit, queue-finished notice | Runs only inside an administrator's window, shares one speed cap and reports one in-memory in-app notice per account when a run finishes. |
| Implemented | Family home and kids mode | A child account: a flag on an ordinary account, enforced by a second server allow-list, with a small app on the web, the desktop apps and Android TV, Home fixed to three rows, no downloads or settings, addons only with *Catalogue browsing*, and the way out through another profile's PIN or password (0.7.108). No age filter and no locking of the device into the profile. [Child accounts](users.md#child-accounts), [specification](kids-mode-spec.md). |
| Implemented | Search by cast and crew | A person in the title detail opens what that person made: the TMDB filmography in two sections, local copies first, on the web, desktop and Android TV (0.7.105). Without a TMDB id the name search stays and says so. Since 0.7.107 the person is shown as the Search page, Back returns to the title, and a search shows matching people in a People row. Jellyfin and Emby titles are marked as owned since 0.7.295. Plex titles are marked since 0.8.31. [Specification](person-filmography-spec.md). |
| Implemented | Guided library split | **Settings → Libraries → Split…** turns a mixed library into a film library and a series library: it reuses nested libraries, leaves unidentified and busy titles alone unless chosen, can make the new libraries the download defaults, and moves through the operations queue. [Libraries](libraries.md#guided-split). |
| Implemented | Library bulk rename | **Select items → Rename by pattern…**: a film pattern and an episode pattern from `{title}`, `{year}`, `{season}`, `{episode}`, a preview with the reason for every row left alone, never an overwrite, and each item through the journaled single rename. Swaps and chains are refused for now. [Libraries](libraries.md#renaming-by-pattern). |
| Implemented | Sign-in by code on Android TV and the web | The TV, and since 0.7.175 a signed-out browser, shows a short code and a QR link to it; an account already signed in on a phone or computer inspects and confirms it. No password typed with the remote. Server discovery remains deferred. |
| Implemented | Watch history per film and episode | Every account keeps a watched mark, play count and last play for each film and episode, with no limit. Check marks on episode cards and marking a film, an episode, a season, everything up to an episode or the whole series watched or unwatched on the web, desktop and Android TV (0.7.235), and in the library's own series and film details (0.7.237). The series pointer that drives Continue watching and follow downloads moves only past a closed run of watched episodes. See [watch-history-spec.md](watch-history-spec.md). |
| Implemented | Dialogue boost and remote bitrate cap | Dialogue boost and loudness levelling in the web player, per device, through Web Audio in the browser, so the server transcodes nothing for them (a stream above six channels is converted only when the viewer asks); a bitrate limit for viewers outside the administrator's home networks, an instance default with a per-account override, shown on the TV's Quality button (0.7.282). The TV has the same two switches since 0.8.31. See [Player extras](#player-extras) and [the design](dialogue-boost-remote-cap-spec.md). |
| Implemented | Player and interface polish | The finish time in the player on the web, desktop and Android TV; seeking on the TV that grows while a direction is held (taps stay 10 s); an account setting on the TV that blurs the stills of unwatched episodes; and a per-device interface size of 100 to 150 % on the web and desktop. See [Player and interface polish](#player-and-interface-polish). |
| Implemented | Smaller sources outside the home network | Away from home, playback ranks and picks addon sources by a second order, "away from home", set for the account and overridable per device, with "the same as at home" as the default for both, so nothing changes until someone chooses one. When that order leaves nothing to start, Play takes what the home order would have picked, and the bitrate cap's conversion stays the fallback. Downloads and follows keep the account's rules. Web and Android TV; the server tells a client where it is. Shipped in 0.7.283. See [Player extras](#player-extras) and the [design](source-rule-away-spec.md). |
| Implemented | Reading NFO files | **Read NFO files** per library, off by default: the scan identifies a title by the id in the `.nfo` file Jellyfin, Emby or Kodi left beside it, checked against the file and the video, and writes nothing to the media folders (0.8.13). See [NFO files](library-metadata.md#nfo-files) and the [specification](nfo-files-spec.md). |
| Implemented | Writing NFO files | **Write NFO files** per library, off by default: a match a person confirmed is kept in a small `.nfo` file beside the video, so it survives a reinstall. Files of other programs are never changed (0.8.27). See [NFO files](nfo-files-spec.md#writing). |
| Implemented | More ratings | Rotten Tomatoes, Metacritic and Letterboxd beside IMDb and TMDB, through MDBList (0.7.215). The key lives in Settings → Services, and the ratings show on web, desktop and Android TV detail. |
| Implemented | Automatic subtitle timing | A per-account setting, off by default, that times a chosen subtitle to the speech of a library file: the server measures 4 × 5 minutes of the audio once per subtitle, file and audio track, keeps the answer, and serves the subtitle shifted and, for a frame-rate mismatch, stretched. The manual timing stays on top, with Undo for the automatic one. Web and Android TV, 0.7.287. Not yet: addon and media-server sources. See [Subtitles](#subtitles) and [the design](subtitle-sync-spec.md). |
| In progress | Styled ASS/SSA subtitles | Styled ASS/SSA subtitles with their own fonts, colours and positions. Approved by the owner on 2026-12-19 and designed in three steps: [specification](styled-subtitles-spec.md). ASS files from addons and beside library videos are readable as plain text (0.8.14), and the web and desktop draw them styled when an account turns that on (0.8.15). Android TV waits for a stable release of its library for Media3 1.11. Styling of plain subtitles shipped on the web in 0.7.170 and on Android TV in 0.7.213. See [Subtitles](#subtitles). |
| Implemented | Night audio on the television | Compression, a dialogue lift and a lower bass channel inside the Android TV player, so a quiet evening needs no server transcode (0.7.213); two separate switches since 0.8.31. Not on a track passed through to an amplifier; the row says so. See [Night audio on the television](#night-audio-on-the-television). |
| Implemented | Home spotlight | A slow slideshow of large pictures at the top of Home from up to three rows the account picks in Settings → Home, a click opening the title, like Stremio's Board Spotlight; web and desktop, never for a child (0.7.229). See [Spotlight](home-spec.md#spotlight). |
| Implemented | Media keys and lock-screen controls | Play, pause, seek and next/previous episode from the keyboard's media keys, the macOS and Windows media overlays, headphones and the phone's lock screen, with the title and poster shown, through the browser's Media Session API in the web and desktop player (0.7.210). See [Media keys and system controls](playback.md#media-keys-and-system-controls). |
| Implemented | Private addon for Samsung TV | A private per-account addon for Stremio and Nuvio: the account's Home rows, its libraries, its addon catalogues and its Jellyfin and Emby libraries as rows, with detail, sources, artwork and subtitles all served through the NAS (PR #977). The owner confirmed it works on a real Samsung TV on 2026-12-10. Since 0.8.55 what is watched there reaches the app's Continue watching; not tried on a real TV yet. See [Samsung TV addon](#samsung-tv-addon). |
| Implemented | Kodi client | A Kodi add-on for boxes such as the OSMC Vero 4K+: Home, addon catalogues, search, local and external libraries, title details with related rows, lists, following and downloads, Kodi's own player and one shared position (0.9.0). The Docker image carries it with a repository, so Kodi installs and updates it from the server. It follows the Android TV app page by page. Tried in Kodi 21; the Vero is untried, the desktop builds do not carry it yet and no workflow runs its tests. [Guide](kodi.md), [specification](kodi-client-spec.md), [summary](#kodi-client). |
| Implemented | Addon order per resource | Separate addon orders for sources, catalogs and search, with administrator defaults and ordinary-account overrides, edited in **Settings → Add-ons** (0.7.218). See [Rechecked on 2026-11-29](#rechecked-on-2026-11-29). |
| Implemented | Plex as a third media server | Plex Media Server libraries beside Jellyfin and Emby, as one more kind of remote library: a plex.tv code instead of a password, servers the account owns, read-only unless an administrator allows changes (0.8.74), every byte through the NAS, the same grants, Home rows, detail, playback, progress and copies on the web, desktop and Android TV (0.7.212). Still open: a test with a plex.tv friend and a managed account. [Specification](plex-provider-spec.md); see also [Rechecked on 2026-12-03](#rechecked-on-2026-12-03). |
| Implemented | What a Continue watching card opens | Per account: open the title detail (default) or play at once, in **Settings → Appearance** on the web and desktop and in Settings on Android TV; the card menu offers the other one (0.7.203). See [Home page](home-spec.md#card-behaviour). |
| Implemented | Related titles from an addon | An addon can send the related titles of a title page in its metadata, without IMDb or TMDB ids; a non-empty list replaces the TMDB one, and wide or square cards keep their shape on the web, desktop and Android TV (0.7.261). Since 0.7.264 an addon can also send up to three studio, performer or collection rows, each opening its full list as a grid with **Show all** (0.7.265 and 0.7.266 put that button beside every row heading). [Agent task](addon-related-titles-agent-task.md), [title detail](title-detail-spec.md). |
| Implemented | Subtitles after a skip back | With subtitles off or hidden, a skip back of up to 30 seconds shows them for the replayed seconds, as Emby 4.10.2 does, on the web, desktop and Android TV (0.7.262). An account setting turns it off. See [Audio tracks and subtitles](playback.md#audio-tracks-and-subtitles). |
| Implemented | Episode ratings and season posters | A TMDB rating beside each episode and the season's own poster as the season choice in the full detail on the web, desktop and Android TV, and the rating on the TV player's Up next card (0.7.209). A rating appears only on an episode matched safely, and the spoiler setting hides it on unwatched episodes. [Specification](episode-ratings-spec.md); see also [Rechecked on 2026-12-03](#rechecked-on-2026-12-03). |
| Implemented | Import lists from other services | Bring an IMDb or Letterboxd list into [Collections and lists](#collections-and-lists), or link one from MDBList so it stays current (0.7.217). See [Rechecked on 2026-12-03](#rechecked-on-2026-12-03). |
| Implemented | Downloads page redesign | The web queue in sections (needs attention, active, queued, paused, completed, device transfers) with search and filters, a selection mode with bulk pause, resume, retry and remove, and moving waiting jobs to the top or bottom for administrators (0.7.211). See [Downloads](downloads.md). |
| Implemented | Addon edit dialog in one column | The administrator's addon editor as one open column: role, Home rows with **Select all** that also takes catalogues a later manifest adds, behaviour, access, storage and the masked manifest address; Cancel, X and Escape ask before discarding changes (0.7.222). |
| Implemented | Sign-in security: overview, bans and alerts | Since 0.7.182: the real client address behind a trusted proxy (`TRUST_PROXY`), the history of attempts (in **Settings → Security and privacy** since 0.7.208, beside address blocking), automatic and manual bans of an address or range, a temporary account lock with unlock in **Settings → Users**, recovery that clears them, and three alerts through notifications. Docker Desktop on macOS and Windows hides the client address behind its gateway, so bans only work on Linux Docker such as the NAS. See [Accounts → Sign-in security](users.md#sign-in-security). |
| Implemented | Sign-in lifetime per account | An administrator sets each account's sign-in lifetime (1, 7, 30, 90 or 365 days, or no limit; 30 by default), and a session in use renews itself about once a day, so the lifetime acts as an idle timeout (0.7.181). See [Accounts](users.md#passwords-and-sessions). |
| Implemented | Catalogue: panel or detail, one tile scale | Each account chooses whether a catalogue title opens the side panel (default, unchanged) or the full title detail with a full-width grid; children always get the detail (0.7.180). One tile width per size step on every page, with a new **Extra large** step (0.7.181), and the catalogue header folds on scroll at every window size (0.7.183). |
| Implemented | Idle screen on the television | After a chosen time without input outside the player (off, 5, 10, 15 or 30 minutes; 10 by default), a slow slideshow of artwork from the account's Tonight and Recently added rows; OK opens the title, any other key returns, and the TV's own sleep settings still apply (0.7.230). See [Idle screen](android-tv-spec.md#idle-screen). |
| Implemented | Device list per account | Each account sees the browsers, desktop apps and televisions signed in to it, renames them, signs one out remotely or signs out the other devices with the password; administrators see each account's devices with addresses (0.7.258). See [Device list](#device-list). |
| Implemented | Second subtitle language | A second subtitle language per account (English by default, or none) used when the first is missing anywhere: the first language from the file or an addon wins over the second, the second over nothing. An optional subtitle menu that lists only the two languages, with Off, the current track, untagged tracks and a **More languages** row always there, on the web, desktop and Android TV (0.7.270). See [Audio tracks and subtitles](playback.md#audio-tracks-and-subtitles). |
| Implemented | Zoom and crop in the player | **Fill screen** crops a 21:9 or 4:3 picture to fill a 16:9 screen: on the web and desktop since #291, on Android TV in the Quality panel since 0.7.277, kept per television. A custom **Zoom** from off to 150 % in 5 % steps on top of it, kept per browser and per television and off by default, as the owner approved on 2026-12-19 (0.7.293). See [Player controls](playback.md#player-controls). |
| Implemented | Smaller player and library extras | The owner declined the long press that turns subtitles on or off on the television and premieres of unfollowed library series in the calendar on 2026-12-19. The clock in the web player shipped in 0.7.278, the status per title on the web in 0.7.279 and on Android TV in 0.7.280. See [Rechecked on 2026-12-17](#rechecked-on-2026-12-17). |
| Implemented | Send to the television; watch together | **Play on TV** opens a title on the Android TV app and turns the phone into its remote (0.7.296). **Watch together** keeps up to eight devices on one title in step, each on its own account and source, on the web, desktop and Android TV (0.8.0). See [Play on the television](playback.md#playing-on-a-television) and [Watching together](playback.md#watching-together); [specification](send-to-tv-watch-together-spec.md). |
| Implemented | Several authenticator apps | Up to five named authenticator apps per account for two-factor sign-in: add one with a code from another app or a recovery code, remove one without touching the rest. See [Accounts](users.md#two-factor-sign-in) and [two-factor-apps-spec.md](two-factor-apps-spec.md). |
| Implemented | Two-factor sign-in | Authenticator-app codes with recovery codes, optional for adults and mandatory for administrators when chosen; recovery through `ADMIN_PASSWORD_RESET` and the desktop's **Recover an account…**, which since 0.7.176 needs the account's own one-time desktop recovery key. The Android TV app asks for the code itself after the password (0.7.174). See [Accounts](users.md#two-factor-sign-in). |
| Implemented | Reload after a server update | An open tab, the iPhone home-screen app and the desktop's remote window notice a new server version and reload once at the next safe change of screen, never during playback, with a dialog open or with unsaved text (0.7.172). |
| Implemented | Play random | Shuffle a local, Jellyfin or Emby library or folder on the web, desktop and Android TV; the player moves on to the next random title with its own sources and subtitles. |
| Implemented | Android TV launcher and queue | Continue watching appears in the launcher's Play Next row (Android 8 and newer), and the download queue opens on the television. |
| Implemented | API rate limiting and security scanning | Bursts of API requests are limited per client, and CodeQL with a triaged baseline runs in CI. |
| In progress | Security assurance and release supply chain | Used by every release since v0.8.45: a scan of the exact published digests on amd64 and arm64 as a release gate, SBOM, provenance, checksums and attestations, and a required certificate pin for the APK. Every workflow action is pinned by commit, and the TV app's libraries are scanned like the image. Still open: a scan of the Kotlin code, signatures on images and desktop packages where credentials exist, and an adversarial review of the server; the [threat model](threat-model.md) is written, and the clients and the release path have been reviewed. No user-facing feature, but it closes the difference between strong application security and a verifiable release. See [Security assurance](#security-assurance-and-release-supply-chain). |
| Implemented | Roles and library rights | Roles made of four rights (Viewer, Downloader, Library manager and up to 20 custom ones beside the Administrator), given to an account and changeable for one library, so somebody can look after a library without being an administrator (0.8.73). Changes on media servers build on it. See [Accounts](users.md#roles) and the [specification](roles-permissions-spec.md), part A. |
| Implemented | Changes on media servers | Deleting a title with its files on Jellyfin, Emby and Plex is done (0.8.74), and so is telling the server which film or series a title is and having it look up what is missing (0.8.75). The favourites, watched marks and ratings of one chosen account can be sent to the server, and every account can rate films and series from 1 to 10 (0.8.76). Everything that writes to a server is off by default for each connection (see [Deleting](users.md#deleting-on-a-media-server) and [Identifying](users.md#identifying-on-a-media-server) on a media server and [Sending marks](users.md#sending-marks-to-a-media-server)). Titles whose files are also in a local library can be moved and renamed, and their favourites, positions and ratings follow them (0.8.79, see [Moving](users.md#moving-and-renaming-on-a-media-server)); two later reviews found cases where they did not, fixed in 0.8.80 and 0.9.1. Tried on throwaway servers on 2026-12-25, the later fixes only by tests. Web and desktop only. [Specification](roles-permissions-spec.md), part B. |
| In progress | One title detail | The library, the catalogue and media servers should show a title the same way and offer the same actions, on every client. The own library shows the catalogue's episode names, pictures, synopses and ratings since 0.9.2, and media-server titles have the title status since 0.9.3 and the catalogue's watched marks since 0.9.10. Episode ratings at media servers and season posters in both libraries came in 0.9.12, matching and deleting in the own-library detail in 0.9.17, and downloading missing episodes from it in 0.9.18. See [One title detail](#one-title-detail). |
| Implemented | Sleep timer | Pauses after 15 minutes to 2 hours, or stops when the title ends: web and desktop since 0.8.16, Android TV since 0.8.24. See [Player controls](playback.md#player-controls). |
| Implemented | Online backups | The server backs itself up on a schedule while it runs, and the settings export can be locked or made without secrets (0.8.8). Administrators hear about a failed backup, and an import shows what it would change (0.8.39), and a backup can be restored from the app (0.9.7) and downloaded as one encrypted file (0.9.8). See [Backups](#backups). |
| Proposed | Platform-enforced quality gates | Protect `main` and release tags, require CI and security checks, separate implementation access from release authority, and require the owner to review changes to the gates themselves. Add changed-code coverage and targeted mutation testing. See [Platform-enforced quality gates](#platform-enforced-quality-gates-and-test-effectiveness). |
| Proposed | Architecture fitness checks | Enforce a small declared dependency model, important cycles, ownership of persistent-data writes, complexity ratchets for critical components and changes to public API contracts. These are architecture guards, not arbitrary file-size limits. See [Architecture fitness checks](#architecture-fitness-checks). |
| Implemented | Library file fingerprint | Re-associates metadata, favourites, resume positions, artwork and first-seen dates when a file is moved outside the app, using size, modification time and a partial content hash. [Libraries](libraries.md#files-moved-outside-the-app). |
| Implemented | Major dependency updates | Node 26, Vite 8, TypeScript 7, Electron 45, Vitest 5, undici 8, lucide-react 1 and the Android TV toolchain, one PR each. See [Major dependency updates](#major-dependency-updates). |
| Implemented | Selective SQLite storage | Image links, statistics, activity, file facts, TMDB id mappings, downloads, follows and library metadata now use changed-row writes in one embedded database (#679, 0.7.7). Accounts and settings stay in JSON. [Storage](#storage), [decision record](adr/0001-sqlite-storage.md). |
| Implemented | Player chapters and badges | Chapter marks, the current chapter and a chapter list; badges for what is playing (resolution, HDR, audio), on the web, desktop and Android TV. [Playback](playback.md#what-is-playing-chapters-intro-and-credits). |
| Implemented | Intro skip and next-episode threshold | Skip intro, recap and credits from IntroDB (server-side, secure mode included) with optional auto-skip; Up next at a chosen point or where the credits start. Web, desktop and Android TV. |
| Implemented | Richer title detail | Cast and crew with photos, similar titles, ratings, the age rating, trailers and what will play, from one server route on the web, desktop and Android TV (0.6.24 to 0.6.28). [Specification](title-detail-spec.md). |
| Implemented | Personal Home layout | Each account arranges its own Home: which rows show, their order, and extra catalogue feeds from the addons it may use. The instance's Show on Home switches stay the default. |
| Implemented | Jellyfin and Emby libraries | Native libraries, read-only unless an administrator allows changes, per-library grants, proxy/FFmpeg and local history. [Specification](media-server-libraries-spec.md). |
| Later | Desktop distribution and external automation | Test clean install/upgrade on real target systems; the Mac app can be signed, Windows needs a certificate. The *arr bridge remains a spec/probe, not a supported integration. |

This is a suggested order, not a commitment to bundle unrelated work. Physical
iOS browser-chrome checks remain device-dependent. Richer profiles and extra
debrid providers remain later investments.

The [delivery specification](roadmap-delivery-spec.md) defines contracts,
non-goals, acceptance scenarios and suggested PR boundaries. It also records
where the previous roadmap overstated missing functionality. Existing feature
documents describe shipped behavior; the delivery specification describes
proposed changes.

## Done

Shipped in `main`; implementation details live in the linked guides.

- **Next episodes in the iPhone and iPad by themselves** (0.9.22): the app keeps the episodes you
  are about to watch and removes the watched ones a day later. [Guide](ios-app.md#the-next-episodes-by-themselves).
- **App for iPhone and iPad** (0.9.21): the pages of the web, and films and shows saved into
  the device that play without the server. Built from the source on a Mac.
  [Guide](ios-app.md).
- **Apple TV does what Android TV does** (0.9.16): playing from the phone, watching
  together, an idle screen, the controls of the system, going back to the previous source,
  and a held arrow that runs through a film at the same pace. What is left out, and why, is
  in [What each client can do](tv-clients.md), which covers every client.
- **Frame rate of the film on Android TV** (0.9.14): an option, off by default, that
  has the television show a film at its own rate. [Android TV](android-tv.md).
- **5.1 sound from a conversion for Apple TV** (0.9.14): DTS and TrueHD keep their
  speakers. [Apple TV](apple-tv.md).
- **Apple TV app** (0.9.13): the pages, words and behaviour of the Android TV app on
  tvOS, built from the source on a Mac. [Apple TV](apple-tv.md).
- **The same episode data in the library** (0.9.2, not released yet): a matched
  show opened from the own library has the catalogue's episode names, pictures,
  synopses and ratings, and the source list keeps what the server read from the
  file. Web and desktop. [One title detail](#one-title-detail).
- **Kodi add-on** (0.9.0): Home, catalogues, search, libraries, details, lists,
  following and downloads in Kodi, installed and updated from the server.
  [Kodi](kodi.md).
- **Changes on media servers** (0.8.74 to 0.8.80): delete, identify, move and
  rename titles on Jellyfin, Emby and Plex, and send one account's marks there.
  Off by default for each connection. Every account can rate films and series.
  Records that a move could leave behind are fixed in 0.9.1, not released yet.
  [Accounts](users.md#deleting-on-a-media-server).
- **Following from every web detail** (0.8.78): a series opened from the library
  or a media server can be followed too, under any id it goes by.
- **Roles and library rights** (0.8.73): four rights in built-in and custom roles,
  changeable for one library. [Roles](users.md#roles).
- **Page-by-page review** (0.8.40 to 0.8.72): every page of the web and the
  television, the desktop app and the server's background work, walked with slow
  and failing servers. Pages keep what they show when a refresh fails and say when
  something could not be loaded; the player recovers from silent sources, damaged
  files and short outages.
- **Stremio and Nuvio positions** (0.8.55): what is played through the private
  addon goes to Continue watching. [How to use it](tv-addon.md).
- **Similar version for a lost source** (0.8.46): when a source no longer exists,
  the television tries one version with the same resolution, HDR range and language.
- **Search on the television** (0.8.35 and 0.8.45): voice search listens inside the
  app, and results come while typing.
- **Missing films of a series** (0.8.30): download one or all of them from the
  title detail on the web and desktop.
  [Specification](collections-lists-spec.md#1c-downloading-the-missing-films).
- **Sleep timer** (0.8.16 and 0.8.24): on the web, desktop and Android TV; the web
  player also has a mute button and shows subtitles while muted.
  [Player controls](playback.md#player-controls).
- **NFO files** (0.8.13 and 0.8.27): read during identification, written after a
  confirmed match, each off by default. [NFO files](library-metadata.md#nfo-files).
- **ASS and SSA subtitles** (0.8.14 and 0.8.15): readable everywhere, drawn as
  their author styled them on the web and desktop when an account wants it.
  [Specification](styled-subtitles-spec.md).
- **Online backups** (0.8.8 and 0.8.39): scheduled backups of a running server,
  a locked or secret-free settings export and an import preview.
  [Backup](backup.md).
- **The device's own Back and Forward** (0.7.303 to 0.8.5): each takes one step
  inside the application, with a swipe or a button.
- **Watching together** (0.8.0): up to eight devices play one title in step,
  each signed in to its own account and with its own source; invited by a code
  or a QR link, with one recorder of progress per account and an optional
  *Only I control playback*. Web, desktop and Android TV.
  [Watching together](playback.md#watching-together).
- **Play on TV** (0.7.296): a title chosen on the phone opens on the Android TV
  app and the phone becomes its remote, with audio, subtitles and source.
  [Playback](playback.md#playing-on-a-television).
- **A status per title** (0.7.279): watching, planned, finished or dropped
  from a menu in every title detail, derived from playback, favourites and
  watched marks until one is chosen; the library filters by it, and a
  dropped title leaves Continue watching until it is played again.
  [Users](users.md#status-per-title). Android TV has the same control in its
  title detail since 0.7.280.
- **Clock in the web player** (0.7.278): the time of day in the web and
  desktop player's head, beside the close button, as on the television; it
  moves on the minute while paused and catches up when a hidden tab returns.
- **Fill screen on Android TV** (0.7.277): the Quality panel has a Fill
  screen row below the speed that crops a 21:9 or 4:3 picture to fill the
  screen, as the web player's button does; the television keeps the choice,
  and embedded subtitles stay on screen. [Player controls](playback.md#player-controls).
- **Second audio language** (0.7.276): when a file has no audio track in the
  account's first language, the player starts the second one instead of a
  hard-coded English. English by default, any language or none, set on the
  web, desktop and Android TV and carried in backups; source ranking and
  downloads keep their own rules. [playback.md](playback.md#audio-tracks-and-subtitles).
- **Coverage report repair** (0.7.275): the report reads the cache directory
  `tsx` actually creates, so the unit and integration suites produce and
  publish the combined coverage report again. [Testing](testing.md#commands).
- **Android TV self-updates** (0.7.274): the app downloads the release APK that
  matches the server's reported version, checks the package, version and
  signing certificate, and stages the install. On Android 12 and newer it
  installs automatically after the viewer leaves the app or the screen turns
  off outside playback; Android 7 to 11 offers the update on Home and in
  Settings. Automatic updates are a per-device setting.
  [Installation](install-android-tv.md#updates).
- **Title detail poster and episode cards** (0.7.272 and 0.7.273): the full
  detail shows the poster beside the title and turns catalogue, local-library
  and media-server episodes into cards with a frame, code, title, synopsis and
  facts. Missing artwork falls back to the episode code, spoiler rules apply to
  both the list and the chosen episode, the chosen card reserves its space
  while metadata loads, and image loading fades in unless reduced motion is
  requested. [Specification](title-detail-poster-spec.md),
  [title detail](title-detail-spec.md).
- **Remembered accounts per device** (0.7.271): a device lists only accounts
  that signed in there with their password and second factor or a pairing
  approved by that account. Accounts open with Nothing or a PIN, subject to
  administrator and two-step rules; switches use one live session per device,
  entries expire, and existing switcher groups migrate on first entry. On the
  web, desktop and Android TV. [Specification](remembered-accounts-spec.md),
  [accounts](users.md#switching-profiles).
- **Second subtitle language** (0.7.270): a second subtitle language per
  account, English by default, used when the first is missing from both the
  file and the addons; Czech from an addon now wins over English inside the
  file. An optional subtitle menu that lists only the account's two languages
  keeps the rest behind **More languages**. On the web, desktop and Android TV.
  [playback.md](playback.md#audio-tracks-and-subtitles).
- **Real episode names from TMDB** (0.7.269): an untranslated episode name
  that TMDB fills number-first ("4. epizoda") is dropped like the word-first
  stand-in, so the series detail keeps the addon's real episode title; a real
  name that merely starts with another number stays.
- **Still watching?** (0.7.268): after several episodes in a row that the
  player started by itself with nobody touching anything, it pauses and asks
  instead of moving on; Continue plays on, Stop or ten minutes without an
  answer close the player. Per account, after 3 episodes by default, on the
  web, desktop and Android TV. [playback.md](playback.md#player-controls).
- **Source renewal after a pause** (0.7.267): when the server has expired the
  playing source, the player reads its group again on demand even if the
  Sources panel was never opened, so resume after a long pause recovers the
  same source instead of failing the seek. Loading stays lazy during normal
  playback. [playback.md](playback.md#a-long-pause).
- **Subtitles after a skip back** (0.7.262): with subtitles off or hidden, a
  skip back of up to 30 seconds shows them for the replayed seconds only, on
  the web, desktop and Android TV; a per-account setting turns it off.
  [playback.md](playback.md#audio-tracks-and-subtitles).
- **Related titles from an addon** (0.7.261): the addon that supplied a
  title's metadata can send its related titles, and the detail draws them as
  wide or square cards when the addon says so, on the web, desktop and Android
  TV. [addon-related-titles-agent-task.md](addon-related-titles-agent-task.md).
- **Device list** (0.7.258): each account sees, renames and signs out the
  devices signed in to it; administrators see every account's devices.
  [users.md](users.md#signed-in-devices).
- **Addon rows on the detail** (0.7.264 to 0.7.266): besides its related
  titles, an addon can send studio, performer and collection rows, each with a
  **Show all** grid, on the web, desktop and Android TV; one cold detail now
  asks the addon for its metadata once (0.7.263).
  [addon-related-titles-agent-task.md](addon-related-titles-agent-task.md).
- **Trakt** (0.7.246, 0.7.254, 0.7.259): each adult account connects its own
  Trakt with a code on the web, desktop or Android TV; finished films and
  episodes are sent and *Mark unwatched* removes them, the history is imported
  and read again every three hours, show pointers move with it, the watchlist
  is a list pinned to Home whose titles can be changed here, and Trakt shows
  what is playing as "watching now".
  [trakt-simkl-spec.md](trakt-simkl-spec.md).
- **Direct play on iPhone and iPad** (0.7.234, 0.7.236, 0.7.238): Safari and
  every other iOS browser read a debrid film in bounded pieces; the server now
  shares and reuses those reads, so start and seeks are much faster and no
  longer stall, with correctness fixes in the direct-play proxy.
- **Phone catalogue position** (0.7.233): Back from the full detail returns
  to the tile that was opened on a real iPhone.
- **Series open on the right episode** (0.7.232): the web catalogue detail
  opens a series on the episode in progress or the next one, with its sources
  read at once.
- **Playback survives a server restart** (0.7.231): a player can continue or
  retry after a redeploy instead of failing on forgotten media ids.
- **Watch history per film and episode** (0.7.235): a watched mark, play
  count and last play for every film and episode, check marks on episode
  cards, and marking by episode, season, up to an episode or the whole series
  on the web, desktop and Android TV. The library's own series and film
  details have the same marks since 0.7.237.
  [watch-history-spec.md](watch-history-spec.md).
- **Idle screen on the television** (0.7.230): after a chosen time without
  input outside the player, a slow slideshow of artwork from the account's
  Tonight and Recently added rows; OK opens the title, any other key returns.
  [Idle screen](android-tv-spec.md#idle-screen).
- **Home spotlight** (0.7.229): a slow slideshow of large pictures at the top
  of Home from up to three rows the account picks, on the web and desktop,
  never for a child. [Spotlight](home-spec.md#spotlight).
- **Episode fixes** (0.7.226 to 0.7.228): episode text in the interface
  language, the chosen source kept when the season changes, and the episode
  hover in the detail.
- **Television audio** (0.7.223, 0.7.224): night audio confined to players
  where it is on, and E-AC-3 7.1 sent with the 5.1 layout that plays on a
  Shield, a Samsung TV and a Sonos Arc. See [playback.md](playback.md).
- **Addon edit dialog in one column** (0.7.222) and **addon order per
  resource** (0.7.218): separate orders for sources, catalogues and search in
  **Settings → Add-ons**, with administrator defaults and per-account
  overrides.
- **MDBList** (0.7.215, 0.7.217): Rotten Tomatoes, Metacritic and Letterboxd
  ratings in the title detail on every client, and IMDb and Letterboxd list
  import with MDBList lists linked and kept current.
- **Player extras on Android TV** (0.7.213): playback speed, the account's
  subtitle styles and night audio in the TV player.
- **Plex libraries** (0.7.212): Plex Media Server libraries as a third
  read-only media server beside Jellyfin and Emby, signed in through a plex.tv
  code. [Specification](plex-provider-spec.md).
- **Downloads page redesign** (0.7.211): sections, search, filters, bulk
  actions and reordering of waiting jobs. [Downloads](downloads.md).
- **Media keys and lock-screen controls** (0.7.210): the web and desktop
  player publishes its title and poster through the Media Session API, so
  media keys, system media overlays, headphones and the phone's lock screen
  play, pause, seek and skip episodes. See
  [Media keys and system controls](playback.md#media-keys-and-system-controls).
- **Episode ratings and season posters** (0.7.209): the full title detail of a
  series shows each episode's TMDB rating and picks the season by its own
  poster, on the web, desktop and Android TV; the TV player's Up next card
  shows the next episode's rating. A rating is shown only where the episode
  matches TMDB by number and air date (or a whole season released on one day
  matches by shape), and the spoiler setting hides it on unwatched episodes.
  [Specification](episode-ratings-spec.md).
- **One Settings page** (0.7.208): Settings is grouped into sections with an
  index, a search box and a detail view on a phone. Add-ons leave the
  navigation: administrators manage them in **Settings → Add-ons**, other
  accounts see theirs under Sources and downloads, and the add-on editor folds
  its sections and keeps unsaved changes. Sign-in attempts move beside address
  blocking, Statistics shows traffic only (poster and media-server counters
  are in Diagnostics), Real-Debrid sits under Services, and a child's TV link
  is in that child's account editor.
  [Design](settings-prototype/README.md).
- **Read-only libraries** (0.7.207): a library mounted read-only offers only
  Copy; deleting, renaming, new folders and moves into or out of it are
  refused with a clear message, it cannot be a download default, and a
  download aimed at a library that turned read-only pauses until it is
  writable again. [Libraries](libraries.md).
- **TMDB key in the first-run setup** (0.7.207): after the first administrator
  is created, the setup offers to paste a TMDB key or skip it.
- **Next episode across season folders** (0.7.204): next and previous episode
  in a library continue into the neighbouring season folder (`Season 2`,
  `S02`, `Série 2`, `Staffel 2`, …), never into specials.

- **Two-factor sign-in**: authenticator-app codes with recovery codes, optional
  for adults and mandatory for administrators when chosen, with recovery through
  `ADMIN_PASSWORD_RESET` and the desktop's **Recover an account…**. The
  Android TV app asks for the code after the password; signing in with a phone
  works too (0.7.174). A desktop recovery asks for the account's one-time
  recovery key, created in **Settings → Account** (0.7.176).
  [Accounts](users.md#two-factor-sign-in), [specification](two-factor-spec.md).
- **Sign-in security**: the real client address behind a trusted proxy, the
  history of attempts in **Settings → Security and privacy** (in Statistics
  until 0.7.208), automatic and
  manual bans of an address or range, a temporary account lock with unlock in
  **Settings → Users**, recovery that clears them, and three administrator
  alerts through notifications (0.7.182).
  [Accounts → Sign-in security](users.md#sign-in-security),
  [specification](sign-in-security-spec.md).
- **Reload after a server update**: every API answer carries the server
  version; an open tab, the iPhone home-screen app or the desktop's remote
  window reloads once at the next safe change of screen onto the screen that
  was asked for, never during playback, with a dialog open or with unsaved
  text (0.7.172).
- **Libraries**: multiple roots, types, move/copy operations, optional content
  moves when changing a root, staged settings, mosaics and galleries.
  [Libraries](libraries.md).
- **Identification**: automatic scans, suggestions and manual matching, with
  TMDB/Cinemeta metadata and artwork. A series library is one show per
  top-level folder, with season and episode folders read the way people name
  them. [Library identification](library-metadata.md).
- **Library upkeep**: image caches and the orphaned-artwork sweep run on a
  schedule rather than on browsing; the sweep decides from a complete walk and
  deletes nothing under an unreadable folder. On Linux the folder watch skips
  the NAS's own system folders. [Libraries](libraries.md).
- **Title detail**: IMDb and TMDB ratings, the age rating, cast and crew with
  photos (a name starts a search), trailers and extras, similar titles and the
  source, video, audio and file that will play, for catalogue, library and
  Jellyfin/Emby titles on every client. A series shows its episodes, the next
  one and the progress. Photos, the age rating and similar titles need a TMDB
  key. Ordinary accounts can load these extras too (#684). Library files and
  media-server Continue watching cards open the unified detail on Android TV;
  remembered playback sources survive closing the player (#693).
  [Specification](title-detail-spec.md).
- **Accounts**: administrator and user roles, per-user libraries, addons,
  download permissions, preferences and session revocation. Each account has
  its own sign-in lifetime, set by an administrator, and a session in use
  renews itself (0.7.181). New administrator passwords need at least twelve
  characters (0.7.176). [Accounts](users.md).
- **Playback**: direct play, remux, hardware transcode (VAAPI, NVENC,
  VideoToolbox), timeline previews, subtitle timing, next-episode countdown,
  device volume memory and a Fill screen toggle. Chapters, playing badges,
  IntroDB intro/recap/credits skipping with optional auto-skip, and a configurable
  Up next point are available on web, desktop and Android TV (0.7.4); IntroDB
  is asked in secure mode too. A seek that is slow or refused
  keeps the stream alive, an HLS source named `.mp4` is converted from its
  tallest rendition, and a conversion that falls behind playback says whether
  the source or FFmpeg is waiting. Conversion output can use a separate disk
  through `PLAYBACK_DIR` (#683); bounded conversion buffering remains separate
  work, not a property of that setting. AirPlay is disabled in the web player;
  the app for iPhone and iPad [hands the film to Apple's player](airplay-spec.md) instead.
  [Playback](playback.md), [Troubleshooting](troubleshooting.md).
- **Play random**: shuffle a local library or folder, or a Jellyfin/Emby
  library, from the library toolbar on the web and from Menu or a long OK on
  Android TV. A large library starts at once from its first page, and each
  shuffled title opens with the sources, subtitles and favourite of a normal
  open.
- **Following**: follow a series or a film for its releases, on a Following
  page with an overview, a release calendar and download activity, with
  opt-in automatic downloads that queue each episode once, retry a missing
  source on a ladder and treat a removed job as a skip. Episode dates are
  corrected from TMDB, a private calendar feed, a wait for the preferred audio,
  episodes kept ahead of viewing and opt-in deletion after watching. Lazy jobs
  fall back to a torrent through Real-Debrid. Since 0.7.186 a series can be
  followed from the Android TV catalogue detail as well.
  [Downloads](downloads.md#following-series-and-films),
  [design](follow-show-analysis.md).
- **Continue watching**: series grouping, the next available catalogue episode
  and per-library/addon visibility. [Libraries](libraries.md#the-library-row).
- **Downloads**: restart recovery, Range resume, retries, disk-full pausing,
  segmented transfers, device saves shown in the Downloads view, Save to library
  into another library, folder and layout, smart season/show selection and
  Real-Debrid torrent hand-off. [Addons and downloads](downloads.md).
- **Seasons and whole shows**: a season, the rest of a show or the whole show
  is prepared first (what is already in the target library, queued or not yet
  released) and then queued as one lazy job per episode, from a catalogue
  title or from a Jellyfin/Emby series, on the web and on Android TV (0.7.0).
  A media-server series copies the episodes that library holds or looks each
  one up in the addons; a show above 500 episodes is split into several
  batches. On the television one **To library** action offers this episode,
  the season or the whole show. [Seasons and whole shows](downloads.md#seasons-and-whole-shows).
- **Download rules**: administrators keep the instance's rules (Balanced, Best
  quality, Smaller files, My language only, and their own) in **Settings →
  Download rules**; everyone picks from them for season and whole-show
  downloads and follows, on the web and on the television. Queued jobs and
  follows keep the rules they were admitted with. An account's default rules
  for downloads and follows offer only the rules it may download with
  (0.7.173). [Download rules](downloads.md#download-rules).
- **Addons**: scoped search, scheduled/manual manifest refresh, storage rules
  and downloaded-title language. [Addons and downloads](downloads.md).
- **Collections and lists**: the film series in the title detail on the web
  and the television (0.7.187), optionally grouped into one tile in the web
  library (0.7.188); named lists an adult shares read-only, pins to Home and
  fills from every title detail and the library menus, with one list as a
  child's fourth Home row (0.7.189). [Specification](collections-lists-spec.md).
- **Notifications**: ntfy (0.7.177) and Web Push in desktop browsers, Android
  Chrome and the iPhone home-screen app (0.7.185), per account and per event.
  [Notifications](#notifications).
- **Private addon for Stremio and Nuvio**: a per-account addon that shows the
  account's Home rows, libraries, Jellyfin and Emby libraries and addon
  catalogues as rows, with detail, sources, artwork and subtitles served
  through the NAS, for a Samsung TV without the native app (0.7.199).
  [How to use it](tv-addon.md).
- **Search**: search while typing, title-match order of loaded results,
  per-account history that can be cleared, trimmed one entry at a time or turned
  off, and suggestions from
  recent searches and titles already seen. [Enhanced search](enhanced-search-spec.md).
- **Trailers**: Cinemeta/TMDB, in-app with secure mode off and an external tab
  with it on. [Trailers](trailers.md).
- **Languages**: ten in both web and desktop clients, with per-account
  preferences. [Languages](languages.md).
- **Desktop apps**: macOS arm64, Windows x64 and Linux x64; bundled FFmpeg,
  local/remote servers, LAN sharing, login startup and update notices.
  [Desktop guide](../desktop/README.md).
- **Cloudflare Access**: desktop email-PIN sign-in.
  [Supported sign-in](../desktop/README.md#cloudflare-access).
- **Phones and tablets**: responsive layouts and Home Screen setup. On a
  landscape tablet the catalogue detail runs the full height beside the list
  and the toolbars fit one row; the menu starts collapsed only on a touch
  tablet (0.7.173). The catalogue header folds on scroll at every window size
  (0.7.183).
  [Mobile guide](mobile.md).
- **Catalogue and tiles**: each account chooses whether a catalogue title
  opens the side panel with sources or the full title detail with a
  full-width grid (**Panel | Detail** in the results header and in
  **Settings → Appearance**); a child account always gets the detail
  (0.7.180). Every page shares one tile width per size step, from Compact to
  the new Extra large (0.7.181).
- **Home**: the queue, Continue watching, new episodes, Ready to play, Recently
  added, Tonight, Favourites (library stars and starred catalogue titles in one
  list, one section in the navigation) and the titles waiting for a match on one page;
  selected add-on catalog feeds have their own lazy-loaded carousels. Since
  0.7.190 a "Because you watched" row suggests from TMDB recommendations, and
  since 0.7.191 an account can add rows defined by a filter. The
  account can choose its start page, arrange which rows show and in what order,
  and add catalogue feeds from the addons it may use. There is one **Continue
  watching** section in the navigation as well, the merged Home row paged and
  filtered, and the library's own shelf and the catalogue's Continue watching
  entry are gone; the new episodes of followed series live on the planner.
  Compact navigation has five slots and a More menu on phones and short
  landscape screens; Favourites and Continue watching fold into More there.
  [Home page](home-spec.md).
- **Storage and disk writes**: selective SQLite storage for the image registry,
  statistics, activity, file facts, TMDB id mappings, download queue, follows
  and library metadata (0.7.7). Progress writes are coalesced, unchanged reports
  skip writes, and final playback positions and explicit user actions retain
  immediate persistence (#681). Accounts and settings remain in `state.json`.
  [Storage](#storage), [Backup](backup.md).
- **Statistics and diagnostics**: traffic by source, active streams, admin
  activity history, grouped errors and redacted logs.
  [Activity history](users.md#activity-history), [Diagnostics](troubleshooting.md).
- **Security and distribution**: secure-mode artwork proxying, restricted mode,
  configuration export/import, GHCR images and desktop releases. API
  requests are rate limited per client, and CodeQL runs in CI against a
  triaged baseline.
  [README](../README.md), [Configuration backup](downloads.md#backing-up-the-configuration).

## Next (daily friction)

These are the highest-value improvements for daily use. The priority is not to
add surface area for its own sake, but to make the common household journeys
faster, safer and more automatic.

### Family home and kids mode

Shipped in 0.7.108 on top of profile switching (0.7.104): a child account is a
flag on an ordinary account, enforced by a second server allow-list, with its
own small app on the web, the desktop apps and Android TV. See
[Child accounts](users.md#child-accounts) and the
[specification](kids-mode-spec.md). Still open, under
[Access and multi-instance](#access-and-multi-instance): age-aware filtering and
locking a device into the child profile.

### Home screen

The adult Home page is built (see [Home page](home-spec.md)): Downloads,
Continue watching, New episodes, Ready to play, Recently added, Tonight,
Favourites and, for administrators, To confirm, beside the catalogue and the
library. Each library and add-on has a **Show on Home** switch, each account
chooses its start page (Home unless it says otherwise), and each account
arranges its own Home: which rows show, their order, and extra catalogue feeds
from the addons it may use. **Continue watching** is also one section in the
navigation, like Favourites: the merged Home row paged past its bound and
filtered by card kind, with the library shelf and the catalogue's own Continue
watching entry gone. The new episodes of followed series sit at the top of the
planner's Overview tab. The instance's **Show on Home** switches and catalogue
selection stay the default every account starts from. The child-facing Home
shipped with kids mode. What is left:

- consider a one-tap action for a missing next episode and a Home view of
  today's releases. Following already has its own release calendar, so this is
  a Home convenience rather than missing calendar infrastructure.

### Richer title detail

Shipped in 0.6.24 to 0.6.28; see [Done](#done) and the
[specification](title-detail-spec.md). The poster column and episode cards
shipped in 0.7.272 and 0.7.273; the later unwatched count, quality chips and
Android TV poster remain in
[title-detail-poster-spec.md](title-detail-poster-spec.md). Jellyfin/Emby
`People` are still not read: a remote title gets its extras through its
catalogue identity.

### One title detail

The owner's goal of 2026-12-25: one or two details for everything, on the web, the
television and in Kodi, so that an action added in one place is not missing in
another. The catalogue's side panel and its full detail stay as they are; the
library and media-server details move towards the full one, one pull request at a
time.

- Following is one shared part of all four web details (0.8.78).
- The own library shows the catalogue's episode data (0.9.2).
- Titles of Jellyfin, Emby and Plex have the title status, and all web details take
  the star, the list, the rating and the status from one shared part (0.9.3).
  Android TV and Kodi open a known title of a media server in the catalogue detail,
  which has the status already.
- Watched marks of media-server titles are the catalogue's own, decided on the server:
  ticks at the episodes, a mark for a season, the whole series or up to an episode, and
  the first episode not seen opens (0.9.10).
- Episodes of a known media-server series have the catalogue's ratings, and both kinds of
  library pick the season by its poster (0.9.12). Web only: Android TV and Kodi open such a
  series in the catalogue detail.
- A title of the own library is identified and deleted in its detail too, not only from the
  menu of its tile (0.9.17). At a show the dialog names both choices,
  the open episode's file or the whole folder. Renaming and moving stay in the tile's menu.
  Web and desktop only: neither Android TV, Apple TV nor Kodi changes files or matches of the
  own library anywhere, so they have no tile action to bring into the detail.
- The missing episodes of a series are downloaded from the own-library detail, into the
  folder of the series (0.9.18). Web and desktop: Android TV, Apple TV and Kodi open such a
  series in the catalogue detail, which could do it already.
- The star of a series that a media server knows but nobody has identified belongs to the
  whole series (0.9.18). Decided on the server, so every client has it.

Proposed next, for the owner to choose:

- More sources than the library's own files for a child whose account has the catalogue.

### Search by cast and crew

Implemented in 0.7.105 as [person-filmography-spec.md](person-filmography-spec.md)
describes, with its execution order in
[person-filmography-agent-task.md](person-filmography-agent-task.md). It
supersedes the proposal below where they differ: IMDb ids are resolved one
title at a time, owned titles are marked for local libraries and, since
0.7.295, for Jellyfin and Emby (0.8.31 for Plex), and the way
back to the cast row is deferred. The analysis below is kept as the record of
how the name search behaves today.

Checked on `main` at `c72a4076` (0.6.30) on 2026-11-01. Selecting a person in
the detail (`searchPerson` in `web/src/App.tsx`, `SearchPreset.query` on TV)
only submits the name as an ordinary search. Nothing in the app knows that the
query is a person, so the answer depends on what each source does with text:

- **Addon catalogues** get the name as `search=` and decide alone. Cinemeta
  answers a name with documentaries *about* the person first and an incomplete
  filmography after them. Probed on 2026-11-01: `Christopher Nolan` returns all
  his films; `Tom Hanks` returns 18 titles without Forrest Gump, Saving Private
  Ryan or Toy Story; `Bryan Cranston` returns one obscure film and, among
  series, nothing (no Breaking Bad). Other addons vary the same way.
- **Libraries and Jellyfin/Emby** never answer a person. Search everywhere
  drops every non-catalogue record whose title does not match the query
  (`enoughMatched` in `server/src/search-session.ts`), the local index scores
  only title, original title, parent title and path
  (`server/src/search-relevance.ts`), and the media-server search sends a plain
  `searchTerm`. A film the household already has is therefore missing from the
  result even when the person starred in it.
- **Ordering** by title match (`titleRank`, `rankByTitle`) puts the
  documentaries named after the person above the person's own work.

What exists to build on: `tmdbTitleExtras` (`server/src/tmdb.ts`) already reads
`credits`/`aggregate_credits`, but `TmdbExtraCredit` drops TMDB's person `id`,
so a name in `TitlePerson` cannot be followed. Related titles already resolve
TMDB ids to IMDb through `external_ids` with a lookup budget
(`server/src/title-extras.ts`), and `ImageProxy` already proxies person photos.

Proposed behaviour:

- Keep the TMDB person `id` in `TitlePerson` (optional; addon-only names have
  none).
- A person with an id opens a **person result** instead of a text search: a new
  route (for example `/api/person/:tmdbId`) reads `/person/:id/combined_credits`
  in the interface language, keeps acting roles and the directing, writing and
  creator jobs, sorts by popularity, and resolves the first few dozen titles to
  IMDb with the existing budgeted `external_ids` lookup, cached like the
  extras. Titles without an IMDb id are dropped, as for related titles.
- Titles the viewer already has (granted libraries and media servers, the same
  `copies`/`inLibrary` check the extras use) come first and say so; then the
  rest as ordinary catalogue tiles that open the normal detail.
- Without a TMDB key, or for a name without an id, keep today's name search,
  but label it as a name search so a thin result is not read as the whole
  filmography.
- One server route for the web, the desktop apps and Android TV; no client
  calls TMDB, secure mode proxies every photo and poster.
- Not in scope: a person page with biography, Jellyfin/Emby `People` as a
  source, and typing a person's name into the search box to get a filmography
  (a later step could add a "People" group to Search everywhere from TMDB
  `/search/person`).

TV needs a D-pad test that OK on a person opens the filmography and Back
returns focus to the cast row; the web needs the same for a click and Back.

### Player and mobile chrome

Chapters, badges for what is playing, intro/recap/credits skipping and the
next-episode threshold have shipped (see [Done](#done) and [Playback](playback.md)).

- Improve Safari landscape chrome behavior on a physical iPhone/iPad; WebKit
  automation cannot emulate browser chrome, so this needs a device. The same goes
  for the native iOS fullscreen with the Fill screen toggle.

### Library

The library file fingerprint has shipped. A complete maintenance walk recognizes
unique hand moves across all libraries and carries the path-based records to the
new location; ambiguous cases stay untouched. The guided split of a mixed
library has shipped as well ([Libraries](libraries.md#guided-split)).

- Bulk rename by pattern has shipped ([Libraries](libraries.md#renaming-by-pattern)).
  Still open: renaming a swap or a chain in one batch through owned staging names.

### Queue controls

A download window, an aggregate speed limit and an in-app notice when the queue
finishes have shipped. Existing concurrency settings limit simultaneous jobs.
Notices outside the browser are proposed under [Notifications](#notifications).

### Storage

Selective migration shipped in #679 (0.7.7), following
[#644](https://github.com/NickRabit/stremio-offline/issues/644). One worker owns
`application.sqlite`; image links, hourly picture/provider counts, traffic,
activity, file facts, TMDB id mappings, downloads, follows and library metadata
write only changed rows. The one-time imports move old JSON files to
`migration-backup/`. Accounts, grants, settings and preferences remain in
`state.json`; favourites, resume positions, watchlist and watched-series markers
moved to SQLite in #685. Library operations and scan progress also stay in JSON.

The [decision record](adr/0001-sqlite-storage.md) owns runtime and cutover
contracts, and [Backup](backup.md) describes backup and restore.
An existing database that cannot be opened blocks startup; it never silently
falls back to stale JSON. Online backup shipped in 0.8.8; what is left of it is in
[Backups](#backups). Packaged
Windows/Linux Electron verification remains open in the decision record.
SQLite does not replace filesystem journals or make separate domain mutations
one transaction. Further migration needs measured benefit; the file-fingerprint
feature can now build on this storage.

### Backups

The server backs itself up on a schedule while it runs, and the settings export can
be locked with a password or made without secrets (0.8.8). Administrators are told when
a scheduled backup fails, and an import first shows what it would change (0.8.39). A backup
can be restored from the page: the server checks it, saves today's data, and restarts into it
([spec](backup-restore-spec.md), 0.9.7). For servers without another disk a backup downloads as one
encrypted file, and that file can be added to the backups of any server
([spec](backup-file-spec.md), 0.9.8). Nothing else is planned here.

### Major dependency updates

Majors are done by hand, one PR each, in this order; Dependabot keeps minor
and patch updates. Checked against `main` on 2026-10-30.

1. **Node 22 → 26** — done: the image builds on `node:26-trixie-slim`, the runtime installs `libatomic1` (the Node 26 binary needs it), every workflow uses 26, and CI keeps a `check` run on Node 24 for the desktop. Original notes: (Active LTS since 2026-10-28; Node 22 is in maintenance
   until April 2027, so this is not urgent). Change the build stage in the
   `Dockerfile` and `node-version` in every workflow. The runtime stage is
   `ubuntu:24.04` with only the `node` binary copied in, so check whether
   Node 26 needs a library that image lacks (for example `libatomic1`), and
   rerun Trivy on the runtime image. **The desktop apps run the same server
   inside Electron's own Node** (`utilityProcess`, Node 24.22.1 in Electron
   45), so the server must keep working on Node 24: do not raise `engines` to
   `>=26`, do not use Node 26-only APIs, and keep a CI run on Node 24.
2. **Vite 6 → 8** — done (Vite 8.3.5, `@vitejs/plugin-react` 6.2.1): the web and desktop builds keep the same chunks and come out 2–3 % smaller; the desktop renderer builds about six times faster. Original notes: with `@vitejs/plugin-react` 6, which requires Vite 8. Vite
   8 builds with Rolldown, so compare the production bundle and the desktop
   renderer, not only that the build passes. It does not need Node 26.
   Vitest is already on 4; Vitest 5 accepts Vite 6–8 and can follow in its
   own PR. Dependabot ignores Vitest majors but not Vite's.
3. **TypeScript 5.9 → 7** — done (7.0.2 in every workspace): the code type-checks unchanged; the web only needed `src/vite-env.d.ts` for Vite's client types, because TypeScript 7 checks side-effect imports such as `import "./style.css"`. The server type check runs in about 1.2 s instead of 6.1 s. Original notes: (7.0 is released, a native compiler). The server
   and tests run through `tsx`, which does not use `tsc`, so the risk is in
   type checking and editor tooling; move all workspaces together.
4. **Electron 44 → 45 and `@electron/fuses` 1 → 2** — done (Electron 45.2.1,
   `@electron/fuses` 2.1.3): the desktop preloads use only the remaining
   sandbox APIs, window-opening and capture permissions keep their behaviour,
   ASAR reads need no raw file descriptors, and the fuse verifier covers the
   new `wasmTrapHandlers` entry. Electron's Node version decides the floor for
   the server (see 1; now Node 24.22.1).

The remaining majors after these, one PR each:

- **Vitest 4 → 5 with jsdom 26 → 30** — done: the web tests pass unchanged on
  both. jsdom 30 needs Node 22.22.2 or 24.15 and newer, which only concerns
  the test run; it brings its own copy of undici, apart from the server's.
- **undici 7 → 8** — done: the server's outgoing requests. It needs Node 22.19
  or newer, so the Node 24 inside Electron runs it. undici 8 negotiates HTTP/2 by default; the checked transports keep
  HTTP/1.1 (`allowH2: false`), and turning HTTP/2 on is a change of its own.
  undici 8 sits in `server/node_modules`, which the image now copies.
- **lucide-react 0.x → 1** — done: all 90 icons the apps use still exist under
  the same names and render the same markup, size and classes; only
  `CircleCheck` and `CalendarClock` are slightly redrawn. Icons without a
  label stay `aria-hidden` as in 0.577.
- **Android TV build** — done (AGP 9.5, Gradle 9.8, Media3 1.11): the debug and
  release APKs, unit tests and lint pass with the current toolchain, and
  `minSdk` stays 24. The debug APK was also run on an Android 12 TV emulator and
  an Android 9 emulator (the owner's Philips 43PUS8505 launched with Android 9):
  sign-in, the home screen and playing a local file work on both.
- **Node floor 24 with `@types/node` 24** — done: nothing shipped runs on
  Node 22 (the image runs 26, Electron 44 runs 24.22, CI runs 24 and 26), so
  `engines` now says 24.15 (jsdom 30 needs it on the 24 line) and the types match. Server, desktop, web and e2e
  type-check unchanged.
- **OkHttp 4 → 5 and Coil 2 → 3** — done: Android TV uses OkHttp 5.5.1 and
  Coil 3.6.3; `minSdk` stays 24. Coil 3 no longer reads its loader from a
  `CompositionLocal`, so every `AsyncImage` passes the signed-in session's loader
  (a unit test fails when one does not). The loader keeps a 100 MB disk cache that
  follows the server's cache headers and belongs to one account: the folders of
  other accounts are deleted, because the server decides who may see artwork.
  Emulator check on Android 12 TV: a restarted app fetched 45 kB for Home instead
  of 979 kB. Core library desugaring covers `java.time` for the cache-control
  module on Android 7 and 8; that path was not run on an emulator.

**Ubuntu runtime image: stays on 24.04 for now.** 24.04 was chosen on purpose
in #634 (0 CRITICAL and 0 HIGH findings in Trivy). 26.04 LTS was tried on
2026-11-04 and is **not safe for the arm64 image yet**: libx264 from its
FFmpeg 8.0.1 stops with "Illegal instruction" in the Docker Desktop VM on
Apple silicon, because the VM advertises SVE2 and I8MM, which the chip cannot
run, and x264 picks those assembly paths; `-x264-params asm=0` avoids it. That
would break software transcoding on the owner's Mac Docker (port 8090). The
amd64 image for the NAS built, started, passed the SQLite check and had 0
CRITICAL and 0 HIGH findings; hardware transcoding was not tested.
Revisit when Ubuntu's x264 or FFmpeg package changes: rerun the check
`docker run --platform linux/arm64 ubuntu:26.04` + `ffmpeg -f lavfi -i
testsrc=duration=2 -c:v libx264 -f null -` on an Apple-silicon Docker, then
move the runtime stage, `docs/licensing.md` and `libatomic1` (26.04 does not
ship it either). Since 0.9.31 the image no longer waits for this to get a newer
FFmpeg: 6.1 could not seek in HLS made of fMP4 pieces, so the release the desktop
apps carry is built against 24.04's own x264 and VAAPI (`scripts/build-image-ffmpeg.sh`).

### Android TV

The native client has shipped for the TCL televisions and the Shield, with
Home, Catalog, Library and a player that supports MKV without a server
conversion when the device can decode its tracks. The server accepts native
container, profile and audio-passthrough capabilities. Original scope and contracts:
[Android TV client](android-tv-spec.md).

Since the first real-TV tests the television also has: smart series download (the
web dialog's choices as D-pad panels over `POST /api/downloads/bulk`), per-title
source sorting and filters, a search history shared with the web and cleared from
Settings, voice search (hidden without a recognizer), a Continue watching
section with Forget progress, and the unified Favourites. Chapters, playing
badges, segment skipping and configurable Up next shipped in 0.7.4. Library
files/folders and media-server Continue watching cards now open the unified
title detail (#688, #690); next-episode playback requests that episode's addon
subtitles (#687). Play random runs from the library toolbar or a long OK on a
folder. Continue watching also appears in the launcher's own Play Next row on
Android 8 and newer (#759), and the download queue opens on the television
(#760). Since 0.7.186 a catalogue series can be followed from its detail, with
or without automatic downloads.

Since 0.8.24 it has a sleep timer, since 0.8.35 voice search that listens inside
the app, since 0.8.45 search while typing, since 0.8.46 a similar version when a
source is gone, and since 0.9.0 a **Show all** card at the end of Home rows. The
settings are split into six sections. None of these has been confirmed on a real
television yet.

Since 0.7.213 the television has playback speed, the account's subtitle
styles (set on the web or in the TV's own settings) and night audio (see
[Player extras](#player-extras)).

### Samsung TV addon

[How to use it](tv-addon.md). [Implementation specification and per-user access contract](samsung-addon-spec.md).

**Status.** Both deliverables below are built (PR #977). On the TV the
account sees its Home rows in its order, a film row and a series row per
library and per Jellyfin or Emby library, and every catalogue of its addons
as its own row, with genres, paging and search. Titles open their detail and
sources through the NAS: local copies first, then Jellyfin and Emby versions,
then the account's addon sources. Subtitle files beside a library video and
the external subtitles of a Jellyfin or Emby version reach the TV as WebVTT,
converted to UTF-8. Positions reported by the client reach the app's Continue
watching; the client's own row stays its own. The owner
confirmed on 2026-12-10 that it works on a real Samsung TV. The text below is
the plan the work followed.

Proposed for households using Stremio or Nuvio on Samsung Tizen. Install one
private addon in the TV client's account and select Stremio Offline on a film
or episode. The NAS resolves the sources enabled for that user and serves the
media. Other addons installed directly in the TV client keep their own network
path. A replacement Stremio Service would address a different use case:
proxying playback selected from those other addons. Samsung Stremio users
report connecting an external service. Nuvio TV Smart documents a bundled
service for torrents. Neither is needed for an addon returning an HTTPS video
URL. [Samsung Stremio field report](https://github.com/Stremio/stremio-bugs/issues/2860),
[Nuvio TV Smart](https://github.com/NuvioMedia/NuvioTVSmart).

**First deliverable: sources on an existing title.** Serve a private manifest
with a movie/series `stream` resource restricted to the `tt` ID prefix and an
empty `catalogs` list. The client sends the selected video's ID. Test a title
opened from an IMDb-backed card and one from a TMDB-only card. Supporting the
latter requires a confirmed ID mapping in a later milestone. Resolve an
IMDb film or an exact series episode through the same account-visible local
matches and source selection as [the catalogue routes](../server/src/routes/catalog.ts).
Offer the local copy first. Return TV-reachable HTTPS URLs backed by
[the media routes](../server/src/routes/playback.ts). Keep upstream headers,
redirects, debrid credentials and HLS child requests on the NAS. Resolve only
sources the NAS can deliver. Listing sources should never start an FFmpeg job.
Start with direct play, then verify remux needs against actual TV formats.
Resume and watched state belong to the TV client in this first release.

Issue a revocable installation URL per profile after sign-in. Treat it as a
credential that the client's account may sync. Give the player a separate,
expiring read grant for one resource and its playlist children, usable without
a browser session cookie. The current media resource owner includes a browser
session ID. Introduce an installation-scoped owner for external reads and keep
the normal session gate on the rest of the API. Recheck grants on reads,
including artwork and subtitles. Cover revocation during playback and after library access changes.
Redact both tokens from logs and keep private responses out of shared caches.
Use the existing [AirPlay grants](../server/src/airplay-access.ts) as a reference
for parent/child resource checks. Have an administrator issue a child's install
for that child's TV profile. Allow granted libraries and gate upstream addons
on the child's Catalogue browsing switch, including direct requests by IMDb
ID. Anyone using a synced install acts as its issuing profile, regardless of
the name shown by the TV. [Child accounts](users.md#child-accounts). Exclude
this instance's own exported addon from upstream resolution to prevent loops.

**Second deliverable: browse like the app.** The TV client's Home and
Discover show the account's own rows, each kept separate: the account's Home
layout in its order, one film row and one series row per library, and every
catalogue of the addons the account may use as its own row (for example
`Sosáč – Populární`) with that addon's genres, paging and search. Titles from
an addon row open their detail and sources through the NAS, so the addon need
not be installed on the TV. A series gets one card, with playable
episode IDs in its metadata. Use shared IMDb IDs for confirmed matches and
stable namespaced IDs with our own metadata for unmatched titles. Paths and
upstream credentials stay private. Keep catalogue IDs stable across renames
and rescans. Deliver the library and Home rows first, then the mirrored addon
catalogues, then the rows and playback of Jellyfin and Emby libraries. [Catalogue contract](samsung-addon-spec.md#catalogues-the-apps-rows-on-the-tv).

- **Manifest size.** The JavaScript SDK builder rejects serialized manifests
  above 8,192 UTF-8 bytes for addon collection compatibility. That check measures
  row definitions and filter options, independently of how many films are on
  disk. Serve the private manifest and resource routes directly from Express.
  Measure the actual payload, including accented labels, and test installation
  and refresh above and below that threshold in each client before setting a TV
  budget. Cache by installation and invalidate on grants or catalogue changes.
  Nuvio also persists manifest data on the TV. Old row IDs must respect current
  access immediately, even while their labels remain in the client's menu.
  [SDK builder](https://github.com/Stremio/stremio-addon-sdk/blob/master/src/builder.js).
- **Genres.** Publish a deduplicated list of real genres actually available to
  the profile in the catalogue's optional `genre.options`. Nuvio builds its
  picker from those strings and supplies its own default. Omit duplicate legacy
  genre lists. `optionsLimit` controls how many values can be *selected*.
  Keep the remote-control picker short through a per-installation selection if
  needed. Leave every authorised title reachable by browsing and search, even
  when its genre is omitted. Test options with spaces, accents and ampersands.
  [Manifest contract](https://github.com/Stremio/stremio-addon-sdk/blob/master/docs/api/responses/manifest.md),
  [Nuvio genre picker](https://github.com/NuvioMedia/NuvioTVSmart/blob/b4f31ba48603d206cebad73e7f7fc9c3cb7ecd8e/js/ui/screens/search/discoverScreenMethods-01-clear-closing-picker.js).
- **Home preview.** Nuvio defines Home row limits of 8, 10, 15 or 24 cards
  for different devices and layouts. Increasing the response size cannot
  guarantee a longer Home row. Put a known title beyond the preview and verify
  it remains reachable through See All, Discover and search.
  [Nuvio Home limits](https://github.com/NuvioMedia/NuvioTVSmart/blob/b4f31ba48603d206cebad73e7f7fc9c3cb7ecd8e/js/ui/screens/home/homeConstants.js).
- **Page size.** Advertise optional `skip` and `search`. Filter for visibility,
  genre and search, deduplicate by title, order with a stable ID tie-breaker,
  then take a bounded slice at the requested offset. Stremio Core sums returned
  page lengths. Nuvio advances by the raw number returned. Both can ask again
  after a short final page, so return an empty `metas` array past the end.
  Check arbitrary offsets and exact page boundaries. A bounded page should
  cost one indexed query without an entire library scan per scroll.
  [Stremio catalogue paging](https://github.com/Stremio/stremio-core/blob/feff147bc1be9585ecde5a902065704b8d7414d7/src/models/catalog_with_filters.rs),
  [Nuvio catalogue paging](https://github.com/NuvioMedia/NuvioTVSmart/blob/b4f31ba48603d206cebad73e7f7fc9c3cb7ecd8e/js/data/repository/catalogRepository.js).

**Samsung acceptance.** Record the TV model, Tizen and app versions for both
clients. Install from a fresh account, reopen after a cold start, and repeat
after changing the catalogue selection. Start playback from a previously
cached source list and seek after a long pause. Resume after an expired
media grant through fresh stream resolution, then verify that revoking the
installation blocks both cached reads and new grants. Bound advertised stream
cache lifetime by the validity of the returned URLs. Nuvio can reuse completed source searches for 15 minutes.
[Source-search cache](https://github.com/NuvioMedia/NuvioTVSmart/blob/b4f31ba48603d206cebad73e7f7fc9c3cb7ecd8e/js/data/repository/streamSearchSessionCache.js).
Exercise an empty library and a large
mixed library across several pages, with duplicate titles and a restricted
profile. Compare the returned IDs with the authorised library and record
manifest bytes, first-row latency and D-pad responsiveness as rows and genres
grow. Play a local file, the correct episode and a remote HLS stream. Seek near
the end and switch subtitles. Check the request trace for media, segments,
keys and subtitles to confirm the NAS handles upstream traffic. Verify HTTPS,
CORS, HEAD and byte-range responses on the address the TV actually uses.

### Kodi client

Proposed on 2026-12-25 for the owner's OSMC Vero 4K+: the counterpart of the
Android TV app for boxes with Kodi. The [specification](kodi-client-spec.md) has the
screens, contracts, trials and steps; the
[prototype](kodi-client-prototype/index.html) shows the screens.

Version 1 has Home, catalogues, search, details with related rows, sources,
local libraries, Jellyfin, Emby and Plex, the next episode and one shared
position. Everything goes through our server, video and pictures included.

Shipped in 0.9.0: version 1 and, after the Android TV app, lists, following, downloads
to the server, several accounts, the account's settings, and skipping intros. The Docker
image carries the add-on and its update repository; the [guide](kodi.md) covers installing.
Tried in Kodi 21. The Vero is untried and decides about smoothness, HDR and passthrough.
Left: the desktop builds, and a job that runs the add-on's tests on GitHub.

### Desktop

The clients and release packages exist for macOS arm64, Windows x64, and Linux
x64. The Mac app is signed and notarised with `scripts/release-mac.sh`. A Mac file with
`-unsigned` in its name and the Windows app need user action on the first launch.
There is no Intel Mac build. Update checks announce a release and open its page;
they do not install updates. Keep clean-install and upgrade evidence current on
real systems using [the Windows checklist](testing-windows.md) and the Mac and
Linux install guides.

### Playback on iPhone, iPad and Apple TV

The [offline library](ios-app.md) arrived in 0.9.21. Automatic downloads followed for
episodes (0.9.22) and lists (0.9.23). Trip planning arrived in 0.9.30. The app switches offline by itself
since 0.9.50. Favourites and Lists work offline since 0.9.51, and a film can wait for
download until the server returns since 0.9.52.

**Playback in 0.9.79.** The phone and tablet still use the controls and video element
in [Player.tsx](../web/src/Player.tsx). Picture in Picture is already offered when WebKit
reports support. The [iOS bridge](../ios/App/Pages/WebPage.swift) opens eligible online files
through [FileRelay](../apple-direct/Sources/OfflineDirect/FileRelay.swift). AetherEngine
prepares a local HLS stream for that video element. A supported H.264 or HEVC film in MKV
can therefore play without a server conversion. **Open files on this device** controls
that feature. It does not select a native player.

Downloads follow a separate path. The server may repack the file and convert audio while
saving. [PocketScheme](../ios/App/Base/PocketScheme.swift) serves the saved bytes to WebKit
without the server. Apple TV already uses [RoutedEngine](../apple-core/Sources/OfflineCore/RoutedEngine.swift)
with AVPlayer and [FileEngine](../apple-direct/Sources/OfflineDirect/FileEngine.swift).
The change in 0.9.79 limits queued AVPlayer seeks. Its effect on memory during a whole
film still needs measuring.

**Next, measure the current players.** Use the same files and scenes on a physical iPhone,
iPad and Apple TV. Record device, OS, build, playback route and reason for any server
conversion. Keep addresses, cookies and licence data out of reports.

- Compare MP4 with H.264 and AAC, MKV with HEVC HDR and several audio tracks, and an
  incompatible track that needs server help. Check deep seeks, audio changes, lip sync,
  HDR and frame-rate switching on the television. Force a stall and a server restart.
  A paused film must stay paused. Recovery must keep the position and avoid a retry loop.
- Measure time to first frame, time from seeking to moving video, stalls, dropped frames,
  energy use and server requests. On Apple TV record memory before playback, during a
  full film, after rapid seeks and after repeated close and reopen cycles. Check that old
  players, tasks and buffers are released on both routes.

**Proposed iOS trial.** Leave the current player as the default. Give the trial a separate
switch. Reuse the Apple engines before considering mpv or a wider SwiftUI rewrite.

1. Start with one downloaded MP4 in airplane mode. Resolve a saved title inside the active
   account through PocketStore. Keep file paths private. Use the existing progress queue,
   including disabled history, completion and newer positions from another device.
   Reconnecting must leave the film playing until the viewer closes it.
2. Keep the existing controls, gestures and layout. Try a native video surface under them.
   Route play, pause, seek and track changes through one adapter. Give each play one
   clock and one writer for progress. Ignore late events after closing or changing films.
   Compare the controls in portrait, landscape and split view, including large text.
3. Add ordinary MP4 and HLS streams, then compare FileEngine with the current MKV relay.
   Keep the server's choice of source, quality, audio processing and conversion. On failure,
   close the old route before resuming in the existing player. Preserve the selected tracks,
   subtitle delay, speed, position and pause state. Test an older server and a failed fallback.

**Before expanding the trial**, keep these cases on the current player until each passes.

| Case | What to prove |
| --- | --- |
| Styled subtitles | [ASS rendering](../web/src/ass-canvas.ts) reads video frame times. The TV text renderer alone cannot preserve ASS styling. Compare fonts, positioning, animation, HDR colours and timing after a seek. Check embedded and external tracks and language preferences. |
| Watching together | The [web player](../web/src/Player.tsx) reads readiness, seekable ranges and film time for [party sync](../web/src/party-sync.ts). Avoid running [PartySeat](../apple-core/Sources/OfflineCore/PartySeat.swift) alongside it. Test a host and guest across iOS, web and TV through buffering, reconnect, fallback and the next episode. No duplicate commands or drift after recovery. |
| Protected sources | Keep the existing proxy and licensed playback path. Verify account restrictions, renewal, expiry, logout and a switch to an ordinary film. Never send a protected source to the whole-file engine or start an unprotected retry. |
| System controls | Compare Picture in Picture, background audio, lock-screen controls, interruptions and return to fullscreen. Check which subtitles remain visible and whether a guest can accidentally pause the whole party. |

**Decision.** Repeat the same measurements with the trial enabled. Expand only where it
fixes a reproducible problem or improves playback consistently without losing features.
Keep the current route elsewhere. Publish the comparison and rollback steps before
changing defaults. The trial does not change Android TV, Kodi or browser playback.

### Native Mac app

The owner wants the Mac app closer to the one for iPhone and iPad, because films for a
trip are useful on a MacBook too, and wants the server to stay inside it. It is taken up
only after direct playback is finished and proven on Apple TV, iPhone and iPad. The
[specification](mac-app-spec.md) was approved on 2026-12-30 and nothing is built.

- A small Swift app of its own shows the web's pages, runs the same server under a plain
  Node, and shares the code for kept films with the iPhone app. Apple silicon and
  macOS 14.4 or newer.
- First a throwaway trial: does the web client play in Apple's web view at least as well
  as in Electron? If not, the Electron app is signed and stays.
- Then the server inside, servers elsewhere, moving over from Electron with updates, films
  for a trip, AetherEngine, and only then the end of Electron on the Mac.
- Windows and Linux stay on Electron.
- Independent of all that, today's Mac app is to be signed and notarised now, with
  one command on the owner's Mac. The Developer ID certificate stays there and not on GitHub.

## Ideas from comparable apps

Compared on 2026-11-05 with Plex, Jellyfin 10.11, Emby 4.9, Stremio 5 and
Nuvio (Mobile 1.4, TV 0.6, Web 0.2). Much of what they advertise is already
here: intro skipping, chapters, timeline previews, following with a calendar,
Jellyfin/Emby libraries, search everywhere and a per-account Home. Nothing
below is scheduled; each item names the app it comes from so its behaviour can
be checked there first.

### Sign-in by code on the television

Implemented. The TV app asks the server for an eight-character, five-minute
code and shows it beside a QR code for `<server>/?pair=<code>`; a signed-in
account on another device scans it or enters the code under Settings → Account,
inspects the account and device, and explicitly approves it. The TV then receives its own ordinary 30-day session. Pairing
records and inspection nonces are in memory, every poll and attempt is bounded
and rate limited, restricted mode disables pairing, and the confirming account
can only hand over itself.

Deferred follow-ups are server discovery, public URL configuration (the QR link
uses the address the TV was given), Cloudflare Access changes and web/desktop receiving-device UI.
The device inventory shipped as [Device list](#device-list). Desktop LAN sharing is unchanged.

### Trakt and Simkl

Stremio and Nuvio both sync with Trakt. Per account, opt in, with the
service's device-code sign-in (no password typed here):

- send finished films and episodes (scrobble) from every client through the
  server, never from the client directly;
- import history and watched markers once, then keep them in step;
- show the Trakt watchlist on Home (shipped as a synced list pinned to Home,
  not a new row kind).

Simkl has the same shape and suits people who use it for anime; the owner
declined it on 2026-12-19. The service's tokens stay server-side, per account,
out of logs and the configuration export.

Specification: [trakt-simkl-spec.md](trakt-simkl-spec.md), every decision
settled on 2026-12-10 (each adult account connects its own Trakt; the project
ships a client id the administrator may override), and the answer on a direct Stremio or Nuvio
sync (not now: Trakt is the hub both of them already use). The owner decided
on 2026-12-10 to build the per-episode [watch history](watch-history-spec.md)
first; it shipped in 0.7.235 (web, desktop and Android TV) and 0.7.237 (the
library's own details). On 2026-12-12 the owner made Trakt the next item.
Slices 1 to 4 of the [slice plan](trakt-simkl-spec.md#slice-plan) have
shipped: connect and send (0.7.246), then import and sync, the watchlist list
and connecting on Android TV (0.7.254), then slice 6: *Mark unwatched* as a
history removal, editing the watchlist from here and live scrobbling
(0.7.259). Slice 5, Simkl, was declined by the owner on 2026-12-19. A few
[open questions](trakt-simkl-spec.md#open-questions-to-settle-in-slice-1)
are still unmeasured against Trakt's live API.

### Notifications

Specification: [notifications-spec.md](notifications-spec.md).

Shipped in 0.7.177: the core and **ntfy**. Web Push ships with PUSH-1. An administrator turns ntfy on in
Settings -> Services (server, home-network switch, optional token kept out of
the settings backup); each adult account creates its own server-generated ntfy
address in Settings -> Account -> Notifications and chooses its events, quiet
hours and whether titles are shown. Events: a new episode of a followed series,
a followed episode downloaded, any other download finished or failed, an
automatic download that needs attention, the queue finished, the queue stopped
or runs again (administrators), and security changes on administrator
accounts (0.7.178, always on: see [Security alerts](notifications-spec.md#security-alerts-for-administrators)), and for
administrators an automatic ban, a burst of failed sign-ins and an
administrator signing in from a new address (0.7.182, see
[Sign-in security](#sign-in-security)). Events are written in the same SQLite batch as
the change that caused them, checked again at delivery (the first message of a kind
goes out at once, later ones are folded per two minutes since 0.9.89)
against what the account may see, and never sent to child accounts.
Notifications need SQLite storage.

**This browser** in Settings -> Account -> Notifications turns Web Push on or
off, chooses the detail level and sends a test. The administrator can switch
Web Push off for the instance beside the ntfy controls; it is on by default.
On iPhone and iPad, add the app to the home screen first. Each wake collects
everything waiting for that browser (at most five batches), and every push
displays something even when workers answer concurrent wakes (see [delivery](notifications-spec.md#8-delivery)).

The owner closed this track on 2026-12-03: Telegram and desktop system
notifications are not planned.

### Player extras

Playback speed, picture in picture and subtitle styling are specified in
[player-extras-spec.md](player-extras-spec.md).

- **Picture in picture** and **playback speed** in the web player: implemented
  in 0.7.170 (Emby added speed to its controls, Nuvio added picture in
  picture). Where Safari offers its own presentation mode, its answer decides
  whether the button is shown (0.7.171): an iPhone home-screen app claims the
  standard API and then refuses every request. Speed and subtitle styling
  followed on Android TV in 0.7.213; see
  [Speed, subtitle appearance and sound](playback.md#speed-subtitle-appearance-and-sound).
- **Dialogue boost and loudness levelling** (on Plex's roadmap): shipped in
  0.7.282 in the web player, per device, as a Web Audio graph in the browser
  rather than an FFmpeg filter, so direct play stays direct. The TV's
  night audio became the same two switches in 0.8.31.
- **A bitrate cap outside the home network** (Emby 4.9.3's automatic remote
  quality): shipped in 0.7.282. The administrator names the home networks and
  an instance default; an adult account may set its own limit, above the
  default too. A request from outside the home networks, or from an address
  that cannot be told, gets the limit, and only when a confirmed encoder can
  meet it.
- **Smaller sources outside the home network** (shipped in 0.7.283, asked for
  by the owner on 2026-12-19): before converting, playback picks a smaller addon
  source by a second order for "away from home", set for the account and
  overridable per device, both off ("the same as at home") by default. When the
  away order leaves nothing to start, Play takes the home order's pick instead
  of asking; the conversion stays as the fallback. It cannot help a library
  file, which has one size, so the order ranks by size rather than promising a
  bitrate. Design: [source-rule-away-spec.md](source-rule-away-spec.md).

### Player and interface polish

Shipped, after ideas from Stremio's Android TV and web/desktop updates:

- **Progressive seeking on Android TV:** a held Left/Right (or the media keys)
  takes 10, 30, 60 and then 120-second steps. The hold is measured from the key
  going down, so separate taps stay ten seconds each. One debounced seek per
  burst, with the existing seek recovery.
- **Finish time:** "Ends at 21:50" while the controls are up, from the shown
  position and the live clock; it follows seeks and moves on while paused.
  With playback speed (0.7.170) the remaining time is divided by the speed.
- **Spoiler-free episodes:** *Blur unwatched episode images* in the TV
  settings, stored with the account. Episodes neither finished nor started show
  their still tiny, dimmed and (Android 12+) blurred. The web shows no episode
  stills, so it has no switch. The Up next card shows no image on any client.
- **Interface size on the web and desktop:** *Settings → Appearance → Interface
  size*, 100 to 150 %, per device. A window smaller than 1024x640 layout pixels
  at the chosen size gets as much as fits and says so. See
  [UI conventions](ui-conventions.md) for the coordinate rule it imposes.

### Collections and lists

Jellyfin box sets and Plex's shared lists. A film that belongs to a TMDB
collection shows the rest of the series in its detail and, as an option, as one
tile in the library. Separately, an adult account can make named lists of
titles and share one with other adult accounts as read-only. Since 0.7.187 the
title detail on the web and on the television shows the film series with each
part's availability and watched state. Since 0.7.188 the web library can group
the films of one series into one tile (**Group film series** in the library
toolbar). Since 0.7.189 an adult makes lists on the web (**Lists** in the
navigation, **Add to list** in every title detail), shares one read-only with
other adult accounts and pins lists to Home; on the television it opens its own
and shared lists, pins them and adds catalogue titles to its own lists. An
administrator can give a child account one of its own lists as a fourth Home
row. Favourites stay what they are. Decisions, routes and storage are in the
[specification](collections-lists-spec.md).

### NFO files

Jellyfin and Emby read and write Kodi-style `.nfo` files; Plex has them on its
roadmap. The owner approved reading an `.nfo` during identification and writing
one after a confirmed match on 2026-12-19, both off by default.

Reading is implemented; see [library-metadata.md](library-metadata.md#nfo-files)
and [nfo-files-spec.md](nfo-files-spec.md). [Writing](nfo-files-spec.md#writing)
is implemented as well. It respects read-only libraries and the owner's wish to
avoid needless writes on the NAS: a file is written only when it is missing or its
content would change.

### Rechecked on 2026-11-18

Compared again with NuvioTV 1.1, Nuvio Mobile 1.4, Stremio 5 (updates from
April to October 2026), Plex (June 2026), Emby 4.10 and Jellyfin 12.0, and
checked against `main`. The items below are new; the ones above still stand.
None of them exists in the code today unless the item says so.

### Subtitles

Subtitle styling is specified in
[player-extras-spec.md](player-extras-spec.md#3-subtitle-styling).

The owner approved automatic subtitle sync, as a setting, and styled ASS/SSA
subtitles on 2026-12-19.

- **Automatic subtitle sync** (NuvioTV 1.1 AutoSync, on by default; Stremio
  redesigned its live sync in October 2026): align an addon subtitle to the
  audio without manual offsets. Implemented in 0.7.287 for library files, as a
  per-account setting that is off by default: the server measures the audio
  once per subtitle, file and audio track, caches the answer, and the manual
  adjustment stays on top. See [subtitle-sync-spec.md](subtitle-sync-spec.md).
- **Subtitle styling** (Nuvio, Stremio): size, colour, background, outline and
  vertical position per account, with an optional separate style for HDR and
  Dolby Vision, where white text is blinding. Implemented on the web and
  desktop in 0.7.170, and on Android TV in 0.7.213 for both of its renderers,
  with its own Settings panel.
- **Styled ASS/SSA subtitles** (Stremio's Smart TV app, November 2026): show
  anime and fansub subtitles with their original fonts, colours and positions
  instead of flattening them to plain text. A per-account setting, off by
  default, on the web and desktop since 0.8.15. Android TV waits for a stable
  libass-android for Media3 1.11: on 2026-12-26 the newest stable was 0.5.1, for
  Media3 1.8, and 0.6.0 was a release candidate. Design:
  [styled-subtitles-spec.md](styled-subtitles-spec.md).

### Night audio on the television

NuvioTV has a night mode and an LFE downmix level in its player. On Android TV
this can be an audio processor in the player itself: dynamic range
compression and a centre-channel boost while direct play stays direct play.
That is cheaper for the NAS than the server-side dialogue boost under
[Player extras](#player-extras), which remains the route for the web. Check it
on the owner's Android 9 television, where audio passthrough to a receiver
cannot be processed and the option must say so.

**Shipped in 0.7.213.** An audio processor in front of Media3's speed stage:
the centre channel +4 dB on 5.1 and 7.1, the mid of a stereo track +3 dB, the
LFE −6 dB, then a compressor (threshold −28 dBFS, 4:1, 9 dB makeup, 10 ms
attack, 250 ms release) and a soft limiter. A follow-up confined the processor
to players where night audio is on. The silence on a Shield, Samsung TV and
Sonos Arc it was meant to fix came from E-AC-3 7.1, which Media3 sends on a
7.1 output; 0.7.224 sends it with the 5.1 layout that plays there (see
playback.md); the owner confirmed it plays on the Shield on 2026-12-10. Switching the
option reloads the stream at the same position. The row names passthrough from
the codec in use and the TV's declared passthrough formats; checking that on
the Philips set with a receiver is still to do.

**Split in 0.8.31** into **Boost dialogue** and **Even out loudness**, the web
player's two switches. Both on is the old night audio, and a TV that had it on
starts that way. Boost dialogue alone lowers the rest instead of lifting speech,
so loud lines cannot distort. How each switch sounds on its own has not been
heard on a real television yet.

### Smarter Home rows

- **Rows from a filter** — implemented in 0.7.191 (Emby 4.10 dynamic sections):
  a Home row defined by library, genre, watched state, length, year and sort,
  such as unwatched comedies under 100 minutes, edited on the web and drawn on
  Android TV. It extends the personal Home layout; it does not replace the
  fixed rows. Jellyfin and Emby libraries are not included yet.
- **Because you watched** — implemented in 0.7.190: one row built from the
  TMDB recommendations of something the account finished in the last 14 days,
  local copies first, requested on its own so it never slows Home. Plex's
  planned match score remains the heavy version.
- **Automatic MDBList lists as rows** (NuvioTV 1.1): an account's MDBList
  watchlist and lists as automatically listed Home rows. Linked lists already
  reach Home when pinned, using the same MDBList key as
  [More ratings](#direction-and-delivery-order).
- **Missing items in a collection** — implemented in 0.8.30 (Emby 4.10): the
  film series in the title detail says which films are in none of the libraries
  the account may see, and an account that may download adds one or all of them
  to the queue after confirming the list. Web and desktop; Android TV shows the
  same states and downloads a missing film from its own detail.
  [Downloading the missing films](collections-lists-spec.md#1c-downloading-the-missing-films).

### Idle screen on the television

**Shipped in 0.7.230;** see [Idle screen](android-tv-spec.md#idle-screen). The
proposal follows.

NuvioTV's Ambient Mode: after a period without input outside the player, show
a slow slideshow of backdrops from the libraries the account may see, with the
title and a press of OK opening its detail. A child account sees only its own
libraries. It must not keep the screen on longer than the television's own
power settings allow.

### Watch together, as the others do it

NuvioTV 1.1 joins a watch party by scanning a QR code, previews it before
joining and lets a late viewer catch up. [Watching together](playback.md#watching-together),
shipped in 0.8.0, does the same with the pattern of the TV sign-in: a short code, a QR
link and an explicit confirmation.

### Rechecked on 2026-11-29

Compared again with Stremio (Web 6.1, Smart TV and the free features of
November 2026), Nuvio (to 1.5.0), Emby 4.10, Jellyfin 12 and Plex, and checked
against `main`. NuvioTV 1.1's library lists are folded into
[Collections and lists](#collections-and-lists). None of the items below existed
in the code then; each says when it shipped.

- **Home spotlight** (Stremio Web 6.1 Board Spotlight) — implemented in
  0.7.229 on the web and desktop: a slow slideshow at
  the top of Home with titles from up to three catalogues or libraries the
  account picks, OK or a click opening the detail. On a phone it must stay
  short enough to leave the first row in view; a child account sees only its
  own libraries and addons.
- **Media keys and lock-screen controls** (Stremio's Windows app answers the
  play and pause keys in the background): implemented in 0.7.210: the browser's Media Session
  metadata and actions in the web player, so the keyboard's media keys, the
  macOS and Windows media overlays, headphones and the phone's lock screen can
  play, pause and seek, with the title and artwork shown. Nothing in the web
  or desktop client used `navigator.mediaSession` before.
- **Addon order per resource** (Stremio, now free): implemented with separate
  orders for catalogs, search and streams. Streams keep
  `PUT /api/addons/order`; custom orders use
  `GET /api/addons/orders` and `PUT /api/addons/orders/:resource`.
- **Source filter by description text** (Stremio, now free): hide or prefer
  sources whose description contains a word, such as a release group. It fits
  as one more condition in [Download rules](downloads.md#download-rules) and
  the player's source filters.

Also noticed and declined: Stremio's Live TV page with a programme guide
(declined below), custom mpv configuration (the desktop app uses the browser
player) and Nuvio's ClearKey-protected streams on webOS (no such sources
here).

### Rechecked on 2026-12-03

Compared again with Nuvio (Mobile 1.0 to 1.1 beta 4, TV 1.1 to 1.2 beta 4),
Stremio (Tech Update #90, Web 6.1), Emby 4.10.2 and Plex (Media Server 1.43.6
beta), and checked against `main` at 0.7.183. Already here and not repeated:
falling back to the next source when one fails, a remembered playback speed.
None of the items below existed in the code then; each says when it shipped.

- **Plex as a third media server** (Nuvio Mobile 1.1 and NuvioTV 1.2): Plex
  Media Server libraries beside [Jellyfin and Emby](#jellyfin-and-emby-libraries),
  under the same rules: read-only, every byte through our proxy, per-library
  grants, history kept here. Plex signs in through plex.tv with its own token
  and serves files and metadata differently, so it is a new provider behind
  the existing boundary, not a variant of the Jellyfin one. Implemented in
  0.7.212: [Plex provider specification](plex-provider-spec.md).
- **What a Continue watching card opens** (Nuvio Mobile 0.6.13, NuvioTV 1.2) —
  implemented in 0.7.203: per account, play from the saved position at once or open the title detail.
  The same shape as the catalogue's **Panel | Detail** choice (0.7.180), on
  the web, desktop and Android TV.
- **Subtitles after a skip back** (Emby 4.10.2, "automatic subtitles on skip
  back") — implemented in 0.7.262: with subtitles off, a skip back of up to about 30 seconds shows the
  subtitles in the preferred language until playback passes the point it
  started from. Useful on the TV, where turning subtitles on takes several
  presses.
- **Episode ratings and season posters** (NuvioTV 1.2) — implemented in
  0.7.209: a rating beside each episode in the list and the season's own
  poster in the season tabs, from TMDB. Belongs with [More ratings](#direction-and-delivery-order) and the
  title detail.
- **Import lists from other services** (Plex promised importing lists from
  other platforms by the end of 2026) — implemented: an IMDb or Letterboxd list
  can be imported into [Collections and lists](#collections-and-lists), while
  an MDBList list can be linked and kept current. Unmatched titles are listed,
  not dropped silently.
- **Smaller subtitle extras** for [Subtitles](#subtitles): fonts of one's own
  for subtitles (NuvioTV imports them from a phone), the outline width (Nuvio),
  and subtitles on trailers (NuvioTV 1.2).

Also noticed and declined: magnet links and `.torrent` files in Stremio's
desktop app (the owner does not want torrents handled here beyond the existing
Real-Debrid hand-off), Usenet sources and a memory-only torrent cache (Nuvio),
and Plex's new free live channels.

### Rechecked on 2026-12-17

Compared again with Stremio (Tech Updates #91 to #93, Web 6.2), NuvioTV
(1.2.0 betas 5 to 8), Jellyfin 12.0, Emby 4.10.3 and Plex's 2026 summary, and
checked against `main` at 0.7.266. Already here and not repeated: the finish
time in the player, search suggestions, chapter marks, blurred unwatched
episodes, play random and per-profile progress.

Two proposed items gained weight: **automatic subtitle sync** shipped in
Stremio on every platform (a button on the web and desktop, automatic on
selecting a subtitle on Android TV) and in NuvioTV as a sync panel with
audio-based alignment; Plex shipped **dialogue boost and volume
normalization**. See [Subtitles](#subtitles) and [Player extras](#player-extras).

New items; none exists in the code today unless the item says so:

- **Still watching?** (Jellyfin 12.0) — chosen by the owner on 2026-12-17 and
  implemented in 0.7.268. When the player moves on by itself (the next episode, the
  next random title) several times in a row with no input from the viewer, it
  pauses and asks whether anyone is still watching; any answer or key
  continues. Per account, on by default.
- **A second subtitle and audio language** (Stremio Web 6.2) — the subtitle
  half was chosen by the owner on 2026-12-17 and implemented in 0.7.270; the
  audio half followed on 2026-12-18. A second
  preferred language for when the first is missing, for example Czech and then
  English subtitles, and an option to list only the preferred languages in the
  subtitle menu (the current track, a local file and Off stay). Today an
  account has one audio and one subtitle language.
- **Zoom and crop** (Emby 4.10.3 "smart cover" and custom zoom): fill the
  screen with a 21:9 or 4:3 picture at the cost of its edges. The web player
  already had a Fill screen button (#291); Android TV gained the same in its
  Quality panel on 2026-12-18. A custom zoom level from off to 150 %, approved
  by the owner on 2026-12-19 as a setting, followed on both in 0.7.293.
- **Subtitles on or off with a long press** (NuvioTV 1.2.0 beta 7): on the
  television, without opening the tracks panel. Declined by the owner on
  2026-12-19.
- **A status per title** (NuvioTV 1.2.0 beta 7, Simkl): watching, planned,
  finished or dropped, set from watching where it can be, used as a library
  filter, and a dropped series leaves Continue watching. Fits beside Simkl,
  whose lists use the same statuses. Implemented on the web and desktop in
  0.7.279 and on Android TV in 0.7.280, where a Status action in the title
  detail opens the same five choices in a side panel.
- **Premieres of library series that are not followed** (NuvioTV 1.2.0
  beta 6): the calendar shows new episodes of series in a library even when
  nobody follows them. Declined by the owner on 2026-12-19.
- **A clock in the web player** (Stremio Web 6.2) — implemented in 0.7.278:
  the time of day sits in the web and desktop player's head beside the close
  button, as the Android TV player already showed it.

Also noticed and declined: torrent loading statistics and Stremio's native
streaming server (no torrents here), the community addons page, frame-by-frame
stepping (Jellyfin 12.0), and Jellyfin's books and Live TV work.

### Two-factor sign-in

Delivered; see [Done](#done) and [two-factor-spec.md](two-factor-spec.md). The
original proposal follows.

The owner's idea of 2026-11-29; Plex and Emby Connect offer it, Jellyfin only
through a plugin. A sign-in with a password asks for a six-digit code from an
authenticator app (TOTP, RFC 6238):

- An account turns it on in **Settings → Account** by scanning a QR code and
  confirming one code; it gets ten one-time recovery codes, shown once.
  Administrators can be required to have it; ordinary accounts choose.
- The secret is stored per account, never exported in a configuration backup
  in plain form, and never written to a log. A code is accepted once within its
  window, and failed codes count towards the existing sign-in attempt limit.
- (As delivered, the TV also asks for the code after a password sign-in.)
  Sessions already issued, profile switching by PIN and the television's
  sign-in by code stay as they are: the TV is approved from an account that has
  already passed the second factor. Changing the password or turning the factor
  off asks for a current code.
- Recovery is the hard part to design: a lost phone must not lock the only
  administrator out for good. A recovery code is the first route. The last one
  reuses the existing
  [`ADMIN_PASSWORD_RESET`](configuration.md#account-fallback) path: the
  boot that sets the new password for `ADMIN_USERNAME` also clears that
  account's second factor and logs that it did, with the same once-only
  guard against a variable left behind.
- The desktop apps run their own server with no `.env` to edit. The variables
  reach it only when the app is started from a terminal (the child inherits
  the app's environment), and **Settings → Reset this computer** wipes the whole
  local server. So the desktop needs its own route: a **Recover an account**
  item in the app menu that asks for the account name and a new password and
  does what `ADMIN_PASSWORD_RESET` does, the second factor included. Whoever can
  start the app under that system account can already read its data folder, so
  this gives away nothing new. It must be offered only for the app's own local
  server, never for a remote one.

The specification is in [two-factor-spec.md](two-factor-spec.md).

### Sign-in security

Implemented; see [Accounts → Sign-in security](users.md#sign-in-security). The
notes below are the original proposal.

Raised by the owner on 2026-11-29, beside two-factor sign-in. What exists today
(`LoginThrottle` in `server/src/auth.ts`, the login route in
`server/src/routes/auth.ts`):

- Every failed sign-in is logged as WARN `Failed sign-in` with the name typed
  and the address; a refusal after repeated failures as `Sign-in refused after
  repeated failures`; API calls without a valid session as `Request without a
  valid session`; a wrong PIN or password at a profile switch as `Failed
  profile switch` and `PIN locked`. The only place to read them in the app is
  the log in **Settings → Diagnostics**. Statistics count traffic and activity
  only, and **Settings → Users** shows only when an account last signed in.
- Password and second-factor sign-in share an in-memory source limit and a
  limit per name at that source. Signed-in credential checks have a separate
  account limit. Pairing has start, poll and approval limits. Persistent bans
  and a cross-source sign-in lock are proposed below.
- An unknown name, a wrong password and a disabled account get the same answer
  in the same time, so guessing does not reveal which accounts exist. That must
  stay.
- The server sets no `trust proxy`. Behind a reverse proxy or Cloudflare Tunnel
  every request carries the proxy's address: the log names the proxy, not the
  attacker, and the throttle slows the whole household down at once.

What to build, in this order:

1. **The real client address.** A `TRUST_PROXY` setting (off by default) naming
   the trusted proxy, so the server reads `X-Forwarded-For` or
   `CF-Connecting-IP` only from it. Without this, a ban behind a proxy bans
   everybody, so the rest waits for it.
2. **An overview for administrators.** A *Sign-in security* section in
   Statistics, administrators only: failed attempts in the chosen period; a
   list of them with the time, the name typed, the address, the device, and
   whether the name is a real account (shown only to an administrator, never in
   the answer to the attempt); sign-ins from a new device or address; and the
   addresses trying most often. Kept in SQLite with changed-row writes and a
   bounded history.
3. **Automatic bans.** Beside the short slowdown, a longer lock: for example
   twenty failures in an hour from one address ban it for 24 hours, longer on
   repeat. A second, gentler limit per account keeps one name from being tried
   from many addresses; an account lock is temporary and shows in **Settings →
   Users** with an unlock button. Bans are stored, so a restart does not lift
   them.
4. **Manual ban and unban.** *Ban* beside any address in the overview, an
   address or a range (CIDR, such as `203.0.113.0/24`) added by hand, for good
   or for 1 hour, 24 hours or 7 days, with a note of who banned it and why; a
   list of bans with *Unban*. Where bans overlap, a permanent one wins, otherwise
   the latest expiry. An allow-list of addresses that are never banned,
   the home network by default. Safeguards: an administrator cannot ban the
   address they are connected from; private addresses are slowed, never banned
   automatically; and the
   [`ADMIN_PASSWORD_RESET`](configuration.md#account-fallback) boot and the
   desktop's **Recover an account** restore access within the scope of the
   authenticated recovery. The operator reset and desktop recovery of an
   administrator clear every ban and lock; desktop recovery of an ordinary
   account clears only that account's lock.
5. **Alerts.** Through [Notifications](#notifications): an automatic ban, a
   burst of failures, or an administrator signing in from a new address. Each
   ban is its own event; bans waiting for delivery, for example during quiet
   hours, arrive as one message with their count.

The [implementation specification](sign-in-security-spec.md) defines the proposed defaults, recovery rules, ntfy integration and acceptance tests.

### Device list

Implemented. The owner's idea of 2026-12-13, after the per-device source order
(0.7.242) and the device name. Consulted with Opus in a fresh context, DeepSeek
and Grok before building; the user guide is in
[Users and roles](users.md#signed-in-devices).

How it works (`server/src/devices.ts`, `server/src/routes/signed-in-devices.ts`):

- **A device key in the token.** A session token carries a device key `d`
  besides its `sid`. Renewal, a password change, a second-factor change and a
  profile switch issue a new `sid` but keep the key, so the row follows the
  device. A token from before this change uses its `sid` as the key.
- **Rows only from `/api/auth/me`.** A row appears the first time a device
  starts the app after signing in, which covers password sign-in, the second
  factor and pairing alike. Media requests from players never create one.
- **Validity at read time.** A row shows only while its account exists and is
  enabled, its `sid` is not revoked, its sign-in has not run out and the
  account secret is the one it was issued under (a short hash of it is
  stored). Nothing has to update rows at the many places that rotate a secret;
  the daily maintenance drops the dead ones.
- **Few writes.** The SQLite table `devices` (migration 26) is loaded into
  memory at start. A row is written when it appears, when its `sid`, account,
  secret or name changes, when its expiry moves by more than an hour, and on
  the first use of a new day. Last-seen time and address between those writes,
  and *Playing*, come from memory.
- **Names.** The web and the television send `X-Device-Name` (percent-encoded,
  empty when cleared) on every `/api/auth/me`; a request without the header,
  such as the desktop shell's own session check, leaves the name alone. A name from the list
  wins over the device's own; clearing it gives the device's own back. The
  description from the user agent is always shown beside it.
- **Sign out other devices** replaces **Sign out everywhere** on the account
  page. It needs the password and, with two-step sign-in, a code; it rotates
  the secret but reissues this device's cookie with the same key, keeps this
  device's push subscription, and warns that the Stremio addon link changes.
  The old `POST /api/auth/logout {everywhere:true}` stays for older clients.
- **Signing one device out** revokes its `sid` until the token's own ceiling
  (`m`), so a copied cookie cannot outlive the revocation, stops its playback,
  and removes the browser notification subscription the device saved (linked
  when it subscribes, or when the web checks its subscription at start).
- **Administrators** see every account's devices with addresses, sign one out,
  rename a child's devices and sign a whole account out (not their own).
- **Lost sign-in message.** The web and the television say that the device was
  signed out or its sign-in ran out when a stored session is refused.

Later, if wanted: per-device settings such as the source order edited from the
web, and a link to the list from the new-device sign-in notification.

### Security assurance and release supply chain

The application boundary is already unusually strong for a hobby project:
there is no addon-code execution, sessions are HttpOnly and revocable, roles,
2FA, sign-in bans, outbound DNS checks, secure mode and path/auth regression
tests are shipped, and CodeQL plus a fixed-vulnerability Trivy policy run in
CI. The remaining gap is proving that the exact bytes shipped are the bytes
tested and that every distributed platform has equivalent coverage.

This is assurance work, not a new product feature. Take it before describing a
release as security-hardened or production-ready.

1. **Make every workflow action immutable.**
   Pin every `uses:` entry by commit SHA, including `actions/checkout`,
   setup/build actions and release helpers, and keep the release version in a
   comment. Add a workflow linter such as `actionlint` and a GitHub Actions
   security scanner such as `zizmor`. Check explicit least-privilege
   `permissions`, `persist-credentials: false`, expression injection and
   untrusted PR data at every credential-bearing job.

   Done when CI rejects a mutable action reference, a dangerous workflow
   pattern or a permission wider than the job needs.

   Started on 2026-12-18: every `uses:` is pinned by commit SHA with the
   release in a comment, and `scripts/check-pinned-actions.mjs` parses every
   workflow and local `action.yml` and fails the CI `check` job on any tag or
   branch reference, or a container action without a sha256 digest;
   Dependabot keeps the pins current. Since then zizmor 1.33.1 runs in the
   CI `workflows` job and fails it on a finding, and CodeQL analyses the
   workflows (`actions`) beside the server and web. Its first run led to:
   no token left in any checkout except the snapshot update that pushes;
   read-only contents by default in the release and image workflows; no npm
   or Gradle cache restored into a release (the FFmpeg caches, keyed by the
   build script, stay); step outputs reaching the shell through the
   environment; and a seven-day Dependabot cooldown, which security updates
   skip. Since 0.9.5 actionlint 1.7.12 runs in the same job, pinned by digest,
   with shellcheck over every `run` step. It found a check that could never
   fail: a line starting with `!` does not stop a script, so the AppImage would
   have passed with its sandbox turned off. Still open: zizmor's `$/`
   self-repository syntax for the release path's reusable workflows (turned off
   in `.github/zizmor.yml` until a release can try it).

2. **Publish verifiable release artifacts.**
   Build with BuildKit SBOM and maximum provenance, generate SHA-256 checksums
   for images and installers, and attach GitHub artifact attestations for the
   exact workflow, commit and digest. Verify the manifest digest after the
   registry copy and make both the platform digests and the published index
   digest visible in the release notes. An OCI signature is useful only with a
   concrete verification step: choose keyless OIDC or a managed key, verify
   the signature in the release workflow or documented operator policy, and do
   not present provenance attestations as a substitute for that signature.
   The macOS app has its certificate. Sign the Windows packages when a maintainable one
   is available; until then, keep the unsigned label and publish checksums
   and attestations for the exact bytes users download. Any production release
   that includes an Android TV APK must have both its signing key and the
   expected certificate SHA-256 pinned; an unpinned APK is a release failure,
   not a warning. A release that intentionally has no APK must record that
   choice rather than treat an absent secret as one.

   Done when a user can trace a downloaded installer or image back to the
   source commit, workflow and digest, and every signature included in the
   release has a documented successful verification.

   Started on 2026-12-24: the images carry an SBOM and maximum provenance, and
   the release checks that both are there. `SHA256SUMS` and `SHA256SUMS-macos`
   cover every other attached file, GitHub attestations cover those files and the image index, and the
   release notes show the index and platform digests with the command to check
   them ([SECURITY.md](../SECURITY.md#checking-a-download)). The copy on Docker
   Hub has to have the same digest as the one on GHCR. A release without the
   signing key or the certificate pin fails before it publishes anything, unless
   `RELEASE_WITHOUT_APK` names its tag. v0.8.45 was the first release to run
   this. Checked on v0.9.0: the checksums, both platform digests and an
   attestation for every listed file and the image index are there. Still open: an image signature separate from the attestation, and
   signed desktop packages, which need certificates.

3. **Scan the release candidates and make the result a release gate.**
   Scan each exact amd64 and arm64 manifest that a release will publish,
   before its tags or GitHub Release are published. Scan a freshly built
   candidate only when that is the immutable artifact later published; never
   substitute a new build for a separate published digest. Record the scanned
   platform digests, the final index digest, scanner version and database
   version. If a registry copy changes a digest, verify and scan the resulting
   artifact before promotion.

   Keep the weekly scan as early detection, but also run the applicable
   security checks in the release path and make their success a prerequisite
   for publication. Add CodeQL or an equivalent reviewed scanner for Kotlin,
   Gradle dependency inspection and the dedicated workflow scanner from item 1;
   CodeQL is not a GitHub Actions workflow analyzer. This repository has no
   distributed Swift application, so do not add Swift scanning merely for the
   small banner-generator script; revisit that when native Swift product code
   ships. Keep the existing policy for fixable HIGH and CRITICAL findings.
   Record unsupported platforms and scanner modes explicitly in `SECURITY.md`;
   an excluded platform is a known gap, not a clean result.

   Done when a release fails if an included image was not scanned at its
   published digest, a required scan failed, an included APK lacks its
   certificate pin or differs from it, or a claimed signature cannot be
   verified. The evidence names which artifact or source tree was scanned and
   every deliberate exclusion.

   Started on 2026-12-24: `image.yml` scans both platform images at the digests
   it pushed and applies no tag unless `scripts/image-scan-gate.mjs` finds a
   clean scan for each one; the run summary records the digests, the scanner and
   the age of its database. The weekly scan uses the same version and policy.
   `SECURITY.md` lists what no scan covers. Releases since v0.8.45 have gone
   through this gate. Since 0.9.5 the libraries inside the Android TV app are
   scanned with the same policy for every change to the app, every week and
   before a release, and the weekly image scan builds arm64 too. The first run
   found CVE-2026-102554 in the Guava that Media3 brings along. The app reads no
   serialized Java objects, which is what the flaw needs; it carries a fixed
   version all the same.

   Still open: CodeQL for Kotlin. Looked at again on 2026-12-26 with CodeQL
   2.27.7, the newest release. It has no mode without a build for Kotlin, so it
   has to watch Gradle compile the app, and that release supports Kotlin up to
   2.4.2x while the app uses 2.5.0. Support for 2.5.0 was announced for 2.27.8,
   then withdrawn because it needed more work
   ([issue](https://github.com/github/codeql/issues/23167),
   [pull request](https://github.com/github/codeql/pull/23511)), and is not
   expected before January 2027. Going back to an older Kotlin only to be
   scanned is not worth it. In December the build also stopped earlier, when
   Gradle under CodeQL's tracer could not download the Kotlin Compose plugin;
   the reason was not found, and it is the first thing to check once 2.5.0 is
   supported.

4. **Write the threat model and request an adversarial release review.**
   Document assets, actors and trust boundaries for the browser, server,
   desktop/Android clients, addons, media servers, notification transports and
   release infrastructure. Include abuse cases for SSRF, DNS rebinding,
   cross-account ownership, revoked sessions, cache poisoning, secret leakage,
   malicious manifests and compromised CI. Then have an independent reviewer
   attack the current release with concrete counterexamples rather than review
   the author's summary.

   Done when the model names what is explicitly out of scope, the review either
   finds no blocker or lists reproducible blockers, and those blockers have
   regressions before the next release.

   Started on 2026-12-26: [the threat model](threat-model.md) is written. Every
   protection it names points to code or a test, and CI checks that the pointers
   still lead somewhere. On the same day a separate reviewer
   attacked the code of the clients and the release path, with a running server,
   a hostile addon and hand-made release inputs. Nobody got code to run, a cookie
   to leak or a foreign package to install. A malformed addon title that stopped
   the web and Kodi pages, two flaws of the launcher row on Android TV and four
   gaps in the release checks were fixed with tests in 0.9.6.

   Still open: the same kind of attack on the server itself (sign-in, roles,
   address checks, caches), which has not taken place, and a try of the clients
   on real devices.

5. **Keep application hardening current while doing assurance work.**
   `Strict-Transport-Security` is left to the reverse proxy: decided on
   2026-12-26, because only its owner knows what else runs on the name. The
   [guide](configuration.md#always-https-hsts) says how to turn it on. Keep CSP,
   secure-mode URL rewriting, rate-limit bounds, login/session expiry and
   dependency updates covered by regression tests. Re-run the complete browser,
   Docker, Android TV and packaged-desktop suites on the release candidate,
   not just the unit suites used during development.

   Done when the release evidence records test counts, scanned artifacts and
   any device/environment not exercised.

This work has no runtime version requirement until implementation. A docs-only
addition does not bump the package. Individual implementation slices follow the
repository PR and version rules, and any change to authentication, network
policy, path containment or release trust gets the strongest design review.

### Platform-enforced quality gates and test effectiveness

Repository instructions guide agents but none of them can guarantee that a
gate was run. On 2026-12-18 GitHub reported that classic protection on `main`
rejects force pushes and deletion and applies to administrators, but required
status checks were not enabled and the repository had no rulesets. A zero
general approval requirement is deliberate for this project and is not a gap;
the missing part is technical enforcement and protection of the gate
definitions themselves. Checked again on 2026-12-26: nothing has changed. A repository file cannot close that gap.

The existing measurements are useful but advisory: coverage runs on `main`
and on changes to its own configuration and uploads a report without a
threshold; `scripts/complexity-report.mjs` always exits successfully. The
following work turns selected measurements into platform-enforced gates.

1. **Make protected branches and release tags a platform rule.**
   Require a pull request on `main` and make the stable CI, CodeQL and relevant
   security results required checks. A required workflow must run for every
   pull request it protects rather than leave the merge waiting forever
   because a path filter skipped its job. Keep an explicit path for changes
   that do not need an expensive scan, but it must report the required
   context and must not turn a scanner failure into success. Retain protection
   for administrators and block force pushes and deletion. Ordinary changes
   still need no approving review; the separate review rule below is limited
   to changes that can weaken a gate.

   Protect production tags matching the release pattern from update and
   deletion. Only the release path may create or publish from those tags, and
   it must not do so until the required checks for the exact commit have
   passed. Keep the bypass list empty for ordinary implementation work and
   document any emergency authority separately.

   Done when a direct push, a merge with a pending or failed required check,
   and an update to a published release tag are all rejected. A release
   cannot bypass a failed required gate by creating another tag.

2. **Give release authority to a different identity and protect the gates.**
   The repository owner controls rulesets, secrets, signing keys, release
   environments and the workflow definitions that can reach them.
   Implementation agents use a separate identity that can write task branches
   and open pull requests but cannot change repository rules, push `main`,
   publish tags or read release secrets. Release publishing runs under a
   dedicated identity from a protected environment or workflow restricted to
   protected tags. Do not give implementation and release agents the same
   personal credential.

   Add path ownership for `.github/**`, the coverage and complexity scripts,
   future architecture configuration, package scripts that invoke them, and
   release or test configuration whose change could weaken a gate. Require
   the code owner's review only for those protected paths. An implementation
   agent may propose a change to a gate with its product change, but cannot
   supply the approval that makes the weaker gate effective.

   Done when negative checks prove that the implementation identity cannot
   push to `main` or a release tag, change protection, approve its own
   gate-only change or read release credentials. Every gate definition is
   covered by owner review, and a change to it is visible in the pull request
   before it can affect another result.

3. **Gate coverage on the behavior a change touches.**
   Run coverage for product-code and test changes in pull requests and keep
   the report beside the required check. Require tests for the changed
   executable lines and branches, and set the floor from a recorded baseline
   separately for the server, web, desktop and Android TV code; do not compare
   incompatible runtimes or use one repository-wide percentage. Do not count
   test code, generated output or translation catalogues as product coverage.

   Changed-code coverage avoids a penalty for untouched legacy code, while
   full coverage on `main` still shows long-term trends. For a small set of
   safety-critical modules, preserve branch coverage as well as line coverage;
   a critical branch must not lose its test merely because another file in
   the same pull request adds covered lines. A change that deliberately lowers
   a recorded baseline needs an explicit justification and reviewed baseline
   update.

   Done when an uncovered changed branch fails the required check and a
   pull request cannot pass by moving uncovered code to an otherwise covered
   file or by lowering the reported total without a reviewed reason.

4. **Use mutation testing to test the tests where a wrong branch matters.**
   Pilot mutation testing on small, deterministic modules where an inverted
   condition or dropped branch could expose another account's data, escape a
   path boundary, lose a persisted transfer, select the wrong source or
   corrupt a migration. Select a tool that works with the existing test
   runner and language before adopting it; a fast whole-repository mutation
   score is not a goal.

   Run a scheduled fuller campaign for the selected modules and a bounded
   changed-mutant check for pull requests that touch them. A new surviving
   mutant fails until a test kills it or a narrow reviewed waiver records why
   the mutant is equivalent or cannot affect the contract. Keep existing
   survivors in a visible baseline and do not suppress a whole module to make
   a change pass. Measure killed, survived, timed-out and uncovered mutants
   separately instead of reducing them to one headline percentage.

   Done when a controlled faulty implementation in each protected family
   makes the required mutation check fail, while an explicit test proves that
   the feature, permission or persistence boundary the mutant breaks.

### Architecture fitness checks

The complexity report records large files, route registrations, dependencies
and literal persistent-state paths. It is deliberately report-only: file
length and test counts are not architectural quality. The following checks
guard boundaries that have a reason and a stable owner; they do not impose a
repository-wide maximum size on a source file.

1. **Declare a small dependency model and check its direction.**
   Start with the existing modular monolith rather than inventing services.
   Declare the important domains and their allowed import direction in each
   workspace, including that route and interface code may call domain logic,
   domain logic may call its storage adapter, and a storage adapter does not
   import routes or the user interface. Check cycles between the declared
   modules and the package boundaries that matter. Treat type-only imports
   separately from runtime imports so the rule catches initialization cycles
   without banning a harmless type reference.

   Add a real forbidden dependency and a cycle as fixture tests before the
   check becomes required. When a current boundary is too entangled to fix
   in the same change, record that exact edge as a baseline violation; the
   rule stops new violations and each exception names an owning module and a
   reason. Do not turn every file into a module or add a new framework to
   satisfy the graph.

   Done when a new reverse dependency or important cycle fails CI, an allowed
   edge passes, and every existing exception is visible instead of silently
   excluded.

2. **Make ownership of persistent-data writes explicit.**
   Inventory the files and SQLite families under `DATA_DIR`, the recovery
   journals and other durable runtime state. Assign each one to the module
   allowed to write it; other domains use that owner's API and durable
   mutation boundary. The check must catch a raw write or migration path added
   outside the owner, including a new path assembled through a helper rather
   than a literal filename.

   This is an integrity rule for locking, migrations, recovery and
   acknowledgement, not a replacement for runtime authorization. Begin with
   the stores where bypassing the owner can lose data or desynchronise related
   records. Existing recovery and migration code that must access more than
   one family is an explicit reviewed exception. Do not force every existing
   module into one database or one generic repository.

   Done when a deliberate write from a forbidden domain fails, the intended
   owner passes, and a dynamic path cannot evade the check. The ownership
   inventory is also updated when a migration adds a persistent state family.

3. **Ratchet complexity on critical components instead of all files.**
   Measure function and module complexity, import fan-in and fan-out, and the
   size of the persistence and recovery responsibilities for the components
   the architecture marks as critical. Keep file length as context only, not
   as the gate. Exclude generated code and translation catalogues.

   Accept the measured baseline once. A change may reduce or stay within the
   established limit; crossing it requires extracting the behavior or an
   explicit reviewed ratchet update. Apply the limit to changed functions and
   the critical modules around them rather than freezing a whole file, so a
   safe fix to an unrelated line is not blocked by legacy structure. A raw
   number alone is not a reason to split cohesive code.

   Done when an added branch or dependency that crosses a critical limit
   fails with the responsible function or edge named, while a behavior-
   preserving extraction passes with the same tests.

4. **Detect changes to public contracts before clients drift.**
   Define a machine-readable contract for the public server routes and data
   shared by the web, desktop and Android TV clients. Keep persisted records
   and internal helpers out of that contract. Start with the routes that have
   several clients or write data: sessions and roles, settings, downloads and
   playback. Check request and response shapes, optional fields, enum values
   and documented error codes rather than formatting or TypeScript source
   text.

   A compatible addition may update the contract with cross-client tests. A
   removal or meaning change needs an explicit version or compatibility plan
   and a reviewed contract change. Generate a client type or validate a
   captured schema from the same definition where practical; a hand-copied
   interface is not the source of truth. The earlier `Download.pauseReason`
   drift recorded below is a concrete example of the failure class. The web
   now imports that server type, but an imported TypeScript alias is still not
   validation of the runtime response or a contract shared with Android TV.

   Done when a dropped field, renamed enum value or incompatible response
   fails the required contract check, an additive compatible change passes
   with its clients tested, and an intentional breaking change cannot update
   the snapshot without review.

The dependency, ownership, complexity and contract checks are required CI
results under the protected gate definitions above. A checker's tests include
both an allowed case and a deliberate violation. Suppression syntax and
baseline updates follow the same owner-review rule as the checker itself.

### Considered and declined

- Live TV and a programme guide (Stremio, Plex, Emby): a different product.
- Music, audiobooks and e-books (Emby, Jellyfin, Plexamp; Jellyfin 12 merged
  book support into the server).
- A public social network of lists, reactions and follows (Plex 2026).
- Anime episode renumbering and AniSkip (Nuvio): only if the household starts
  watching anime.
- Magnet links, `.torrent` files and Usenet as sources (Stremio desktop,
  Nuvio): the owner decided on 2026-12-03 not to handle torrents here beyond
  the existing Real-Debrid hand-off.

### Implementation risk

Where a mistake loses data, leaks access or needs real design, the strongest
model writes the specification and reviews the result, and preferably
implements it too. Elsewhere a cheaper implementer with a clear task is enough.

| Risk | Items | Why |
| --- | --- | --- |
| Strongest model throughout | Library bulk rename, guided library split, the system audit and refactoring, send to the television and watch together | Moving files on the NAS together with metadata, favourites and progress must survive a crash and never delete on uncertainty; real-time sync spans three clients. |
| Strongest model for design and review | Roles and library rights, changes on media servers, Trakt and Simkl, Plex as a media server, NFO files, the remote bitrate cap, notifications, automatic subtitle sync, two-factor sign-in, sign-in security | Tokens and two-way sync conflicts; writes on the NAS; telling LAN from remote; never revealing a title an account or a child may not see; audio alignment that must not make subtitles worse; a second factor or a ban that must never lock the only administrator out, and a client address that must not be taken from a header nobody vouches for. |
| Cheaper implementer | Finish time, progressive seeking, spoiler-safe Up next, interface scale, more ratings, subtitle styling on the TV, night audio, smarter Home rows, idle screen, collections, Home spotlight, media keys, addon order per resource, what Continue watching opens, subtitles after a skip back, still watching, a second subtitle and audio language, zoom and crop, the smaller player and library extras, episode ratings and season posters, list import |  Contained client or read-only server work with existing patterns to follow. |

## Engineering health

The current cross-application audit and refactoring assignment is in
[system-audit-refactor-agent-task.md](system-audit-refactor-agent-task.md);
its progress is in [system-audit-progress.md](system-audit-progress.md), and the next agent starts
from [system-audit-handover.md](system-audit-handover.md). It starts from the remaining reliability boundaries and treats the dated
file sizes and implementation notes below as historical evidence.

Status last recorded on 2026-10-07: the items below shipped in #304–#324 and
the branch audited then —
P0 H1–H3; P1 recoverable moves, copies and re-roots, the destructive-path,
security and playback audits with their fixes, DNS pinning, commit-aware
`state.json`, follow/queue crash tests and the backup guide; P2 the shared
download types, the library-operations and shutdown modules, the settings,
diagnostics and queue pages out of `App.tsx`, error categories with a
reference the interface shows, the complexity report and the review checklist.
Deliberately not done: moving the catalogue search out of `App.tsx` (search and
browsing share one loader, so a clean move would change request order) and
splitting `style.css` (its rules interleave by area). The text below is the
plan as it was written.

Storage update (2026-11-02): the JSON-first decision below was superseded by
#679; see [Storage](#storage). The inventory and separate-file descriptions
below describe the October audit, before selective SQLite migration.
Filesystem recovery and follow/queue reconciliation still cross domains and
are not made atomic merely by sharing a database.

Reviewed on 2026-10-04 against `main` at `b4b4c2a` (0.5.7). This section
validates the proposed refactoring/hardening plan against that revision; it
does not claim that the work below has shipped. The old local development
checkout was substantially behind `main` and was not used as the audit baseline.
On 2026-10-05 the PR was rebased onto `3b613fc` (0.5.8), the other agent's
JSON-first revision was reviewed and retained, and H1–H3 were reproduced again.
The file sizes and inventory counts below remain the dated audit snapshot.

Keep the modular monolith, explicit dependencies and one-command deployment.
The immediate order is **data-safety fixes → journalled, recoverable
operations → bounded structural refactoring**. Small isolated extractions may proceed
alongside safety work. CSS splitting is useful, but does not outrank a confirmed
persistence or destination-collision defect. Each item below is a separate PR
unless its invariant requires an inseparable change.

### What the proposed plan gets right, and what needs correction

| Claim or proposal | Verdict and repository evidence |
| --- | --- |
| `App.tsx` carries too much feature logic | **Confirmed.** 2,880 lines, including catalogue/search state, library workflows, queue UI, settings and diagnostics. `Player.tsx` (1,202 lines) and feature dialogs already exist; this is an incremental extraction, not a missing component architecture. |
| `style.css` is monolithic | **Confirmed.** 1,605 lines with interleaved overrides, Safari/safe-area rules and reduced-motion handling. Preserve cascade order as well as selectors; moving rules by feature can change behavior even without editing them. |
| `index.ts` should become a composition root | **Confirmed, partially underway.** 2,449 lines. Routes already live in `server/src/routes/`, and `server-start.ts` already binds the listener. Library mutation, artwork coordination, source resolution and lifecycle logic remain in the entry point. Extract those responsibilities; do not merely move route registration into another file. |
| Shared API contracts are needed | **Confirmed by drift.** `server/src/downloads.ts:PauseReason` includes `permission`; `web/src/types.ts:Download.pauseReason` omits it. Public jobs already strip private source fields in `publicJob`; share that DTO, not the persisted `DownloadJob`. No shared contracts workspace exists. |
| Download mutations need ownership review | **Largely covered already.** `routes/downloads.ts:requireOwnJob` guards pause/resume/retry/move/delete, with cross-owner and nonexistent-ID tests. Administrators deliberately act across owners. `DELETE /api/downloads` clears global completed history and is admin-only through `roles.ts`; it does not delete media. |
| Existing route tests prove the whole authorization boundary | **Only partly.** Download route harnesses exercise handlers; ordinary-user reorder passes that harness, while the full `roles.ts` allowlist excludes `/downloads/:id/move`. Decide and test the intended product policy through the real middleware before opening that route. |
| Queue restart/retry and filesystem safety need to be added | **Already partly implemented.** Restart resets checking/downloading jobs to queued; Range resume, storage/permission pauses, retry policy, destination reservation and random copy staging exist. Missing durability at side-effect boundaries is the issue. See `downloads.ts`, `library-transfer.ts`, `library-ops.ts` and their tests. |
| Follow-show scheduling needs auditing | **Now shipped, audit its real implementation.** PR #297 landed during this review: `follows.ts` persists daily discovery, episode intent, automatic downloads and queue reconciliation. The personal watchlist is a separate existing feature. |
| Desktop and Sonarr/Radarr are API consumers | **Different maturity.** Desktop ships and has a local backend lifecycle. The *arr adapter is a feasibility probe and specification, not a production integration. Keep its existing [delivery gate](arr-integration-spec.md). |
| Network restrictions and redaction need review | **Existing protections, targeted gaps to investigate.** `security.ts` validates addresses and redirects, strips sensitive cross-origin headers, and has tests; logger redaction and resource ownership exist too. DNS validation and fetch connection resolution are separate, so rebinding deserves a focused test; this audit did not demonstrate an exploit. |
| Defer SQLite migration for now | **Agree.** Cross-library relocation is a real cross-store invariant, but it also moves files, so it needs a journal and replay that no SQL transaction replaces. The confirmed defects are fixable in the existing stores; sample state sizes do not establish performance pressure. Runtime probes are encouraging but do not certify packaged desktop support. The migration's benefit has not been shown to outweigh its cost. See the [decision and its revisit triggers](roadmap-delivery-spec.md#local-sqlite-migration). |
| Formalize adversarial review and retain layered tests | **Useful, partly documented already.** Layered tests and an adversarial recovery campaign exist. Add missing failure cases and a focused high-risk review checklist to the existing workflow. |

File sizes measure physical lines, not complexity or performance. This audit
found no evidence requiring a DI framework, Redux, a CSS framework, services,
a broker or an external database.

### Confirmed failures and reproducibility

The following probes ran against the real queue/store classes in disposable
local directories. Download scheduling was stopped after `load()` to isolate
admission and persistence from network transfers. No real media or live instance
state was touched. These are observed behaviors, not hypothetical vulnerabilities.

| ID | Reproduction and observed result | Consequence / priority |
| --- | --- | --- |
| H1 | Run two `DownloadQueue.add` calls with the same owner/title/source via `Promise.all`, with an empty library. Both return distinct jobs with exactly the same target (`lib_d10ad10a/Race/Race.mp4`). | **P0:** admission checks span awaits without reserving the target. This proves duplicate destination allocation, not an end-to-end overwrite; add the transfer-level regression before claiming its exact damage. |
| H2 | Make `downloads.json.tmp` a directory, then call `addPending` for a new episode. The method returns a job, but `downloads.json` lacks it. Remove the obstacle and enqueue again: subsequent writes succeed. | **P0:** `save()` logs and swallows a failed write, so an acknowledged job can disappear after restart. The save chain is **not** permanently poisoned. |
| H3 | Write malformed JSON to the operations journal, then call `LibraryOps.load()`. The same file becomes `{ "version": 1, "jobs": [] }`. | **P0:** startup destroys recovery evidence. The existing corrupt-state test explicitly accepts continuing with an empty queue; it must change with the intended contract. |

The initial audit at `47f3f41` also reproduced cross-account deduplication (H4).
**Resolved in the final baseline:** PR #297 introduced owner-scoped direct, lazy
and torrent checks. Repeated direct/lazy probes now admit Bob's job independently;
the merged unit tests cover torrents, visibility and legacy ownership. Do not
reopen H4 as an outstanding fix. H1–H3 were reproduced again after the rebase.

Further **code-supported risks, not reproduced crash outcomes**: metadata
relocation is debounced across files, transfer publication precedes metadata
commit, and the operations journal does not record the staging path/publication
phase. `Store.update` now applies a change and writes it in one turn, taking it
back when the write fails, the way the download queue does since #304.
The shutdown path flushes several stores but does not call `queue.stop()` or
explicitly settle scan persistence; `followService.stop()` now waits for its
running pass and the writes it queued (#311, #318). These need defined failure
semantics and injection tests, not a claim that all current recovery is broken.

### P0 — Stop false success and ambiguous recovery

Status update (2026-10-05): H1–H3 shipped in PR #304 (0.5.10). Queue admissions
are serialized and reserve their target; `add`, `addPending`, `adopt`, removal
and clearing history resolve only after their own write and change nothing when
it fails (`err.queueNotSaved`); the queue, library operations, scan and
match-history loaders copy unparsable bytes to `<name>.damaged-*` and never
write over a file they could not read or preserve. `pause`, `resume`, `retry`
and `move` stay best-effort because the next start re-derives them. The text
below is the original contract, kept for reference.

1. **H1: reserve download admission and publication.** Serialize or atomically
   reserve the owner-scoped intent and library/target before asynchronous work.
   Keep physical destination exclusion global even when logical deduplication
   becomes per-user. Cover same-source double clicks, different sources with the
   same name, simultaneous library moves/downloads and pre-existing media/parts.
   Done when concurrent calls cannot share an unintended target and final
   publication cannot overwrite a different owner's file. Preserve the existing
   `library-transfer.ts` reservation rather than introducing a competing one.
2. **H2: acknowledge only durable mutations.** Separate admission/cancel/retry
   commits from best-effort progress snapshots. A failed commit must reach the
   caller; define whether uncommitted memory is rolled back or blocks execution.
   Cover failed write and rename, later recovery, response loss/repeated request,
   restart and shutdown with a pending write. Do not require an fsync per progress
   tick. Atomic rename alone is not a power-loss durability contract.
3. **H3: preserve unreadable journals.** Distinguish absent, malformed,
   unsupported-version and unreadable state. Preserve original bytes, block
   affected mutations and surface an actionable diagnostic. Test repeated starts
   without overwriting evidence. Audit download/scan/metadata loaders next;
   downloads currently attempt a `.bak` rename but ignore its failure. Reuse the
   fail-closed behavior already present in `FollowStore.load` rather than
   inventing another corruption policy.

Each fix lands with a store-level contract test: a failed commit reaches the
caller, an unreadable file is preserved, and concurrent admissions cannot
share an unintended target (duplicate intents may resolve to one job). Those tests stay valid whatever storage sits underneath.

### P1 — Recoverable filesystem and cross-store operations

The rule: when the app cannot tell **"the library is empty"** from **"the
library could not be read"**, it must not clean anything up. Uncertainty stops.
The cross-library artwork loss had exactly this shape; the library lifecycle
paths and the orphan sweep have been through it, the rest of the destructive
surface has not.

Keep the JSON stores. A [local SQLite migration](roadmap-delivery-spec.md#local-sqlite-migration)
was evaluated and deferred; its revisit triggers are recorded there. Cross-store
consistency comes from recording intent before effects and replaying it, which
filesystem work needs anyway.

Deliver in these boundaries:

1. **Commit-aware store updates.** Give `Store`, `DownloadQueue`, `FollowStore`
   and `LibraryMetaStore` one explicit contract: a mutation is acknowledged
   only after its write succeeds, and memory never runs ahead of a failed
   write unnoticed. Keep high-frequency progress coalesced and best-effort.
2. **Durable transfer phases.** Record operation ownership, staging identity,
   publication and source-cleanup phases in `library-ops.json` before each
   effect. Follow the existing
   [recovery contract](roadmap-delivery-spec.md#filesystem-safety-and-restart-recovery),
   including same-filesystem renames, cross-mount copies, partial failures and
   replay twice. Never delete an unproven destination or an unknown `.part` file.
3. **Journalled relocation.** A library relocation writes one intent record
   naming the source and destination keys, then updates both metadata files
   and every affected account's favourites and progress. Startup replays an
   unfinished record idempotently instead of leaving half the references moved.
4. **Remaining destructive paths.** File rename, move, copy, delete, bulk and
   cross-library operations across filesystems; artwork generation,
   replacement and cleanup; metadata binding after an external rename or a
   vanished file. Explicit preconditions, no swallowed errors, no success shown
   for a failure, and a domain-layer regression test for each case found.
5. **Backup scope, written down.** *(Guide shipped as [backup.md](backup.md), online backups and the locked and secret-free export in 0.8.8; the settings import preview in 0.8.39.)* `backup.ts` exports settings and addons and
   remaps library roots; it deliberately carries neither accounts nor media.
   Document which state must be preserved (favourites, resume state, metadata
   bindings, download settings), which is verified rebuildable cache, and how
   addon URL secrets are handled. The target is a restore preview that
   validates before mutation. A full-instance restore from the app is a separate
   operation: [backup-restore-spec.md](backup-restore-spec.md).

**Follow/queue reconciliation:** preserve the newly shipped owner-aware policy,
reserved episode intents, adoption of manual jobs and completion/removal guards.
The follow intent and its queue job commit to separate files. Preserve the
existing stable intent key and reconcile its job linkage on startup; extend
that mechanism where fault injection proves a gap. Test a crash after reserving, enqueueing, adopting,
completing and clearing history, plus revocation during discovery. Reuse the
existing follow tests; do not rebuild a scheduler or reopen the fixed H4.

Document the queue's actual states (`queued`, `waiting`, `checking`,
`downloading`, `paused`, `completed`, `failed`) and its transition/side-effect
table alongside these tests. Removing a download is not a persisted `cancelled`
state; library operations have their own different status model. Cancellation,
clear-history and deleting media must remain distinct.

### Persistent-state inventory and consistency boundaries

Paths below are relative to server `DATA_DIR`. Eleven JSON path families currently
exist in these stores, including two cache indexes; `library/<id>.json` expands
per library. This is not a count of all files on disk.

| Path / implementation | Meaning and recovery treatment |
| --- | --- |
| `state.json` / `Store` | Accounts, secrets, grants, libraries, settings, per-account favourites/progress/watchlist/search. Authoritative; never replaced by an empty state on a read failure. |
| `downloads.json` / `DownloadQueue` | Owned jobs, sources, destinations and recovery state; contains private URLs. Admission and status changes must be acknowledged only once written. |
| `follows.json` / `FollowStore` | Series subscriptions, discovered episodes and durable automatic-download intents. Reconcile with the queue on startup, including skip/retry state. |
| `library-ops.json` / `LibraryOps` | Mutating operation intent and results. Add per-item recovery phases; preserve on a malformed read. |
| `library-scan.json` / `LibraryScan` | Scan progress and remaining work. Explicitly reconcile interrupted work; do not silently declare it complete. |
| `library/<id>.json` / `LibraryMetaStore` | Manual/automatic matches and suggestions. Preserve manual decisions and library-relative keys. |
| `library/episodes.json` / `LibraryMetaStore` | Shared episode metadata. Establish which fields are rebuildable before treating any as cache. |
| `stats.json` / `Stats` | Historical traffic aggregates. Preserve; coalesce high-frequency updates. |
| `activity.json` / `ActivityLog` | Bounded per-user activity history. Preserve retention and access rules. |
| `images/index.json` / `ImageProxy` | Remote-image URL mapping/cache index. Separate from authoritative state; audit secret handling and rebuild behavior. |
| `artwork/index.json` / `ArtworkCache` | Artwork cache bookkeeping. Do not infer that user-provided or local artwork itself is disposable. |

Desktop also owns `connection.json`, `local-settings.json`, `shell-prefs.json`
and `window-state.json`, plus Electron-managed session storage. Those settings
are independent of server state. Remote desktop clients use the server API,
never shared state files.

Required reconciliation cases: a library relocation changes source
and destination bindings plus all affected users' favourites/progress; account
or grant changes invalidate sessions and queued work; a completed download
publishes a file and triggers metadata/statistics; reroot/disable/remove changes
library state while workers may still hold paths; follow intent and queue jobs
currently commit separately. Define the journal record and the replay for each
before changing its store.

### P1 — Security, playback and lifecycle boundaries

Audit the full authentication/role/ownership chain, including read routes that
serve private data, not just mutation verbs. Preserve indistinguishable foreign
and missing IDs, administrator policy and post-await permission checks. Cover
account deletion/revocation during work and library removal during transfers.
Use the existing `assertStillAdmin` and queue owner checks; do not reject the
state-reconciliation half of a filesystem operation after its files moved.

Network work should test address changes between validation and connection,
redirects, allowed-private-host configuration, timeouts and credential
redaction. Path work should test symlink changes and missing/unmounted roots at
the actual mutation boundary. This is a focused audit backlog, not a security
certification or an assertion that every route is vulnerable.

Playback already has serialized operations, orphan cleanup and seek recovery.
Extend tests around owner revocation, disconnect, hardware fallback and shutdown.
FFmpeg belongs to a session or a bounded cleanup period; closing one HLS segment
request must not kill a healthy conversion. Test desktop switch/quit with the
local backend as well as server shutdown. Keep physical iOS/Synology checks for
behavior that browser mocks and the local test machine cannot prove.

### P2 — Bounded refactoring

| Separate PR | Boundary and acceptance gate |
| --- | --- |
| Extract settings/diagnostics from `App.tsx` | Start with existing named subcomponents; move their state and polling with them. Preserve refresh/cancel behavior and translated wording. No large prop bag exposing unrelated app state. |
| Extract catalogue/search orchestration | Reuse `live-search.ts`, `search-suggestions.ts` and `search-scope.ts`; move feature state/effects next. Test stale responses, cancellation on navigation and per-account history before moving the next feature. |
| Split CSS by responsibility | Move one coherent block at a time with explicit import order. Preserve overriding rules, feature media queries, Safari comments, safe areas and reduced motion. Run the existing visual matrix once after functional checks; no framework or redesign. |
| Extract library application operations from `index.ts` | Give move/delete/artwork/reconciliation explicit dependencies and domain tests. Reuse route modules. Then extract lifecycle/configuration composition with startup/shutdown tests; avoid import-time environment surprises in the desktop backend. |
| Pilot shared download API contracts | Share public request/response DTOs and runtime input validation for this boundary. Resolve the `permission` pause reason drift. Prove private URLs/tokens cannot serialize and update container/desktop staging to include the workspace. No blanket move of domain models or mandatory validation framework. |
| Extend error classification | Reuse `AppError.messageKey` and existing `ResourceError.code`; add compatible categories/retry disposition per the [error contract](roadmap-delivery-spec.md#errors). Do not change HTTP behavior silently in an extraction. |

Desktop `main.ts` (1,802 lines), `playback.ts` (1,329), `downloads.ts` (1,600)
and `library-match.ts` (1,443) also deserve boundary reviews when touched.
Do not turn file size into a requirement to split working code arbitrarily.

### Verification and maintenance gates

Rebase verification on 2026-10-05 (`3b613fc`): `npm test` passed (server 1,414
passed / 3 skipped, web 431, desktop 270); `npm run build`, H1–H3 probes and
relative documentation links also passed.

Baseline verification on the original audit checkout: `npm test` passed (server 1,385
passed / 3 skipped, web 418 passed, desktop 270 passed); `npm run build` passed
with the existing large-chunk warning. Node was 26.8.1 on this machine, not the
Node 22 container runtime. The isolated probes above also passed their
assertions about current failure behavior. E2E, Docker deployment, power-loss,
physical NAS/iOS and packaged Electron validation were not run for this docs-only
audit; passing unit tests does not prove those environments.

For implementation, keep the [existing test layers](testing.md). Add a failing
regression at the lowest useful layer, then verify the fixed invariant. Use
controlled barriers/fault injection, with only a few real process-restart
journeys for boundaries unit tests cannot establish. Runtime changes still
require build, applicable tests, local Docker startup and `/api/status`; UI
changes get visual verification at the end. Follow repository version/PR rules.

A high-risk change needs a recorded adversarial review after implementation:
actor/resource authorization, two concurrent callers, failure before/after each
side effect, repeat request, restart/replay, secrets and abort/cleanup ownership.
Add this focused checklist to the existing contribution/review workflow in a
separate rules PR. It need not require five agents or five reviews.

Add a lightweight, report-only complexity script after the safety work. Baseline:
131 `app.get/post/put/patch/delete/head/options` registrations across production
server source (including the SPA fallback, so **not 131 API endpoints**);
92 server, 43 web and 23 desktop unit-test files; 48 web/desktop E2E spec files;
1/4/0 direct runtime dependencies in server/web/desktop manifests respectively
(Electron is a packaged runtime listed under dev dependencies). Report largest
production TS/TSX/CSS files and persistent-state families, then compare trends;
exclude generated output and translation catalogues from complexity alarms.
Do not fail CI on arbitrary LOC/test-count thresholds. Measure scan latency,
FFmpeg concurrency and render cost before proposing performance changes.

Keep the existing [maintenance measurement contract](roadmap-delivery-spec.md#maintenance-measurement):
track invalid/duplicate issues, independently caught defects, human decisions,
regressions and flaky tests. Green CI and model agreement are evidence, not proof.

## Jellyfin and Emby libraries

Implemented for web, desktop and Android TV. The
[implementation specification](media-server-libraries-spec.md) owns the scope,
provider boundaries, acceptance criteria and suggested delivery stages.

- Administrators connect Jellyfin/Emby accounts, select their remote libraries
  and grant each library to local users. Users do not need remote logins.
- Remote libraries appear in Library, search and Home. Confidently matched
  movies/episodes also appear as sources alongside local copies and addons.
- All media flows through our backend proxy. The remote server provides original
  media; our existing playback planner/FFmpeg handles client compatibility.
- History and favourites remain local and per user. Do not merge household
  activity into the shared remote account's history. The one exception, since
  0.8.76, is an account an administrator picks, whose marks are sent to the server.
- Verify offline resume with two local accounts on a real Plex or Jellyfin library.
  Since 0.9.79 the phone updates the app account. It does not replay a live session
  upstream. Consider provider writes only for the designated account after checking
  how to detect newer provider activity, revoked access and duplicate delivery.
- Nothing on the server changes unless an administrator allows it for the
  connection. Since 0.8.74 titles can then be deleted, identified, moved and
  renamed there by accounts with the right to do so. See
  [Accounts](users.md#deleting-on-a-media-server).

The [repository analysis](media-server-libraries-analysis.md) and
[delivery tasks](media-server-libraries-tasks.md) record the read-only boundary
and sequential implementation. Original-media access, external SRT subtitles
and history isolation are verified against local Docker instances of both
products. Remote-source copying into local libraries is implemented. Remote transcoding,
direct client connections and reading the server's history remain outside the
integration's scope. Nuvio is an architectural reference, not a compatibility guarantee.

### Next media-server work

The active verification block covers production-path Jellyfin/Emby playback and
large-library behavior under latency, interruption and restoration. Keep measured
real-provider results separate from simulated transport and browser results.
The [request audit](media-server-request-audit.md) records measured navigation
costs. Its first recommendation has shipped: ordinary detail and version reads
are shared for thirty seconds, while matches, revalidation and download proofs
still read fresh (`METADATA_TTL_MS` in `server/src/media-server-manager.ts`).

Shipped since this list was written: season and whole-series copying (0.7.0;
see [Done](#done)) and one source chooser inside the web/desktop player, with
local, Jellyfin/Emby and addon rows (`web/src/library-sources.ts`).

Recorded follow-ups, not part of this verification block:

- Copying a hand-picked selection of remote items that is not one season or
  one show, and bounding the upstream transfers of a large batch.
- App-local manual catalogue matching for unidentified remote items, without
  changing the provider metadata; use the match for enrichment and addon sources.
  Since 0.8.75 such a title can be identified on the server itself where changes
  are allowed, so this matters only for servers that stay read-only.

### Unified source selection and administrator-managed profiles

Partly shipped: administrator-managed download rules and their use in season and
whole-show downloads and follows are in place (see [Done](#done) and
[Download rules](downloads.md#download-rules)). The specification and the delivery plan
remain the reference for the stages still open. The [architecture specification](source-selection-spec.md) separates
provider acquisition, ranking and selection intent (including the remembered/current stream).
Only administrators create, edit or delete instance-wide source-selection profiles; users select
them. Existing follows and jobs retain versioned policy snapshots. The
[test-first delivery plan](source-selection-tasks.md) requires characterization coverage before
refactoring, then a first usable download/follow slice with server-defined recipes. Interactive
acquisition, admin CRUD and remote automatic downloads have explicit dependencies rather than one
serial release train. Local-copy checks cover only this application's libraries, not Jellyfin/Emby. These are source-selection recipes, separate from the
account/household profiles below.

## Later

### Access and multi-instance

- Richer profiles beyond the initial kids mode: several profiles under one
  account and optional age-aware filtering where trustworthy metadata exists.
  Fast switching is covered by [Profile switching](profile-switching-spec.md),
  where a profile is an account.
- Configurable LAN IP/host for the running container. The web client should try
  that address first so playback on the home network does not hairpin through a
  reverse proxy or Cloudflare Tunnel. Fail closed: never treat an unauthenticated
  LAN probe as an open door.
- Remote client mode: another instance (Docker or native) can use this one as the
  download/playback server, including an instance published behind a Cloudflare
  Tunnel with explicit auth.

Do not expose the app directly to the internet. An HTTPS reverse proxy or a VPN
remains the rule; the cookie is only `Secure` when the server sees HTTPS.

### External automation

- *arr integration can expose installed Stremio addons as a source of results
  and hand matching jobs back to Stremio Offline as a download client,
  especially for HTTP sources that the existing *arr ecosystem does not handle
  well. Keep this behind the household UX and reliability work above: it is a
  useful power-user integration, not a prerequisite for the core product. The
  [bridge specification](arr-integration-spec.md) and
  [execution plan](arr-integration-agent-task.md) own its contract. The protocol
  probe proves feasibility, not production readiness; automatic search is not
  continuous release discovery, and RSS remains a separate milestone.

### Packaging

- The one-compose install path exists: `compose.pull.yml` pulls the GHCR image
  and is uploaded to Container Manager as it is ([README](../README.md)).
  Nothing is open here.

### Tests

Stream sorting and filtering is still checked by hand against real addon
payloads. The screenshot matrix and the viewport projects are described in
[Testing](testing.md).

The suite is strong and should stay cheap to keep. When it starts costing more
than it catches, the things to look for are an end-to-end test proving something
a domain test already proves, a screenshot baseline that breaks on unrelated
changes, and a wait on a sleep where an observable condition exists. A flaky test
is a defect, not weather.

## Out of scope unless revisited

- A local torrent engine on the NAS.
- Playing an uncached torrent in the player while Real-Debrid is still leeching.
- AllDebrid, Premiumize, or a second debrid provider before Real-Debrid is in
  daily use.
- Parsing the API token out of a Torrentio (or other addon) manifest URL.
- Building the image on every push. Revisit after features land through pull
  requests instead of bursts on `main`.
