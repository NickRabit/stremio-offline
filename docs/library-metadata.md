# Library identification

Point a library at a folder that arrived from somewhere else — a NAS dump, an
archive on another disk — and most titles have no poster and no description.
The scan reads the folder names, guesses which catalogue title each one is, and
binds it, so the grid fills in. A title that already came through the download
queue keeps the identity it already had.

Identification never changes a file or a folder name: the path is the identity
that favourites and resume positions are keyed to. It only decides what to show
above the path.

## What gets matched

The unit is a **title**, not a file. In a `series` library the type decides the
shape, as Jellyfin and Plex do: every folder directly under the library root is
one show holding every video below it, whatever it looks like inside. A folder
that only sorts shows — a category such as `Kids` — is walked through, and so is
a `mixed` library's grouping folder.

In a `mixed` or `movie` library the structure decides: a folder with season
folders inside it is one series; a folder holding a single film is one film; a
loose video at the top of the library is its own film. Grouping folders that
exist only to sort the tree — `Webshare`, `Movies`, `Films` — are walked through
rather than matched.

Concretely:

- **A series** is a folder with a season folder inside it (`01 serie`,
  `Season 2`, `S03`, `1. série`, `2. řada`), a folder whose files are mostly
  named `S01E07`, or a folder of loose numbered episodes (`Show.01.avi`,
  `Show.02.avi`). Its episodes are not matched one by one; the show is the unit.
- **A release-group folder** — one all-caps folder such as `REFF` that is the
  only thing in a title folder — is packaging: `Ice Age 4/REFF/REFF.avi` is the
  film "Ice Age 4".
- **A film** is a folder holding one video — or one video plus extras, where an
  extra is a file whose name contains the word `trailer`, `sample`, `extra` or
  `bonus` as a whole word. `Obsession/Obsession.mkv` and
  `Obsession/Obsession (2).mkv` are one film, not two. `Dune.1984.mkv` and
  `Dune.2021.mkv` in one folder are two.
- **A folder of extras** beside a video — `Extras`, `Featurettes`, `Deleted
  Scenes`, `Trailers`, `Bonus` and the like — belongs to that title and is not
  matched, and it never plays or counts as watched in the film's place. A folder
  with episodes or seasons in it stays a show, so one called "Extras" is found.
- **A loose file** at the root of a library, or next to title folders inside a
  grouping folder, is a title of its own: a series when its name carries
  `S01E07` or `1x07`, a film otherwise. It is not swallowed by the folder it
  happens to sit beside. A `movie` library reads everything as films.
- **A folder where everything lands** — episodes of a show the folder is not
  named after, beside a film with its year — is read file by file.
- **A collection** — a folder of several films with no structure — is not a title
  itself; each film in it is looked up by its own file name.

Names are cleaned before the search: quality and release tags come off, a
year is kept as a search hint (also from brackets, `Title[2007]`), scene names
joined by hyphens (`Title-2015-HDRip-CZ`) are split, a trailing country tag
(`The Office (US)`) is read as the production's country, and `SxxExx` is read
as a season and episode. A year can be the name: "1917" keeps it, and "Wonder
Woman 1984" counts both as the whole name and as a film from that year. A folder
holding one film takes the year from its files when the folder has none and they
agree, and their name is searched too, so a misspelt folder still finds its film.
A show does the same with the name its episode files carry. A folder whose own name carries an episode number (`Show/06 - Title.mkv`
inside a flat folder) still resolves to the show.

## The scan

**Settings → Libraries → Scan this library** matches one library now. The row
shows progress and can be stopped; a scan that is interrupted — the container
restarts, the NAS goes down — resumes where it stopped rather than starting the
tree again. A single item can be matched from its three-dot menu with **Find
metadata**.

### Where the answers come from

Only trusted providers may name a title on their own, and they are asked one at
a time rather than every catalogue addon at once:

1. **TMDB**, when an API key is configured. A title search runs first; its
   request has a five-second deadline, and a `429` is honoured through its
   `Retry-After` instead of being retried for every title in the tree.
2. **Cinemeta**, when TMDB has no key, fails, or answers with nothing that
   scores like the file's name.

TMDB finds a film by its English name but answers with the name in your language,
so `Parasite.mkv` would not look like the film it is. When nothing in the answer
fits, or a much better known title sits beside the one that does, the scan asks
once more in English and compares that name as well.

No other catalogue addon — including one with its global search switched off —
can create an automatic match. That is what bound a file to a same-named row
from an unrelated catalogue. The general catalogue search is still there for a
person: **Identify…** offers **Search other addons** as a second, explicit step.

