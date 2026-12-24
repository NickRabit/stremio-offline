# NFO files

Status: reading is implemented in 0.8.13; [writing](#writing) in 0.8.27. Approved by the owner on 2026-12-19, off by default; on 2026-12-23 the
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
reinstall only if an NFO file says the same. That needs [writing](#writing).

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

## Writing

Status: implemented in 0.8.27.

A match somebody made by hand is lost with the application's data. With **Write
NFO files** on for a library, it is also kept in a small file beside the video, so
a reinstalled application can read it back.

- **Off by default, per library, separate from reading.** With it off no `.nfo`
  file is created or changed, and a match leaves the folders alone.
- **Only a match a person confirmed** is written: picked in the match dialog or
  confirmed from a proposal. Automatic matches and downloads are not.
- **Only our own files are ever touched.** A file from Jellyfin, Emby, Kodi or a
  person stays as it is, and so does one of ours that somebody edited.
- **No needless writes.** A file is written when it is missing or its content
  would change.

### A tidy-up, not a step of the match

The file is not written by the match, a rename or a move. After any of them the
library is marked, and once it is quiet a **tidy-up** compares what the matches say
with what lies in the folders and puts our own files right. This is the whole
mechanism:

- Nothing waits for it, nothing fails because of it, and there is no queue or
  journal of its own. A tidy-up that is interrupted is finished by the next one.
- After a rename or a move the next tidy-up writes the file at the new place. The
  journals stay as they are.

A library is marked when the application starts, when the switch is turned on, when
a match in it is confirmed, and when a rename or a library job that touched it
ends. A scan marks nothing: it makes no match this feature writes, and our own new
file would otherwise come back as a reason to look again. The tidy-up runs 30
seconds after the last mark, one title at a time. It takes the title's paths the
way a rename does and never waits for them. When they are held, or a library job,
a scan or a download into the library runs, or the root is unreachable or not
writable, it stops, the library stays marked, and the question is asked again a
minute later without touching the disk. A full or failing disk ends the pass, and
the library has its turn again half an hour later. A test instance, which runs on a
copy of another one's matches, writes nothing.

Holding the paths, it reads the match and the switch again right before it writes.
The removals below go through the same line, one per library, so a match removed
meanwhile cannot get its file back. A request waits for
such a removal five seconds at most.

### Which file

| Match | File |
| --- | --- |
| A film | `<video name>.nfo` beside each of its videos that is not an extra |
| A series, matched on its folder | `tvshow.nfo` in it |
| Anything else: one episode, a series on a loose video, a match of the other kind than the library gives the title | none |

`movie.nfo` is never written: it is about a folder, and stops being true when
another film joins it.

A title gets no file at all in the cases below. When a person has confirmed a match
in it, the files of ours it still has are removed as well, because they state an
older one.

- its videos do not all carry the same match, because the reader takes one answer
  for the whole title;
- it is matched by an id that is neither IMDb nor TMDB;
- an id in the name of its folder or of one of its videos is not the confirmed one.
  The reader takes such an id first, and in a video's name only when the title has
  an NFO file at all, so ours would bring the wrong title to life. An id of another
  provider beside it counts as a different one, because nothing here can compare them;
- another video in the folder has the same name with another extension, or the name
  would be `movie.nfo` or `tvshow.nfo` for a video;
- a fresh listing of its folders shows any `.nfo` file the reader would use for it
  that is not ours, or cannot be read. Two programs' files about one title could
  contradict each other, and the reader would then use neither.

### What is in it

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!-- Stremio Offline 1; check 4f0c1a2b9d3e. An edited file is left alone. -->
<movie>
  <uniqueid type="imdb" default="true">tt1160419</uniqueid>
</movie>
```

- One id, the one the title is matched by: IMDb, or TMDB when it has no IMDb id.
- `check` is the start of a SHA-256 over the rest of the file. **A file is ours when
  it is exactly this text with a check that fits.** That needs no record, so it
  survives a reinstall, and a file somebody corrected, even in the id alone, is
  theirs from then on.
- **No title, year, plot or picture.** Other programs prefer a local file over their
  provider, so a title in this account's language would replace theirs. Jellyfin
  and Emby document the typed id; that they fill in the rest from an id alone has to
  be tried on a real server before the interface promises anything about them.

### Reading our own file

As any other NFO file: the reader does not change. After a reinstall a title whose
file name fits, or says nothing, is matched at once. **Where the name says another
title, the match comes back as a proposal**, to be confirmed with one click. The
name is the only thing that notices a film replaced by its remake with the old file
still beside it, so our file is not trusted over it.

Artwork does not change either: while reading is on, a title with an NFO file, ours
too, keeps its new pictures in the application's store.

### What the tidy-up does

For each title of a marked library:

- **Confirmed by a person,** for a film on at least one of its videos: write our file,
  or rewrite it when its content differs.
- **Not matched, or matched by a scan or a download:** nothing. After a reinstall
  every title is in this state, and its file is the only thing that remembers the
  match.

A file without its video is never searched for or removed: the video may only be
away. What the application itself leaves behind it knows at that moment, so it
removes our file right away in three places, best effort, logging a failure:

- **a match is removed:** our file for the title, or the next installation would
  bring the match back;
- **a single video is renamed, moved away or deleted:** our file under its old name;
- **a folder is left with nothing but our files:** they go, and the folder with
  them. Today `tvshow.nfo` would keep it in place.

The last two happen with the switch off too: such a file is ours and about a video
that is no longer there. Moving, copying, renaming or deleting a
whole folder takes everything in it along, as today, also into a library that
writes no NFO files. Files of other programs beside a single video stay where they
are, as today.

### Writing safely

- The folder's real path has to lie inside this library's root and outside every
  library nested in it, as for reading.
- A new file is opened for exclusive creation and written in one call, so it can
  replace nothing. If the write fails, what it created is removed, after a look
  that the name still leads to that very file. A cut-off file left by a crash is not
  ours by its check, is ignored by the reader, and is logged.
- A changed file is written in full beside the old one, which is read once more
  right before the rename and left alone when it is no longer ours. In the instant
  between the two an edit could still be lost; no portable call closes that gap.
- Every removal reads the file first and leaves it when it is not ours.
- A symbolic link or anything that is not a regular file is never written to,
  replaced or removed.
- A log line names the kind of failure and never the title.

### Interface

`LibraryRecord.writeNfo?: boolean`, absent means off, under **Read NFO files** in
the library editor and disabled for a read-only library:

> **Write NFO files**
> Keeps every match you confirm in a small .nfo file beside the video. A later
> installation reads it back. Files from other programs are never changed.

Turning it on also covers the matches confirmed before. Administrators only, local
libraries only, all ten web catalogues. A library split off another one is created
with the same value.

### Delivery

One pull request, two commits that each pass on their own:

1. **Our file.** `server/src/library-nfo-own.ts`: render, recognise, create, replace
   and remove one file.
2. **Tidy-up and switch.** `server/src/library-nfo-write.ts`: the marks, the comparison, the three removals, the library
   editor.

Tests that have to fail without the code:

- a foreign, an edited and a linked file survive a match, a change of match, a
  removed match, a deleted video and a tidy-up, byte for byte;
- a second tidy-up writes nothing (asserted on the file system calls);
- with the switch off, a match leaves the tree as it was;
- match by hand under a name that says nothing, drop the application's data, scan
  with reading on: the same title is bound. Under a name of another film it is
  proposed;
- drop the application's data and run a tidy-up: no file is removed;
- rename, and move into another library with the switch on and off: one file, at the
  new place, or none;
- a video whose name carries another id than the confirmed one: no file;
- a match corrected to an id of another provider: the old file is gone;
- two copies of one film, one of them away: both files stay;
- both versions matched together, then one of them to another film: no file of ours
  is left;
- a match removed while the tidy-up is at that title: no file;
- a restart: the tidy-up looks once and writes nothing;
- a library job that starts during a tidy-up; an unreachable root; a full disk; a
  folder without write permission.

### Later

- Downloads: the title was picked from a catalogue, so its identity is as certain as
  a match by hand. The owner's decision names matches a person confirmed only.
- Carrying other programs' `<video name>.nfo` along on a rename, as subtitles are.
- Adding an id to another program's file.
- A title and plot from the file for videos no catalogue knows, and links in
  plain-text files.

### What the review changed

Reviewed three times by a second model on 2026-12-24. The first form wrote the file
as part of the match and carried it through the journals of renames and moves; it
could wait for itself, lose an edit and replace somebody else's file. The tidy-up
replaced it. The second form trusted our own file by the size of its video and
removed files left without one; both could be wrong about a replaced or absent
video and went. The implementation was reviewed as well; what it changed is in the
text above. Not taken: refusing to move a video beside a foreign `.nfo` of its
name, which reading alone allows today.

## Decisions

Both follow the recommendation this design was approved with; the owner can still
change either.

1. **A file that disagrees with its own id**, or with the name of the video,
   becomes a proposal. The alternative is to trust the id.
2. **Links in release-group text files** are ignored. They would identify more
   films, at the risk of a wrong link binding a wrong film. They stay out until
   somebody misses them.
