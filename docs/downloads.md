# Addons and downloads

## Adding an addon

In **Settings → Addons**, paste a full `manifest.json` URL. A catalog manifest supplies
movies, series, and metadata. A source manifest supplies streams or subtitles.
One manifest can do both.

On first start the official **Cinemeta** (catalog and metadata) and
**OpenSubtitles v3** (subtitles) addons are installed. Cinemeta supplies
essential library metadata and cannot be removed, disabled or changed to a
stream-only role. Other addons, including OpenSubtitles, can be disabled or
removed; deliberately removed optional addons are not restored on restart.

### Search scopes and addon settings

Search all addons, one addon or one searchable catalogue. Turning off
**Include in the shared search** leaves an addon out of the search across all
addons; you can still select it explicitly. Selecting a catalogue also selects it for
browsing after the search is cleared.
Turning off **Show on Home** keeps an addon's titles off the Home page, its
half-watched titles and next episodes included. **Show in Continue watching** does
the same for the Continue watching list. The stored positions are kept.

The addon settings dialog holds its role, visibility and storage rules.
Replacing its manifest URL preserves order, enabled state and save rules.
Enabled manifests refresh on the interval in **Settings → Addons**, or on demand
with **Refresh manifest** or **Refresh manifests**. Identification has separate
[provider rules](library-metadata.md).

### Real-Debrid and other debrid services

Personalized addon URLs configured for Real-Debrid still work: if the addon
already returns HTTPS, the app plays and downloads it like any other HTTP
stream. The sensitive part of the URL is hidden after you save it.

A raw torrent (`infoHash` or magnet, no HTTP URL) needs an API token in
**Settings → Services and notification channels → Real-Debrid**. The token is verified against a premium account
before it is stored, hidden in the UI, and treated as a secret in the backup.
The app never runs a torrent engine. Real-Debrid fetches the torrent on its
servers; this app then pulls the unrestricted HTTPS file through the existing
queue.

- **To library** on a torrent creates a waiting job (`Čeká na Real-Debrid`).
  That is what starts caching on Real-Debrid. When they report the file
  downloaded, the job becomes a normal HTTP download — no second click.
  Waiting jobs do not take an HTTP slot.
- **Play** and **To device** stay off for a raw torrent. They would only kick
  off caching and then fail. Play the file from the library once it has landed.
- Without a token, torrent rows are hidden and the empty list points at
  Settings.

A season, a whole show or a followed series is queued as lazy jobs (see
below), and those use a torrent only as a fallback: when no HTTP source matches
and a token is set, the job picks a torrent from the listing, waits for
Real-Debrid the same way, then downloads the link it returns. Strict audio is
never satisfied by a torrent, because its tracks cannot be read before the file
exists; an episode needs a torrent that names its file, and a file Real-Debrid
reports as a different episode is rejected and the next source tried.

AllDebrid, Premiumize, and scraping the token out of a Torrentio URL are out
of scope.

## The download queue

The queue survives a restart, resumes a `.part` file with HTTP Range, and
supports pause, resume, retry, reorder, remove, and 1–8 concurrent downloads.
Removing a finished job from history does not delete the file.

### Downloads page

The web queue groups jobs into needs attention, active, queued, paused and
completed sections. Search and filters narrow each section, while row details,
per-job actions and device transfers remain available in place. Selecting rows
opens a persistent bulk-action bar for pause, resume, retry, removal and, for
administrators, moving the selected queue block to the top or bottom.
The bar always stays one row: wide windows show each action as an icon with
its label and count, narrower ones drop the labels, and a phone moves the two
reorder actions into the bar's **More** menu.

A source that dies mid-transfer is retried from the partial file; a full disk
pauses the whole queue and starts it again when space is free. Once a transfer
is moving again, the retry budget is restored.

While a job waits for its next try, the other queued jobs of the same source
host wait with it, so an outage there does not use up the retries of a whole
series; jobs from other hosts go on. Pausing the waiting job lets the rest of
its host continue at once. When the server itself has no internet connection,
jobs wait for it without spending any retries, one per host asking again every
half a minute, and sources on the home network keep downloading.