A name is not an identity. A candidate is bound automatically only when it is
unique, its year is within two years of the year in the file name (and a missing
year is never read as agreement), its type matches, and the provider still
returns a metadata record for it. If a TMDB result wins the search, the scan
resolves `/movie/{id}/external_ids` or `/tv/{id}/external_ids` and binds the
IMDb id when TMDB has one, so every addon that speaks IMDb can be asked about
the title afterwards. When it has none, the `tmdb:` id is kept as before.

### NFO files

Jellyfin, Emby and Kodi keep an `.nfo` file beside a film (`<video name>.nfo` or
`movie.nfo`) or in a show's folder (`tvshow.nfo`), with the title's IMDb, TMDB or
TVDB id in it. With **Read NFO files** on for a library, the scan uses that id
before it searches by name, so a film named `x7f3.mkv` is identified too. The
switch is off by default and per library. It works on a read-only library, and
independently of **Automatically look up metadata**.

- **Nothing is written to the media folders.** The files are only read, and a
  title that has one keeps its posters and frames under `DATA_PATH`, even where
  the library writes artwork next to the media.
- An id in the file or folder name (`{imdb-tt…}`, `[tmdbid-…]`) still comes first.
- The file has to agree with its own id (title, year, second id) and with the
  names of the folder and the video. When something disagrees, such as the NFO
  file of a 1984 film beside its 2021 remake, the title waits as a suggestion. A
  name that says nothing does not count against the file.
- When the id leads nowhere, the title and year in the file are searched, then the
  name as usual. When a provider or the disk does not answer, the title stays
  unmatched and the next automatic check asks again.
- Turning the switch on changes no existing match. Unmatched titles are looked at
  by the next scan, also those remembered as not found. For titles the scan
  matched before, run **Recheck automatic matches**: a different title in the file
  comes back as a correction to confirm. A dismissed suggestion stays dismissed
  until another NFO file appears, and then it is only suggested again.
- Plots, ratings, artwork and watched marks in the file are not read. Plain-text
  `.nfo` files from release groups, an episode's own file and `season.nfo` are
  ignored.
- A new NFO file is noticed like a new video. After editing one under the same
  name, use **Find metadata** on the title.

#### Keeping matches in NFO files

With **Write NFO files** on for a library, a match somebody confirmed by hand is
also kept beside the video. An installation that starts from nothing finds it
there once **Read NFO files** is on.

- A film gets `<video name>.nfo` beside each of its videos, a show `tvshow.nfo` in
  its folder. The file holds one IMDb or TMDB id and nothing else. A match the scan
  or a download made is not written.
- The files appear about half a minute after the last change, when no scan,
  download or other work is going on in the library. Turning the switch on also
  covers matches confirmed before. A file is written only when it is missing or
  its content would change.
- A title that already has an `.nfo` file from another program gets none, and that
  file is never changed. Neither is one of ours that somebody edited.
- There is no file either when the versions of a film are matched to different
  titles, when two videos share a name, for a single episode, and when the name of
  the folder or the video carries an id that is not the confirmed one.
- Renaming, moving or deleting a video in the application takes our file along or
  away, and so does removing the match. Files of other programs stay where they
  are. Turning the switch off leaves the files in place.
- After a reinstall a title whose name fits the file, or says nothing, is matched
  by itself. Where the name says another title, the match comes back as a
  suggestion.

The rules in full are in [nfo-files-spec.md](nfo-files-spec.md).

### How a candidate is judged

Every form of the name is compared with every name the candidate has — the
localized title and the original one. A bilingual folder (`Alita - Bojový
Anděl`, `Blockers - Kazisuci`) is searched by each half as well; a match that
only one half explains, or only a candidate's title before its colon, is
proposed but never bound on its own. When each half matches a different name of
the same candidate, the match is as good as a whole-name one.

A sequel number must agree: "Ice Age 4" is not "Ice Age", but it is "Doba
ledová 4: Země v pohybu" whose original title carries no number. The first film
counts as having no number (`Transformers I` is `Transformers`).

Several titles with the same name are told apart in this order, and the first
rule that decides wins:

1. **The year** in the file or folder name, sent to TMDB with the search.
2. **The production country** named in the folder (`(US)`, `(UK)`).
3. **Popularity**: a candidate with at least 50 votes and ten times the votes of
   every other same-named title is the one people mean. The newest title never
   wins because it is newest, and a title not yet released is never bound.
4. **The episodes on disk**, for a series: the episode lists of the leading
   candidates are fetched and the one whose episode names match the file names
   is bound.
5. **The running time**, for a film with one file: the file is measured with
   ffprobe (at most 20 seconds) and the only candidate whose runtime fits —
   allowing for the 4 % PAL speed-up of DVD rips — is bound.

The last two only choose among titles that nothing speaks against. A candidate
with another sequel number, a year too far off, another country or no release yet
is not bound because its running time or its episodes fit, and neither is one that
the files in the folder contradict: a folder called `Rocky` with `Rocky.2.mkv` in
it waits for a person. Matching episode names do settle a show whose bilingual
folder name fits by one half only.

