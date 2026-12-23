# NFO files

Status: design, not implemented. Approved by the owner on 2026-12-19, off by
default; on 2026-12-23 the owner asked for the reading half first. Roadmap row:
*Library metadata in NFO files*.

## Outcome

Jellyfin, Emby and Kodi keep an `.nfo` file beside a film or in a series
folder. It names the title by its IMDb, TMDB or TVDB id. With **Read NFO files**
on for a library, the scan uses that id instead of guessing from the file name.

- A library that Jellyfin or Emby already identified is identified the same way
  here, including titles whose file name says nothing useful.
- After a reinstall the same files give the same answer again.
- **Reading never writes to the media folders.** Version 1 has no writing half.
- **Off by default, per library.** With the switch off nothing about a scan
  changes, and no `.nfo` file is opened.

What version 1 does not promise: a match somebody made here by hand survives a
reinstall only if an NFO file says the same. That needs [writing](#writing-later).

## What the code does today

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

## Which file belongs to a title

Names are compared without regard to case, against the listing of the folder.

| Title unit | Files, in order | Root element |
| --- | --- | --- |
| Film keyed by a video | `<video name>.nfo` beside it | `movie` |
| Film keyed by a folder | `<video name>.nfo` beside each video that is not an extra; then `movie.nfo` in the unit's folder or the folder of its videos | `movie` |
| Series keyed by a folder | `tvshow.nfo` in that folder | `tvshow` |
| Series keyed by a loose video | none | |

- `movie.nfo` counts only for a folder unit. In a folder of several films it
  cannot say which one it means.
- A file with another root (`episodedetails`, `season`, `musicvideo`) is not
  about the unit and is ignored. An episode's own id must never become the
  series' id.
- Two files of one unit that name different titles are a contradiction: neither
  is used, the scan continues by name, and the diagnostics say so.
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

`title`, `originaltitle` and `year` (or the year of `premiered`) are read as a
check on the ids and, when there is no usable id, as a better search query than
the file name. A bare numeric `<id>` is ignored, because its meaning depends on
the program that wrote it. An id that does not match its format (`tt` and 7 to 10
digits; a positive integer) is treated as absent.

Plots, ratings, artwork, watched marks and user ratings are not read. The
catalogue supplies the text and pictures of a matched title, as it does now.

### Reading safely

An NFO file is untrusted input from a disk that may hang.

- At most 2 MB. Larger files are ignored.
- The real path must be a regular file inside this library's root and outside
  every library nested in it. A symbolic link that leads out is ignored. The
  check and the read use one descriptor, opened without blocking on a FIFO.
- The whole lookup for one unit has five seconds. A disk that does not answer
  costs the hint, never the scan.
- Encoding: a byte-order mark, then the XML declaration, then UTF-8, then
  Windows-1252.
- Parsed with `saxes`, a streaming parser that loads nothing external and
  expands no declared entity. A document type declaration is skipped. Depth and
  element count are bounded.
- Reading stops at the end of the root element, so the bare link Kodi allows
  after it is harmless.
- A file that is not well formed before that point is ignored as a whole. A
  half-read file is not evidence.
- Its content never reaches a log. A diagnostic names the file, the kind of id
  and the outcome.

## How a hint becomes a match

The order inside `identify`:

1. An id in the file or folder name, exactly as today.
2. The NFO file.
3. The title search, exactly as today, or with the NFO file's title and year
   when it has them and no id worked. The scoring rules do not change.

If an id in the name leads nowhere, today's code stops. With the switch on it
continues to the NFO file.

**Resolving an id.** IMDb first: `metadata(kind, id)`. TMDB next, through
`LibraryCandidates.resolveSelected`, which turns it into an IMDb id when TMDB
knows one, as choosing a match by hand does. TVDB last, through TMDB's `/find`
with `external_source=tvdb_id`, otherwise an addon with that prefix. The kind is
the unit's own; unlike a hint in a name, an NFO id is never tried as the other
kind, because the root element already says which it is.

**Checking it.** An NFO file can be copied from another film. When the file
states a title or a year, the record the id leads to has to agree with it:

- a stated year within one year of the record's, and
- a stated title or original title that matches one of the record's names by the
  existing `titleSimilarity`, at 0.8 or more.

When both can be compared, one of them agreeing is enough: a translated title
with the right year is common, and so is a re-release year with the right title.
When only one can be compared, it decides. When the file states neither, the id
stands on its own, as an id in a file name does.

The file name of the video is deliberately **not** part of the check. A name the
scan cannot read is exactly the case an NFO file helps with.

**The result.**

| Check | Result |
| --- | --- |
| Agrees | Bound at once: `source: "scan"`, unlocked, evidence `nfo` in the log |
| Disagrees | A proposal with the reason `nfo`, for a person to confirm |
| No record for the id | On to the next id, then the title search |
| The provider failed | The title stays unmatched and is **not** remembered as searched, so the next scan asks again |

## Existing libraries

Turning the switch on changes no binding.

- **Titles without a match** are looked at by the next scan. A remembered
  fruitless search does not hide a new NFO file: the remembered row stores the
  name of the NFO file it saw, and a unit whose file name is new or different is
  searched again.
- **Titles the scan matched** are only revisited by **Library tools → Recheck
  automatic matches**. The recheck asks the NFO file first, and a different
  answer becomes a correction to confirm, never a silent change.
- **Matches made by a person or a download**, locked records and excluded items
  are never touched.

**Noticing new files.** With the switch on, the walk also reports the names of
`.nfo` files it passes. They come from the folder listing it already reads, so
there is no extra disk call per file. The names join the library's fingerprint,
and the folder watch stops ignoring them. A file whose *content* changed under
the same name is picked up by **Find metadata** or a full scan, not by the
automatic one.

Clearing or changing the switch drops the library's fingerprint, so the next
automatic check looks at it.

## Settings and interface

`LibraryRecord.readNfo?: boolean`, absent means off. It sits in the library
editor under **Automatically look up metadata**:

> **Read NFO files**
> Use the `.nfo` files Jellyfin, Emby or Kodi left beside your videos to
> identify titles. Nothing is written to the folders.

- Administrators only, as every library setting. Local libraries only; a
  Jellyfin, Emby or Plex library has its own identities.
- It works on a read-only library.
- It is independent of the automatic lookup: with that off, a manual scan still
  reads NFO files.
- A proposal with the reason `nfo` says "The NFO file names a different title
  than its id".
- New texts go into all ten web catalogues.
- The configuration backup carries only a library's name, type and root, so the
  switch is not exported, like the other library switches.

## Delivery

One pull request, two commits that each pass on their own:

1. **Reader and resolver.** `server/src/library-nfo.ts`: find, read, parse and
   check, with no knowledge of the scan. `tmdbFindTvdb` in `tmdb.ts`.
2. **Scan, recheck, walk, switch.** `library-scan.ts`, `library.ts`,
   `library-watch.ts`, `libraries.ts`, `routes/libraries.ts` and
   `LibraryManager.tsx`.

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
- **Nothing is written:** a scan of a library mounted read-only leaves the tree
  byte for byte as it was.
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

## Decisions for the owner

1. **A file that disagrees with its own id** becomes a proposal. The alternative
   is to trust the id. Recommended: proposal.
2. **Links in release-group text files** are ignored. They would identify more
   films, at the risk of a wrong link binding a wrong film. Recommended: leave
   out until somebody misses them.
