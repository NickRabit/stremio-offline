# Home, search and the title detail

How to find something to watch, and how to arrange the app around what you
watch. Everything here belongs to the signed-in account: another person on the
same server has their own Home, lists, progress and settings.

![Home with the Spotlight and Continue watching](images/v0.8/home.jpg)

## Home

Home is made of rows. The built-in ones are:

| Row | What it shows |
| --- | --- |
| **Continue watching** | Films and episodes you have started, and the next episode of a series |
| **Favourites** | What you starred |
| **Tonight** | Up to twelve titles from your libraries that you have not started, a different set each day |
| **Because you watched** | Recommendations drawn from something you watched in the last two weeks. Adult accounts only, needs a TMDB key |
| **New episodes** | Released episodes of the series you follow |
| **Ready to play** | What was downloaded lately |
| **Recently added** | New titles in your libraries |
| **To confirm** | Uncertain library matches waiting for an administrator |

Rows from addon catalogues, lists you pinned and your own filtered rows stand
between them. A row with nothing in it is not drawn.

### Arranging it

**Settings → Home screen** lists every row in its order. Move a row with the
arrows, hide it with its switch, and add more:

- **Add a catalogue** puts a catalogue of any addon you may use on your Home.
- **Add a filtered row** makes a row from your libraries: films or series, all
  or chosen libraries, genres, the longest running time, a range of years,
  whether you have started it, and an order. "Unwatched comedies under 100
  minutes" is one such row. **Random** order adds a **Shuffle** button to the
  row. Genres and length need a TMDB key. An account can have ten of them.
- **Pin to Home**, on a list's page, adds that list.

**Reset to default** puts the rows back in their original order and keeps your
filtered rows. The same settings are on Android TV, where **Settings → Home
screen** arranges the rows for the same account.

![Arranging the rows of Home](images/v0.8/settings-home.jpg)

### Spotlight

The **Spotlight** is a large picture at the top of Home that changes every
eight seconds. Choose up to three of the rows you show, and it takes its titles
from them. It has buttons to go back, on, and to pause. It is off until you
choose a row, and a child account has none.

## Catalogues

**Catalog** opens one catalogue at a time. The picker at the top lists them by
addon, split into films and series, and a genre filter appears when the
catalogue offers one.

Selecting a title opens either a side panel with its sources, or the full
detail. The switch above the results changes it, and so does **Settings →
Appearance and browsing → Selecting a catalogue title**.

![The catalogue with a film's side panel](images/v0.8/catalog.jpg)

## Search

**Search** in the page header looks everywhere at once: in the addon
catalogues, in your libraries and in connected Jellyfin, Emby and Plex servers.
Narrow it to catalogues or libraries, and to films or series. Which addons take
part is set for each addon; see
[Search scopes](downloads.md#search-scopes-and-addon-settings).

With a TMDB key, a search for a name also shows a **People** row with actors,
directors and writers. Selecting one opens their **filmography**. What you
already have in a library comes first and is marked. Selecting a name under
**Cast and crew** in a title's detail opens the same page.

Recent searches are suggested on all your devices. **Settings → Search and
history** turns that off and deletes them.

## The title detail

A film or series looks the same whether it comes from a catalogue, a library or
a media server.

![A film's detail](images/v0.8/detail.jpg)

- **What will play.** Below **Play** the detail names the source, the video,
  the audio, the subtitles and the file before you start. **1 more**, or the
  arrow beside **Play**, offers the other sources, your own copy among them.
- **Ratings** from IMDb and TMDB, and from Rotten Tomatoes, Metacritic and
  Letterboxd when an administrator added an
  [MDBList key](library-metadata.md#ratings-from-mdblist). Each opens the title
  on that site.
- **Watched.** Mark a film, an episode, a season, or everything up to an
  episode, or take the mark back.
- **Status.** Watching, Planned, Finished or Dropped; see
  [Status per title](users.md#status-per-title).
- **More to watch.** Other parts of the same film series, similar titles, and
  rows an addon supplies, such as more from the same studio.
- **To library** and **To device** save the title; see
  [Addons and downloads](downloads.md).
- **On TV** and **Together** play it
  [on a television](playback.md#playing-on-a-television) or
  [with somebody else](playback.md#watching-together).

A series opens on the episode you would watch next. Episodes show their
picture, description and what you have watched. **Season 1** and **Whole
series** download many episodes at once.

![Episodes of a series](images/v0.8/detail-series.jpg)

The age rating, cast photos, similar titles, the film series and episode
ratings come from TMDB and need a key in **Settings → Services and notification
channels**. The key is free. Without one the detail shows what the addon knows.

## Lists

**Lists** holds named collections of your own: a series of evenings, films for
the children, a wish list. Add a title with **To list** in its detail, change
the order by hand, share the list with other adults on the server, and pin it
to Home. Lists can also come from MDBList, IMDb, Letterboxd and Trakt. See
[Accounts → Lists](users.md#lists).

![A list of films](images/v0.8/lists.jpg)

## Play random

**Play random** plays a folder and its subfolders in random order. Every title
starts from the beginning, the player moves on to the next random one, and
nothing repeats until everything has played. It works in local, Jellyfin and
Emby libraries.

- On the web it is the shuffle button in the library toolbar, for the folder
  shown, and an item in a folder's **⋮** menu.
- On Android TV it is in the menu of a folder or library card: press **Menu**,
  or hold **OK**.

A random play saves where you stopped but does not move the series' next
episode, and it is not sent to Trakt.

## Appearance

| Setting | Where | What it does |
| --- | --- | --- |
| **Interface size** | General | Enlarges text and controls up to 150 %, for this device only |
| **Start page** | General | The page the app opens on |
| **Tile size**, **Tile shape on each page** | Appearance and browsing | Five sizes; posters or wide pictures for each page |
| **Selecting a Continue watching card** | Appearance and browsing | Opens the detail, or plays from where you stopped |
| **Device name** | General | What this device is called in the list of signed-in devices |

After a server update an open page loads the new version by itself the next time
you move to another part of the app, never while something plays.

## When the internet is down

Libraries stored on the server keep working without an internet connection: the
app shows the details it saved earlier and plays the local files. Catalogues,
addon sources and media servers elsewhere come back with the connection.

## Related

- [Playback](playback.md)
- [Libraries](libraries.md)
- [Android TV app](android-tv.md)
- [Accounts](users.md)