Anything still undecided stays a suggestion for a person to confirm.

### Rechecking automatic matches

**Library tools → Recheck automatic matches** looks at one library's titles the
scan bound on its own — the ones that are unlocked and carry `source: "scan"`.
It never rewrites them silently: a title that now reads differently comes back
as a correction in the suggestions list, showing the current binding beside the
proposed one. Confirming it updates the binding and its artwork; dismissing it
keeps what was there for good. Bindings a person or a download made, locked records and
items excluded from matching are never touched. A title whose match somebody
removes while a recheck waits is left alone too.

The scan runs **on its own** too (`LIBRARY_AUTO_SCAN`, both in Settings and in
the environment), for each enabled library whose **Automatically look up
metadata** switch is on. Turn that switch off when the catalogue addons will
not find the library's titles. Manual scans and **Find metadata** still work.
The instance-wide switch in Settings or `LIBRARY_AUTO_SCAN=0` can disable all
automatic scans:

- every six hours, plus one check two minutes after start-up, it compares the
  tree against the last one it acted on — file count, total size and newest
  modification time, and the names of the NFO files where a library reads them. An
  unchanged tree asks the catalogues nothing;
- a filesystem watch makes that prompt where the platform delivers events. It is
  an accelerator, never the guarantee: an SMB or NFS share sends none. On Linux
  each watched path costs one of the system's inotify watches, so only folders
  are watched (a folder reports its files) and the ones a NAS keeps for itself --
  hidden folders, Synology's `@eaDir` with a folder per video, `#recycle` -- are
  left out. When the watch is inactive the periodic check carries the feature
  alone.

A scan yields to playback and downloads rather than competing with them. A
catalogue that does not answer leaves its titles unmatched and is retried later:
such a title is not remembered as not found. When TMDB asks for a pause, the scan
waits for it once instead of running through the rest of the library without it.

A title the scan asked about and could not place is remembered for thirty days,
so a repeated scan does not ask the same question again. **Find metadata** on one
item ignores that memory; a full rescan can be forced. After an update that
changes how names are read, unmatched titles are looked at once more.

## Suggestions and Identify

The scan binds only at high confidence. A plausible but uncertain hit is offered
instead: a banner above the grid counts the waiting titles, and **Review** opens
the list with **Confirm**, **Identify** and **Dismiss** on each row. Every row
names the library and the folder inside it, carries a portrait thumbnail of the
candidate the row is about — its own poster, never the local file's artwork —
and says what the number beside it means: it is title-name similarity, not
overall certainty. A name that matches 100% still shows why it wants a look
(more than one title may match, the release year is missing or wrong, or a
different binding is already there), and a correction shows both identities.
A proposal is only listed while its file is still in the tree and its library is
reachable; an unplugged disk hides its rows from the count without losing them.
The same suggestion appears on the tile's own menu, and the toolbar carries an
**Awaiting confirmation only** filter beside the favourites one while the banner
has something to count. It narrows the listing to the titles the scan is still
asking about, at any depth below the folder you are in. The filter is not
remembered between visits, unlike the favourites one: an empty library left
filtered would look broken rather than finished.

A match the scan made is never final. From the three-dot menu on a folder or a
file:

| The item is | The menu offers |
| --- | --- |
| matched | **Fix match…** and **Unmatch** |
| unmatched, or waiting as a suggestion | **Identify…** |

**Identify** searches the trusted providers with the name and year filled in from
the path, and lets you pick the title, the type — film or series — and, for an
episode file, which episode it holds so its own name and plot are shown. The
choice is locked: a later scan leaves it alone. **Unmatch** removes the match and
stops the scan from looking for another one, for as long as nobody asks.
**Dismiss** does the same to a suggestion. **Find metadata** on the title, or a new
NFO file, may suggest a title again but never binds one; **Identify** sets it
directly. Both answers hold when files join or leave the folder: the title may be
suggested again, but it is not matched on its own.

An open title offers the same in its detail, as **Identify** in the row of
actions beside **Play**, to an account with **Edit titles** in that library. The detail
shows the new title as soon as it is chosen. At a show the dialog asks what the
choice is for: **Whole title** is the show's folder, **This file only** the
episode that is open.

### Artwork

Binding a title asks TMDB for its detail with artwork on, and saves its
`poster_path` as the portrait variant and `backdrop_path` as the landscape one.
A separate, bounded gallery request (`/movie/{id}/images` or `/tv/{id}/images`,
in the interface language plus `en` and `null`) fills the alternate posters,
backdrops and logos — at most eighteen, deduplicated. Neither request is made
while searching: only a title that was chosen pays for them. Where TMDB has no
picture the catalogue's artwork is used, and where neither has one the existing
frame generation runs. Artwork that is already saved is replaced only when the
artwork is regenerated explicitly or a correction is confirmed.