**Settings** choose how many files download at once overall and how many from
one source. Providers usually cap concurrent connections and kill or starve the
extras, so one transfer per source is the safest default.

### On iPhone and iPad

The [iPhone and iPad app](ios-app.md) has its own section in **Downloads**.
It shows the playing time of saved files and when the phone last finished syncing.
You can [pack a trip](ios-app.md#a-trip) or [remove watched copies](ios-app.md#checking-space-and-removing-watched-films).
Protected online sources are for streaming only.

### How a download moves through the queue

These are the states the server actually stores (`DownloadStatus` in
`server/src/api-types.ts`, driven by `server/src/downloads.ts`), not a wish
list. A job is in exactly one of them at a time; `paused` carries a reason that
says who or what is holding it.

| State | What it means |
| --- | --- |
| `queued` | Admitted, waiting for a free slot or for its retry delay. The source and the file name are chosen when it starts. |
| `waiting` | A raw torrent, or a lazy job that resolved to one: Real-Debrid is fetching it. Waiting jobs do not take an HTTP slot. |
| `checking` | A lazy job (a season, a whole show or a follow rule) resolving its source: asking the chosen addons and probing candidates. Only a job that has no source yet starts here. |
| `downloading` | Bytes are moving: an HTTP transfer, single or segmented, or a playlist being assembled with FFmpeg. |
| `paused` (`user`) | Paused by a person, or a pause that was requested while a transfer was in flight. |
| `paused` (`storage`) | A disk filled up. The whole queue halts until every halted job's disk has room again. |
| `paused` (`library`) | The library the rule or the chosen destination names is switched off, read-only or away; a removed library waits with a deadline. |
| `paused` (`permission`) | The account behind the job may no longer queue downloads. Its place is kept for when the right returns. |
| `paused` (`schedule`) | The configured download window closed while the job was running. Its partial transfer is kept for the next window; a person, storage or an access rule can still hold it separately. |
| `completed` | The transfer finished and the file was published into the library. |
| `failed` | The job gave up: an error that will not get better, or the retry budget is spent. |

### Bulk actions

`POST /api/downloads/actions` applies `pause`, `resume`, `retry` or `remove` to
up to 1000 jobs and reports each result. A job is acted on only when its current
status fits the action:

| Action | Eligible statuses |
| --- | --- |
| `pause` | `queued`, `waiting`, `checking`, `downloading` |
| `resume` | `paused` |
| `retry` | `failed` |
| `remove` | any status |

An account may act only on its own jobs; an administrator may act on every job.
A job owned by another account and an id that does not exist both answer
`notFound`. Other ineligible jobs answer `skipped`.

`POST /api/downloads/reorder` moves a block of jobs to the `top` or `bottom`
of the queue in one write, keeping the block's current queue order. Unknown ids
are ignored. Reordering is administrator-only.

| From | To | Trigger | Side effects |
| --- | --- | --- | --- |
| — | `queued` | **To library** on an HTTP source; a lazy job (season, show or follow) is admitted | The job is saved with the queue in `application.sqlite` (`downloads.json` without SQLite); a direct job claims its file name now, a lazy one when it resolves. |
| — | `waiting` | **To library** on a raw torrent (magnet or `infoHash`), with a Real-Debrid token set | Caching starts on Real-Debrid; nothing is downloaded yet. |
| — | `paused` (`library`) | The rule names a library that is off, read-only or away at admission | The job is stored paused instead of failing; it resumes by itself when the library is back. |
| `queued` | `checking` | The queue reaches a lazy job that has no source yet | The addons are asked and the candidates are probed. |
| `queued` | `downloading` | The queue reaches a job whose source is already known (a direct job), or `checking` just resolved one | The transfer opens; a `.part` file is created to receive it. |
| `checking` | `downloading` | Source resolved to an HTTP stream | The `.part` is opened and the name is claimed. |
| `checking` | `waiting` | Source resolved to a torrent (an `infoHash` with no URL) | The job waits for Real-Debrid like a manual torrent. |
| `checking` | `failed` | No usable source, or every candidate failed | Nothing is on disk yet; the job stays for Retry. |
| `waiting` | `queued` | Real-Debrid reports the file downloaded | The unrestricted URL fills in; the job becomes a normal HTTP download. |
| `waiting` | `queued` | Real-Debrid gave up but the job is a lazy rule with more sources | The source and target are cleared and the `.part` and subtitle `.part` are deleted; the next source is tried. |
| `waiting` | `failed` | Real-Debrid is missing the token, the torrent has no `infoHash`, it resolved a different episode, or it timed out (a manual torrent) | The job stays, with the reason, for Retry. |
| `downloading` | `completed` | The transfer finished intact | The `.part` is renamed into the library (the subtitle `.part` becomes a `.vtt` sidecar); the file is published; the failure and retry fields are cleared; the library caches are refreshed and a follow that queued the job is told it finished. |
| `downloading` | `queued` | Dropped connection, within the retry budget | The `.part` is kept and the job waits out a delay; the budget is restored once 50 MiB has moved again. |
| `checking`/`downloading` | `queued` | The server has no internet connection | No retry is spent; the job tries again every half a minute, and the source is looked up again once the connection is back. |
| `downloading` | `queued` | The source advertised byte ranges and then ignored them | The segment plan is abandoned and its `.part` deleted; the next attempt runs over one stream. |
| `downloading` | `queued` | A lazy job's source failed and other candidates remain | The `.part` and subtitle `.part` are deleted, the source and target cleared, and the next source tried. |
| `downloading` | `paused` (`user`) | **Pause** on the row, or a pause requested mid-transfer | The transfer is aborted; the `.part` is kept and resumes from its offset. |
| `downloading` | `paused` (`storage`) | A write hits a full disk | The whole queue halts, and the halted rows resume together once every disk they write to has room. |
| `downloading` | `paused` (`library`) | The target library went away or its record is gone | The transfer stops; the `.part` is kept and the job waits for the library, with a deadline for a removed one. |
| `downloading`/`checking` | `paused` (`permission`) | The account behind the job is disabled, or loses the right to queue it (its download permission revoked, or a source addon or library it used withdrawn) | The job drops out of the running set but keeps its place; Resume re-checks the right. |
| `downloading`/`checking` | `paused` (`schedule`) | The configured download window closes | The transfer is aborted; its `.part`, received size and segment offsets are kept. |
| `downloading`/`checking` | `failed` | An error that will not get better, or the retries are spent | The `.part` is kept, so Retry can resume where it stopped. |
| `paused` (`user`) / `failed` | `queued` (or `waiting` for a torrent) | **Resume** / **Retry** | The job re-enters the queue; Retry clears the retry counter and re-reads the rule's selection. |
| `paused` (`permission`) | `queued` | **Resume** once the right is back | The right is read again; a job that is still refused stays paused. |
| `paused` (`library`) | `queued`/`waiting` | The library is usable again (checked on a timer) | The job continues where it was; a removed library past its deadline falls back to the default for its kind. |
| `paused` (`library`) | `failed` | A chosen destination library is gone past its deadline, or no library takes the kind | A destination picked by hand is never redirected; a rule with no home fails rather than landing somewhere unasked for. |
| `paused` (`storage`) | `queued` | The disk has room again | The whole halted group resumes. |
| `paused` (`schedule`) | `queued` | The next download window opens, or **Download now** is chosen | The job waits for a free slot; **Download now** also makes that one job exempt from later window boundaries. |
| `queued`/`waiting`/`checking`/`downloading`/`paused`/`failed` | — | **Remove** on an unfinished job | It leaves the queue; its `.part` and subtitle `.part` are deleted; a follow that queued it records a skip. |
| `completed` | — | **Remove** on a finished row | Only the history row goes; the published file stays. |
| any unfinished | — | The owning account is deleted | Its unfinished jobs and their `.part` files are removed; completed files stay in the library. |

Three things are easy to confuse with a state but are not:

- **Removing a job is not a state.** The row leaves the queue; an unfinished
  job's `.part` (and any subtitle `.part`) is deleted with it. There is no
  persisted `cancelled` state.
- **Clearing history removes only `completed` rows** and never touches the
  media already in the library.
- **A restart turns `checking` and `downloading` back into `queued`.** A
  `waiting` job resumes polling Real-Debrid, a `paused` job keeps its reason (a
  storage halt is rebuilt), and every `.part` is kept, so the transfer resumes
  by Range from where it stopped.

### Download window

An administrator can set a local wall-clock window in **Settings → Downloads**.
Outside it the queue starts no new transfer, and a running single-stream or
segmented transfer pauses with reason `schedule`; its `.part`, received bytes
and segment offsets are kept. It continues by itself when the window opens
again. A window whose start is later than its end crosses midnight.

The times use the server process's time zone, shown next to the setting. The
queue compares the current local hour and minute on a short timer, so daylight
saving changes simply make the same wall-clock window run for one hour less in
spring or one hour longer in autumn.

**Download now** marks one waiting job as exempt, starts it even while the
window is closed and keeps it running through later closing boundaries.
Concurrency limits still apply. A job paused by a person remains theirs; the
window never resumes it. `waiting` jobs are untouched because Real-Debrid has
not sent bytes to this machine yet; once one becomes `queued`, it follows the
same window rules. A playlist assembled by FFmpeg has to restart from zero
after a window pause because playlists never resume from a partial offset.

### Speed limit

An administrator can cap the queue in **Settings → Downloads**, in Mbit/s.
The cap is one budget shared by every transfer the queue runs at the same
time: all jobs, and all segments of a job. Playback is never limited. Changing
the cap applies to transfers that are already running, within about a second,
without restarting them.

The limit covers ordinary HTTP sources, Real-Debrid links once they are
ordinary HTTP, and Jellyfin or Emby remote copies, which use that same
single-stream path. It does not cover device transfers (the server sending a
file to a browser) or Real-Debrid's own remote caching while a job is
`waiting`. A playlist assembled by FFmpeg is not limited either: FFmpeg reads
the playlist through the server's internal address, and there is no per-byte
hook on that path.

### When the queue finishes

A queue run starts when work becomes active and ends when nothing is left that
can continue on its own. Jobs waiting in the queue, downloading, checking, or
paused for storage or the download window keep the run open. Pauses set by a
person, a missing library, or a missing permission do not: they wait for
something outside the queue.

When a run finishes, every account whose jobs completed or failed gets one
in-app notice with its own counts. The notice also names that account's jobs
that are still paused for a person or an outside change. It appears on the next
page load as well, stays available for 24 hours, and is never written to disk.
Jobs removed after finishing still count because ownership is captured when
the run ends. Each account keeps its own latest notice, so a later run that
only touched somebody else's downloads does not take an unread one away; an
administrator sees the latest run over everybody's jobs.

### Seasons and whole shows

**To library** on a single source saves exactly that file. Downloading a season
or a whole show, or following a title with automatic downloads, does not pick
files up front: it asks which **download rules** to use and where to save the
files, and each episode enters the queue as a small job that carries those rules.
Only when an episode reaches the front does the queue ask the addons for current
sources and choose one.

A show of your own library offers both beside its seasons too, once it is
[matched](library-metadata.md). Episodes the show already has are skipped, and the
new ones go into its folder unless you pick another place. When you may not save to
that library, the window opens with the place you used last. Web and desktop; the
apps for televisions open such a show in the catalogue's detail, which has the same
buttons.

### Missing films of a series

The detail of a film that belongs to a series shows every film of that series
and where you can play it. When some are in none of the libraries you may see,
**Download missing films** beside the heading of the row lists them, all ticked.
Untick the ones you do not want, choose the [download rules](#download-rules) and
the place to save, and confirm with **Add to queue**. Nothing is queued before
that.

The same window says why other films are not offered:

- the film is not released yet,
- it is already in your queue or downloading,
- one of the libraries could not be checked, so the film may be there after all,
- it has no IMDb ID, so no addon can be asked for it.

Each film becomes one download whose source is chosen when its turn comes, as
with a season. A library file the app has not matched to a title is not
recognised as part of a series, so
[match it](library-metadata.md) first or its film is offered as missing.

The button is shown on the web and in the desktop app to accounts that may
download. On Android TV the row shows the same states, and a missing film is
downloaded from its own detail.

### Download rules

Download rules describe which source counts as a good one. Six are ready on a
new server:

| Rules | Resolution | Audio | Size limit |
| --- | --- | --- | --- |
| **Balanced** | 720p–1080p | prefer my language | ~4 GB per episode, ~12 GB per film |
| **Best quality** | 1080p–2160p | prefer my language | none |
| **Smaller files** | 480p–720p | prefer my language | ~1.5 GB per episode, ~5 GB per film |
| **My language only** | 360p–1080p | my language only | ~4 GB per episode, ~15 GB per film |
| **4K** | 720p–2160p | prefer my language | ~12 GB per episode, ~45 GB per film |
| **4K Maximum** | 1080p–2160p | prefer my language | none |

**My language only** accepts older SD copies when the preferred audio is
missing from HD releases. It still ranks higher resolutions first among
matching copies. Downloads require a matching audio track. A filename
alone cannot verify the language. On upgrade only the original, unedited
720p–1080p preset changes. Existing queue and follow snapshots keep their limits.

Balanced targets a shared 50 Mbit/s connection. A 12 GB film lasting 90 minutes
averages about 18 Mbit/s and a 4 GB episode lasting 45 minutes averages about
12 Mbit/s. These are averages. Shorter videos and bitrate peaks can need more
bandwidth. These filters use the sizes addons list. A download checks the real size too.

**4K** prefers the viewer's language, higher resolution, provider order
and then smaller files. Both 4K presets appear automatically on upgrade.
A custom profile saved under the corresponding draft name takes its place.
Deleted presets stay deleted and queued downloads keep their settings.

**4K Maximum** has no file size limits. It
prefers the viewer's audio language, then their subtitle language, higher
resolution, larger files and finally provider order. Subtitles are optional.
Playback can rank only the tracks known at selection time. Download inspection
can also discover embedded tracks. A known file size is a tie-breaker, not
a direct measurement of picture quality.

"My language" is the audio language in each person's own settings, so one set of
rules serves everyone. All six skip cinema copies (CAM, TS) and use the addons
each person may use, in that person's addon order.

Administrators adjust, duplicate, add and delete rules in **Settings → Source
selection rules**. One set of rules holds:

- **Sources** -- all allowed addons or only selected ones, each person's addon
  order or a fixed one, and whether torrents may go through Real-Debrid.
- **Quality and size** -- a resolution range and an approximate size range per
  episode and per film. Resolution is compared as a class, so a 1920x800 film
  counts as 1080p. Size is judged on the size an addon lists: a known size
  outside the range rules the source out, an unknown size does not. A download
  into the library, a phone or a tablet also checks the real size once it opens
  the chosen source, and moves on to the next one when it is outside the range.
  A playlist and a source that does not tell its size are not judged.
- **Language** -- audio in any language, preferred or only, either "my
  language" or a chosen one, with an optional fallback language; subtitles off,
  when available or required, in "my language" or a chosen one.
- **What to prefer** -- the order in which the remaining sources are compared:
  audio language, subtitle language, higher or lower resolution, smaller or larger file, addon order.

A change applies to downloads and follows saved afterwards; jobs already in the
queue keep the rules they were admitted with. Everyone picks from the rules the
administrator offers, and the download dialog can remember the choice as the
default for manual downloads or for follows.

When an episode's turn comes, sources that break the rules are dropped and the
rest are ranked by the preference order. Only probing a file with ffprobe tells
its real audio and subtitle tracks, and that is slow, so a source whose name
already promises the wanted language is checked first. A dead link -- an
expired debrid cache entry, a torrent with no seeders -- is ruled out with a
one-byte range request before ffprobe starts. Each batch inspects at most
15 candidates. With an unchanged listing, the next batch continues where
the last one stopped. Temporary failures are retried after a pass through
the remaining contenders.

Unknown or missing audio metadata never counts as a language match. A fallback
language is used only when no source has the preferred one. Required subtitles
make the queue try another source when neither an embedded track nor an
external subtitle from an addon is available. External SRT, WebVTT, ASS
and SSA subtitles are saved as a language-tagged `.vtt` sidecar next to the video. Subtitles
that are already there are never replaced: when `Film.cs.vtt` belongs to another file, the
download is saved as `Film (2)`, together with its subtitles. The queue shows
the resolved languages and whether a fallback was used.

### The order of sources for playback

Playback has its own order, in **Settings → Sources and downloads**. **Default
source order** belongs to the account, and **On this device** overrides it in one
browser. **Away from home** can put smaller files first when you are outside your
[home network](configuration.md#home-network), and **Away from home on this
device** does so for one browser. Android TV has the same choices under
**Settings → Source selection**. Downloads keep to the download rules.

### Following series and films

**Follow** is on the detail of a catalogue series, and of a film once the search
found no source that plays. It first asks how: only tell me about new
releases (the default), or download them automatically. The answer, with the
sources, languages and library chosen, is remembered for the next follow.
A followed title is checked once a day, through your own addons and in your own
language; nothing has to be in a library for that.

Episodes released since you followed a series, and not yet watched past, appear
under **New episodes** on Home and on the **Following** page, where everything
you follow lives:

- **Overview** -- one card per title, with what needs resolving first.
- **Calendar** -- a month, or a list grouped by day (the default on a phone),
  coloured by state: upcoming, released, queued, waiting for a source,
  downloaded, needing attention, skipped. Choosing a day lists its releases.
- **Activity** -- what automatic downloads did lately, with skip and retry.
- **Calendar feed** -- the Calendar tab can create a private `.ics` link to
  subscribe to from a phone or desktop calendar. Anyone with the link sees what
  you follow, so it can be rotated or revoked there at any time.

Release dates come from the catalogue, corrected by TMDB when a key is set.
A catalogue tends to give every unaired episode of a new season the season's
premiere; TMDB's per-episode air dates win when the day differs, and a shared
date TMDB cannot confirm is dropped, so the episode waits as "date not
announced" instead of being chased. Without TMDB such dates are marked ≈.
A film's date is its **digital release** (when sources usually appear); a film
only in cinemas waits until one is announced.

The follow dialog pauses a title, checks it now (once a minute at most) and
switches **automatic downloads** on or off. Automatic downloads use
[download rules](#download-rules) like a season download, plus a choice of where
to start, with a count of what would download straight away. The library is
pinned when you save, so a later change to an addon's storage rule does not
move the title.

- **Start**: episodes released from now on, from a chosen episode, or **N
  episodes ahead of where you are watching** -- the next N episodes after the
  one you last finished are kept downloaded (older seasons included) and the
  window slides as you watch.
- **Wait for audio in my language** (rules that prefer a language): for up to
  1, 2, 3, 7 or 14 days after release only a source with that audio is taken;
  when the window closes the episode is tried again with the rest of the rules.
- **After watching** (administrators only, off by default): delete the files
  the follow downloaded 1, 7 or 30 days after you watched past them. It never
  deletes anything else, waits while a file is playing, goes through the same
  queue as library operations, and a deleted episode is never queued again.
- Each episode is queued once. At most 20 are admitted per series per pass and
  20 wait across all follows, so a new season drains gradually.
- An episode with no matching source yet waits and is retried: after an hour,
  six hours, then daily for a month, then weekly. It stays listed as waiting,
  and it is not tried before its release date.
- Removing a queued or running automatic job skips that episode for good;
  **Retry** brings it back. Clearing a *failed* job only tidies the queue: the
  episode keeps waiting. Saving the follow again retries waiting episodes at once.
  Deleting a downloaded file does not download it again, and clearing the
  queue history keeps the record.
- An episode with no release date, or with providers that disagree about it, is
  not guessed at; it is listed as needing attention.
- Pausing stops new episodes; jobs already queued carry on. Unfollowing leaves
  files and queued jobs alone. Losing the download permission blocks automatic
  downloads until it is back, and deleting an account drops its follows.

Follows live in `follows.json` in the data directory. A full data-directory
backup includes it; the settings export does not.


On **Android TV**, a series opened from a catalogue has a bell after the star.
It follows the series the same two ways: only tell me, or download new
episodes. Downloading asks where to start (new episodes, from the episode
selected in the detail, or N episodes ahead), the rules, how long to wait
for audio in your language, and the library. A followed series' bell shows
the next episode and what the automatic downloads did. From there you can
change the settings, stop automatic downloads, pause the follow or unfollow.
The calendar, the activity list and skipping or retrying an episode stay on
the web.

### Segmented downloads

One file can also be pulled over several connections at once, each fetching its
own byte range. **Settings → Downloads → Segments per file** sets how many; the default is
2, and 1 turns the split off.

A file is split only when the source answers a range request with `206` and the
full size, and only while every part stays at least 16 MiB — anything else falls
back to a single stream. The plan is part of the queue state, so a pause, a
restart, or a dropped connection resumes each part at its own offset. While a
file is split, the `.part` on disk already has the final size.

Segments multiply the connections a provider sees: `concurrent per source ×
segments`. Raise them only for a provider that tolerates it — one that does not
answers `429` or drops the extra connections, and the transfer then spends its
retry budget instead of going faster.

## To library vs. to device

The selected source and the player offer two destinations:

- **To library** (`Do knihovny`) adds the file to the server queue. Where it
  lands follows the addon's rule ([Where files are saved](#where-files-are-saved));
  the arrow next to the button saves one download somewhere else
  ([Choosing the place for one download](#choosing-the-place-for-one-download)).
- **To device** (`Do zařízení`) starts a native download in the current browser.

Individual library files can also be downloaded from their context menu.

A title whose copy is already in a library also lists it as a **Local**
(`Lokální`) row above the addon sources, marked with a drive icon and the
library's name. Playing it plays the library file itself, so the progress, the
Continue watching row, the favourite star and the previous/next file are the
ones that file already has. The file is on the server's disk already, so
**Show in library** takes the place of **To library** and opens it in the
Library view; **To device** saves it.

The catalogue detail keeps its own resume line: a local play writes the file's
progress under `file:<path>`, not the catalogue's key, so the detail does not
move after a local play while the Library view and Home do. A movie that
already had catalogue progress from an earlier addon play therefore keeps two
Continue watching cards until one of them is forgotten.

External streams always pass through the server proxy: the browser talks only to
Stremio Offline, and the provider URL is never placed in the download link.
Filenames follow the same rules as library downloads.

### Watching downloads to a device

While a download to a device runs, **Downloads** shows it in a **Device
downloads** (`Stahování do zařízení`) block above the queue: the file, where it
comes from, how much the server has sent, the size when it is known, and the
speed. An ordinary account sees only its own; an administrator sees everybody's,
with the account name.

- **Stop** (the cross on a running row) cuts the transfer and cancels its link,
  so the browser cannot resume it. The owner and administrators can stop one.
- **Clear finished** (`Vyčistit dokončené`) removes the rows that are no longer
  running. Finished rows also disappear by themselves after a minute and a half.

The server knows what it has sent, not what the device has saved. A download
cancelled in the browser and a dropped connection both show as **Interrupted**.
A stream assembled from a playlist has no size ahead of time, so its row shows
the amount sent without a percentage; if the assembly fails, the browser's
download fails too rather than keeping a cut-off file.

## Where files are saved

In **Settings → Addons**, under an addon's storage rules, each stream addon sets where its movies and its
series are saved. Each kind picks a **library** and a subfolder inside it:

- **Default** is the library whose row in **Settings → Libraries** is switched to
  *Default for movies* or *Default for series*, and behind it the first library
  that takes the kind — a movie rule never lands in a series library unless that
  library is `mixed` ([libraries.md](libraries.md)).
- A named library is used for that kind of file and nothing else. The preview
  under the form shows the real root, not a fixed `/downloads`.
- The subfolder is relative to the library's root: empty means the root itself,
  and nested paths such as `Webshare/Movies` work.

A rule that names a library which is switched off, read-only, unplugged or
removed is not offered again in the form. A download that such a rule would send
there **pauses** and says why, rather than being redirected somewhere nobody
asked for; it resumes by itself once the library is back. A file that is never
going to land — the library was removed and not added back — takes the default
for its kind after half an hour, and the log says so. Files already in the
library are never moved by a change of rule; it applies to newly queued items.

| Mode | Result |
| --- | --- |
| Structured | The layout the matcher reads best: `Heat (1995)/Heat (1995).mkv` for a film once the year is known, and `Show/01 serie/Show - S01E07 - Episode title.mkv` for an episode (no season: `Show/Show - E07 - Episode title.mkv`; no title: the ` - Episode title` part is dropped). |
| Flat | Straight into the chosen subdirectory: `Movie.mkv`, `Show - S01E07 - Episode title.mkv`. |

The change applies to newly queued items.

**Settings → Sources and downloads → Downloaded title language** chooses the language used to name new
movie and episode downloads. It defaults to the interface language and uses a
matching configured metadata addon where available, otherwise keeping the
catalogue title. Changing it does not rename files already saved.

### Choosing the place for one download

The arrow next to **To library** opens **Save to…** (`Uložit jinam…`). It starts
on **Storage rule**, which shows where the rule would put the title and does the
same as the button itself. **Somewhere else** (`Jinam`) picks your own place. This
browser remembers it for the next film or the next series, separately, until you
choose **Storage rule** again. You choose:

- a **library** — only those you can write to that take this kind of title;
- a **folder** inside it, browsed from what is on disk. Its name is kept exactly
  as it is: the title goes into that folder, never into a tidied copy next to it;
- the **layout**, structured or flat, as in the table above.

The line under the choices previews the folder the title lands in. The file
name itself is still chosen by the server and may be shortened or get a number
when a file of that name exists.

Downloading a season or a whole show offers the same choice at the bottom of its
dialog; every episode of that batch then goes to the place picked there.

A library picked this way is never swapped for another one. If it goes away
while the download waits, the job pauses like any other; if it has not come back
after half an hour, the job **fails** with *The library chosen for this download
is gone* instead of taking the default. The rule's own library still falls back
as described above.

Ordinary accounts see only the libraries an administrator has shared with them,
and only those they can write to appear in the folder browser.

## Backing up the configuration

**Settings → Backup** can export the configuration to JSON and import it later. An administrator finds it there. The
file holds app settings, installed addons with their order, state and save
rules, source selection rules, media servers without their sign-ins, and that
administrator's own preferences. It does **not** hold the accounts, the media library, or watch history; for those
see [Backing up and restoring](backup.md).

It does carry the *names and roots* of the libraries, so a save rule that names
one survives the trip: an import points it at a library with the same root, then
at one with the same name and type, and falls back to the default for anything
it cannot place. The count it reports afterwards is how many references had to
move.

**What the file holds** offers three kinds:

| Kind | Secrets | Can be imported |
| --- | --- | --- |
| Everything, readable | In the clear: addon addresses with whatever keys are in them, the Real-Debrid token, the TMDB and MDBList keys, the Trakt client ID. Treat the file as a password. | Yes |
| Everything, locked with a password | Encrypted with the password you type, at least eight characters. Nobody can recover a forgotten one. | Yes, it asks for the password |
| For sharing, without secrets | Left out | No |

The last one is for a question on a forum or a bug report. The names and folders of
your libraries, names of lists and filters, and the names and addresses of media
servers are left out as well. The domain of each addon stays, because that is usually
what the question is about. Look through the file before you post it anyway.

**Import settings** first shows what the file would change here: which settings, which
addons come, go or get another setup, and what happens to your media servers. It names
the settings but not their values, because some of them are secrets. Nothing is written
until you confirm. An addon that doesn't answer is listed there and left out if you go on.

The import then replaces the current configuration, and checks every manifest again
before saving.

## Queue browsing

The queue displays 20, 50 or 100 jobs per page. Filters and sorting are collapsed
by default; the summary indicates active filters and a custom sort order.
On narrow phones, each job keeps its path and timestamps under Details. Long
titles wrap to two lines, with the full title available when Details is expanded. Search matches titles and paths;
status and inclusive local-date filters can be combined. Dates can refer to
when a job was added, first started or completed. Sorting changes the view only;
priority arrows are enabled in ascending queue-priority order.

The sort, the status filter, the date field and the page size are remembered for
the signed-in account, so the queue opens the way that person left it. The search
box and the from/to dates are not remembered.

New downloads persist their first start and successful completion timestamps.
Elapsed time is the interval between them, including pauses and retry waits.
Older jobs without these timestamps display a dash and are excluded from filters
that require the missing date. Missing values sort last in either direction.
Pagination limits rendered rows; the live queue snapshot still contains all jobs.
