# NFO files

Status: reading is implemented in 0.8.13; [writing](#writing-later) is not
designed. Approved by the owner on 2026-12-19, off by default; on 2026-12-23 the
owner asked for the reading half first. For using it, see
[library-metadata.md](library-metadata.md#nfo-files).

## Outcome

Jellyfin, Emby and Kodi keep an `.nfo` file beside a film or in a series
folder. It names the title by its IMDb, TMDB or TVDB id. With **Read NFO files**
on for a library, the scan uses that id instead of guessing from the file name.

- A library that Jellyfin or Emby already identified is identified the same way
  here, including titles whose file name says nothing useful.
- After a reinstall the same files give the same answer again.
- **Reading never writes to the media folders.** Version 1 has no writing half,
  and the artwork of a title with an NFO file stays in the application's own
  store, even in a library that saves artwork beside the media.
- **Off by default, per library.** With the switch off nothing about a scan
  changes, and no `.nfo` file is opened.

What version 1 does not promise: a match somebody made here by hand survives a
reinstall only if an NFO file says the same. That needs [writing](#writing-later).

## What the code did before

- `LibraryScan.identify` (`server/src/library-scan.ts`) already accepts an exact
  id: a folder or file named `{imdb-tt…}`, `{tmdb-…}` or `{tvdb-…}` is looked up
  directly and bound without scoring. An NFO file is a second source of the same
  kind of hint, so it enters at this point and nowhere else.
- A TMDB or TVDB id in a name only works when an installed addon declares a
  matching id prefix (`idForPrefix`). The TMDB provider could answer it as well.
- A binding is `LibraryMetaRecord`: `source: "scan"` and unlocked when the scan
  made it, `"user"` or `"download"` otherwise. The scan never touches the last
  two.
- A search that found nothing is remembered for 30 days (`SCAN_MEMORY_MS`).
- The library walk (`walkVideos` in `server/src/library.ts`) lists every folder
  but reports only videos, and `libraryFingerprint` is built from those. A new
  `.nfo` file therefore starts no scan today.
- A recheck run falls back to ordinary identification for a title that lost its
  match while the run was paused, so it can restore what a person just removed.
  Reading NFO files would make that likelier; it is fixed with this work.
- `parseUnit` drops an id written in the name of a folder's only video.

## Which file belongs to a title

Names are compared without regard to case, against the listing of the folder the
walk has already read.

| Title unit | Files, in order | Root element |
| --- | --- | --- |
| Film keyed by a video | `<video name>.nfo` beside each of its videos that is not an extra | `movie` |
| Film keyed by a folder | `<video name>.nfo` beside each video that is not an extra; then `movie.nfo` in the unit's folder or the folder of its videos | `movie` |
| Series keyed by a folder | `tvshow.nfo` in that folder | `tvshow` |
| Series keyed by a loose video | none | |

- `movie.nfo` counts only for a folder unit. In a folder of several films it
  cannot say which one it means, not even beside a video called `movie`.
- On a disk that tells case apart, every spelling of a name is read.
- A file with another root (`episodedetails`, `season`, `musicvideo`) is not
  about the unit and is ignored. An episode's own id must never become the
  series' id.
- Several files of one unit are read together, at most 20. Two that carry
  different ids of one provider, or that share no provider and state different
  titles or years, are a contradiction: none is used, the scan continues by name,
  and the diagnostics say so.
- One file with two different ids of the same provider loses both. Two years more
  than a year apart, in one file or in two that share an id, disagree with any
  record.
- A unit whose files state more than four different titles is given up on: every
  title is a search.
- A show whose only folder is `Specials` is not recognised as a show in a `mixed`
  library today, and its `tvshow.nfo` does not change that.
- Plain-text `.nfo` files from release groups are ignored in version 1, even
  when they contain an IMDb link.

## What is read from it

Only identity. Ids are read from the **direct children** of the root element.
This matters: Jellyfin writes `<tmdbid>` inside every `<actor>`, and a film's
`<set>` carries a collection id.

| Id | Elements |
| --- | --- |
| IMDb | `uniqueid type="imdb"`, `imdbid`, `imdb_id`, and `id` when it is `tt` and digits |
| TMDB | `uniqueid type="tmdb"`, `tmdbid` |
| TVDB | `uniqueid type="tvdb"`, `tvdbid` |

`title`, `originaltitle` and `year` (the year of `premiered` when there is no `year`) are read as a
check on the ids and, when there is no usable id, as a better search query than
the file name. A bare numeric `<id>` is ignored, because its meaning depends on
the program that wrote it, with one exception: in `tvshow.nfo` it is the TVDB id
when the file's `<episodeguide>` names the same TVDB id. That address is only
read, never fetched. An id that does not match its format (`tt` and 7 to 10
digits; a positive integer) is treated as absent.

Plots, ratings, artwork, watched marks and user ratings are not read. The
catalogue supplies the text and pictures of a matched title, as it does now.

### Reading safely

An NFO file is untrusted input from a disk that may hang.

- At most 2 MB. Larger files are ignored.
- The real path must be a regular file inside this library's root and outside
  every library nested in it. A symbolic link that leads out is ignored. The
  check and the read use one descriptor, opened without blocking on a FIFO.
- Reading the files of one unit has five seconds. A disk that does not answer
  holds up that title, never the scan: the title waits for a later run instead of
  being matched by its name, because a match would keep the file from ever being
  read. While one read hangs, no other NFO file is opened, so a dead mount cannot
  use up the threads the rest of the server needs. A file that is missing, refused
  or not a regular one is simply not there.
- Encoding: a byte-order mark, then the XML declaration, then UTF-8, then
  Windows-1252.
- Parsed with `saxes`, a streaming parser that loads nothing external and
  expands no declared entity. A document type declaration is skipped. Depth and
  element count are bounded.
- Reading stops at the end of the root element, so the bare link Kodi allows
  after it is harmless.
- A file that is not well formed before that point is ignored as a whole. A
  half-read file is not evidence.
- Its text never reaches a log or the scan's diagnostics, not even as a search
  query. A diagnostic names the file, the kind of id and the outcome. An id has
  passed its format check, so a provider's own failure line may carry it, as it
  does for every other lookup.

## How a hint becomes a match

The order inside `identify`:

1. An id in the file or folder name, exactly as today. When the unit has an NFO
   file, an id in the name of one of the film's own videos counts as well; if
   those disagree with each other, an NFO file can only propose.
2. The NFO file.
3. The title search: first with the NFO file's title and year when it has them
   and no id worked, then exactly as today. The scoring rules do not change.

If an id in the name leads nowhere, today's code stops. With an NFO file it
continues to the file, and stops there. If the provider did not answer about that
id, the title waits for the next run instead.

**Resolving an id.** IMDb first, TMDB next, TVDB last. Each lookup answers
*found*, *absent* or *failed*, and *failed* is never read as *absent*. That
includes the searches the checks below ask for.

- IMDb: `metadata(kind, id)` with its failure flag.
- TMDB: `tmdbExternalIdResult` turns it into an IMDb id when TMDB knows one, as
  choosing a match by hand does; the title itself is read either way. A deleted
  title makes that lookup fail, so the title's own answer decides whether the id
  is absent.
- TVDB: TMDB's `/find` with `external_source=tvdb_id`.
- Without a TMDB key, a TMDB or TVDB id goes to an addon with that id prefix.

The record is read with its year and original title, which the ordinary TMDB
detail leaves out, and is handed on to the binding, so it is not fetched twice.
The kind is the unit's own; unlike a hint in a name, an NFO id is never tried as
the other kind, because the root element already says which it is.

**Checking the file against its id.** Everything the file states has to agree
with the record:

- a year within one year of the record's;
- a title or original title that matches one of the record's names by the
  existing scoring, at 0.8 or more, with no disagreement about the part. A title
  in a language the record does not carry gets a second chance: the trusted search
  for it has to put this very record first. When one of the file's two names fits,
  the other may leave the part number out, but not state another one, in any
  language;
- a second id: when the file has both an IMDb and a TMDB id, TMDB has to pair
  them, whichever of them led to the record. Without a TMDB key nobody can check
  the pair; then the file's title has to match, and a file without one can only
  propose.

When the file states neither title nor year, the id stands on its own, as an id
in a file name does.

**Checking the file against the video.** An NFO file that agrees with itself can
still belong to another film: a complete copy of the 1984 file beside the 2021
remake. The names of the folder and its videos are independent evidence, so they
are asked too, and only a *disagreement* counts. A name the scan cannot read says
nothing, and is exactly the case an NFO file helps with.

- A year in a name more than one year from the record's disagrees, unless that
  number is part of the record's own title.
- An id in a name that differs from the file's id of the same provider disagrees.
- The same title with another part number disagrees (`Film 3` and `Film`). A name
  without a number does not when it states the record's year.
- The trusted search is asked about every video name that does not resemble the
  record, and about the folder name when no video name resembles it either. If it
  knows a title of that very name (85 points and 0.9 similarity, the thresholds a
  match needs) and none of them is this record, they disagree. If it knows none, or
  the name is a generic word such as `movie` or `video`, the name is unreadable. A
  folder that fits therefore does not vouch for a video named after another film.
- A series is judged by its folder name and by what its episode files write in
  front of the episode number, in any spelling the library reads. A season
  written there (`Season 2 Episode 1`, `Season II Episode 1`) is not part of the
  name. Words before a plain number (`Show 101`) count only when most of such files
  share them; otherwise they are the names of episodes.
- More than four names to search for disagree without a search: that folder holds
  more than one title.

The same check applies to a match found by searching for the file's title.

**The result.**

| Check | Result |
| --- | --- |
| Both agree | Bound at once: `source: "scan"`, unlocked, evidence `nfo` in the log |
| Either disagrees | A proposal with the reason `nfo`, for a person to confirm |
| No record for the id | On to the next id, then the title search |
| The provider failed, or the disk did | The title stays unmatched and is **not** remembered as searched, and its library is due for another automatic check. An addon that answers HTTP 404 has not failed: it does not know the title |

**Artwork.** With the switch on, a title with an NFO file keeps its posters,
backdrops and extracted frames in the application's own store, whoever asks for
them: the scan, its early pass for wide pictures, or a page opened later. The same
goes for a folder that holds such a file of another title, as a film beside a
folder of extras does, and for the backdrop of any film in it.
**Save artwork beside the media** keeps applying to the library's other titles.

## Existing libraries

Turning the switch on changes no binding.

- **Titles without a match** are looked at by the next scan. A remembered
  fruitless search does not hide a new NFO file: a remembered miss or proposal
  stores a signature of the names of all NFO files the unit had, and a unit whose
  signature differs is searched again, once. Signatures are compared only while
  the switch is on.
- **A dismissed proposal** keeps the signature, so the same file does not bring it
  back. A new file is read, but it can only propose, and the title search is not
  repeated. Once the memory of the search has expired, or somebody asks for a full
  scan, the title is searched again, and its NFO file still only proposes. The
  dismissal also outlives a scan made while the switch was off or the file was
  away. A dismissed correction of a recheck is remembered the same way: neither
  the file nor the name of the video brings it back, and a refresh leaves it.
- **A film left alone in a folder it used to share** only gets proposals from the
  NFO files there, and keeps its dismissal: `movie.nfo` may be about the film that
  is gone. The scan knows it from what it remembered of the video while the folder
  held more films, so a folder it never looked at before is not covered.
- **Titles the scan matched** are only revisited by **Library tools → Recheck
  automatic matches**. The recheck asks the NFO file first. A different title the
  file proves becomes a correction to confirm, never a silent change. A file that
  fails a check is passed over there, and the recheck goes on as today.
- **A recheck only rechecks.** A title that has no automatic match any more when
  its turn comes is skipped, after a pause and after a restart too, and the same
  conditions are checked again inside the write.
- **Matches made by a person or a download**, locked records and excluded items
  are never touched.

**Noticing new files.** The walk reports the names of the `.nfo` files it passes
beside its list of videos, never in it: they must not appear in a listing, a count
or the grouping of titles. They come from the folder listing it already reads, so
there is no extra disk call. With the switch on, the names join the library's
fingerprint, and the folder watch stops ignoring them. A file whose *content*
changed under the same name is picked up by **Find metadata** or a full scan, not
by the automatic one.

Changing the switch drops the library's fingerprint and the held walk, so the next
automatic check looks at it. The watch and the scan read the switch as it is at
that moment.

A manual run becomes the automatic scan's baseline only for the libraries it
covered whole. Today a scan of one title marks every library as seen, which would
swallow a new file elsewhere.

## Settings and interface

`LibraryRecord.readNfo?: boolean`, absent means off. It sits in the library
editor under **Automatically look up metadata**:

> **Read NFO files**
> Uses the .nfo files that Jellyfin, Emby or Kodi left beside your videos to
> identify titles. Nothing is written to the folders; artwork for these titles
> stays in the application.

- Administrators only, as every library setting. Local libraries only; a
  Jellyfin, Emby or Plex library has its own identities.
- It works on a read-only library.
- It is independent of the automatic lookup: with that off, a manual scan still
  reads NFO files.
- The same switch is in the form that adds a library, so its first scan already
  reads the files. A library split off another one inherits it.
- A proposal with the reason `nfo` says "An NFO file points to this title, but
  something about it does not agree".
- New texts go into all ten web catalogues.
- The configuration backup carries only a library's name, type and root, so the
  switch is not exported, like the other library switches.

## Delivery

One pull request, two commits that each pass on their own:

1. **Reader and resolver.** `server/src/library-nfo.ts`: find, read, parse and
   check, with no knowledge of the scan. `tmdbFindTvdb` in `tmdb.ts`.
2. **Scan, recheck, walk, switch.** `library-scan.ts`, `library.ts`,
   `library-watch.ts`, `library-autoscan.ts`, `libraries.ts`,
   `routes/libraries.ts`, `routes/curate.ts` and `LibraryManager.tsx`.

Affected guides: [library-metadata.md](library-metadata.md),
[libraries.md](libraries.md).

### Tests

- **Fixtures** written by hand after the shapes Jellyfin, Emby and Kodi write.
  They must include actors with ids, a set, a trailing link, a byte-order mark,
  Windows-1250, a `DOCTYPE` with entities and a truncated file.
- **Reader:** each row of the file table; `movie.nfo` in a folder of several
  films; a contradiction; a link out of the library; a link into a nested
  library; a FIFO; a folder named `movie.nfo`; a file over the limit; a read that
  never returns.
- **Scan:** the switch off opens no file (asserted on the file system calls);
  an id in the name still wins; each row of the result table; a provider failure
  is retried by the next run; a person's match is never touched.
- **Existing library:** a new NFO file re-queues a title remembered as not
  found, once and not on every scan; a recheck proposes and does not rewrite.
  A match removed by hand during a paused or restarted recheck stays removed. A
  dismissed proposal stays dismissed.
- **Wrong file:** a complete copy of another film's NFO file beside a video whose
  name states another year, part or title becomes a proposal; the same file beside
  an opaque name is accepted.
- **Automatic scan:** a scan of one title does not mark another library as seen; a
  failed provider makes the library due again.
- **Nothing is written:** a scan of a writable library that saves artwork beside
  the media leaves the tree byte for byte as it was.
- **Nothing is logged:** the file's title is in neither the log nor the saved scan
  state.
- **End to end:** turn the switch on in the library editor, scan, and see a badly
  named film identified.

## Writing (later)

Not designed here. What reading must not make harder, and what the owner has
already decided:

- off by default, separately from reading, and never in a read-only library;
- written only after a match a person confirmed, and only when the file is
  missing or would change;
- never over a file this application did not write: merging into Jellyfin's own
  file is a decision of its own;
- the file has to follow its video through rename, move and delete
  (`library-sidecars.ts` and its journals), which is the larger half of the work.

Also later: a title and plot from the file for videos no catalogue knows, and
links in plain-text files.

## Decisions

Both follow the recommendation this design was approved with; the owner can still
change either.

1. **A file that disagrees with its own id**, or with the name of the video,
   becomes a proposal. The alternative is to trust the id.
2. **Links in release-group text files** are ignored. They would identify more
   films, at the risk of a wrong link binding a wrong film. They stay out until
   somebody misses them.