## Where the matches live

| Path | Holds |
| --- | --- |
| `DATA_PATH/application.sqlite` | Each library's matches and waiting suggestions, keyed relative to its root (`library_meta`), and episode titles and stills shared across libraries (`library_episodes`). |
| `DATA_PATH/library-scan.json` | An interrupted scan, so it resumes instead of restarting. |

The old `library/<library id>.json` and `library/episodes.json` files are
imported once and moved to `migration-backup/`; current changes go to SQLite.
They are still used if the first start falls back to JSON without a database.

All of it sits under `DATA_PATH`. Copy the folder with the server stopped,
including SQLite sidecar files when present; see [Backup](backup.md). The
settings backup does **not** carry it — see
[Addons and downloads](downloads.md#backing-up-the-configuration).

Cinemeta names every title the library matches against when TMDB cannot, so it
is treated as essential: it cannot be removed, switched off, or demoted to a
stream-only addon. Any other catalogue addon that declares metadata is used as
well for browsing and for an explicit search, and stays fully removable — but it
is never evidence for an automatic binding.

## Ratings from MDBList

An administrator can save an MDBList API key in **Settings → Services and notification channels**, next to
the TMDB key. Without a key the server makes no MDBList request and title details
stay unchanged. With a key, web, desktop and Android TV title details can show
Rotten Tomatoes critics, Metacritic critics and Letterboxd beside IMDb and TMDB
when MDBList knows the title.

Lookups use a bounded memory cache for 24 hours; there is no disk cache. Free
MDBList keys allow 1,000 requests a day for the whole account. The server also
pauses MDBList lookups when the service asks it to retry later.
The same key serves linked lists; they share the daily quota and their lazy
syncs stop first when it runs low.

### The ratings row

In the full title detail on the web and desktop, the ratings row is also where
the title's sites are linked. Each score opens its own page on that site: IMDb,
TMDB, Rotten Tomatoes, Metacritic and Letterboxd. The site chips that used to
sit above the title are gone from the three full details and from the catalogue
side panel, which draws the same ratings row under its facts. The library menu
keeps them, because it has no ratings row.

The row above the title says what the title is on the left and what can be
done with it on the right:

- **Left:** the kind (film or series), the trailer and the age rating.
- **Right:** the favourite star, Add to list and following (a catalogue
  series, or a film nothing plays yet).

These concern the whole title, so a series no longer hides them under its
episode list. The trailer, the favourite and the list stay in the action row
under Play as well. On a phone the actions are round icons without labels.

A matched show opened from the library says the same about its episodes as the
catalogue does: the name, the picture, the synopsis and the rating come from
the catalogue, and the file's own name, frame and stored text fill in where the
catalogue has nothing or cannot be reached. The poster is the show's, not a
frame of the chosen episode. A folder nothing is matched to keeps what its
files say.

The catalogue side panel draws its row the same way, with icons, and ends the
right side with the way into the full detail. That button wears the accent,
in the panel and in its header on a phone, because it is the panel's main
step.

- **Sites without a score.** A site with a page but no score is still a link:
  IMDb or TMDB without a score, and ČSFD.
- **ČSFD.** It has no API, and its pages sit behind a bot challenge, so it is
  never a score, only a link. It appears for Czech and Slovak readers only;
  Slovak readers get `csfd.sk`.
- **Compact marks.**
  - A Rotten Tomatoes score under 6.0 (60 %) is drawn green ("rotten").
  - The `MC` mark takes Metacritic's own colour band for the score (green,
    yellow, red), the way the Rotten Tomatoes mark turns green.
  - Letterboxd is shown as its three dots.
  - Every score is shown out of ten with one decimal, like IMDb and TMDB, and
    without a percent sign: Rotten Tomatoes 91 % reads 9.1, Metascore 82 reads
    8.2, Letterboxd 4.3 of five reads 8.6. The colours still follow each site's
    own scale.
  - The full names are in the tooltip and the accessible label.
- **Narrow columns.** In a column of 560 px or less, the row gets tighter and
  drops TMDB's vote count. A tablet keeps one line. A phone shows two centred
  lines.
- **Children.** The detail does not load the title extras for a child account,
  so a child sees neither the MDBList scores nor any links.
- **Android TV.** It shows the same marks, without links.

## Related

- [libraries.md](libraries.md) — roots, types, per-library switches, removal.
- [configuration.md](configuration.md#library-metadata) — the scan's environment
  variables.
- [troubleshooting.md](troubleshooting.md#when-a-title-is-missing-its-links) —
  when the external links, rather than the match, are missing.
