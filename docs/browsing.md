# Home, search and the title detail

Where things are and how to change them. All of it is per account, so nobody else at
home can mess up your Home, and they see a list of yours only when you share it.

![Home with the Spotlight and Continue watching](images/v0.8/home.jpg)

## Home

Home is made of rows and you choose which ones. Child accounts are the exception:
they always have Continue watching, Favourites, Recently added and a list, if you
gave them one. These rows are there from the start:

| Row | What it shows |
| --- | --- |
| **Continue watching** | Films and episodes you have started, and the next episode of a series |
| **Favourites** | What you starred |
| **Tonight** | Up to twelve titles from your libraries, picked anew each day. Those you have not started come first; unfinished favourites fill the spare places |
| **Because you watched** | Recommendations drawn from something you watched in the last two weeks. Adult accounts only, needs a TMDB key |
| **New episodes** | Released episodes of the series you follow |
| **Ready to play** | Your recently completed downloads |
| **Recently added** | New titles in your libraries |
| **To confirm** | Uncertain library matches waiting for an administrator |

You can add rows from addon catalogues, your lists and rows with a filter. An empty
row doesn't show.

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

**Reset to default** restores the original rows and their order, shows hidden rows
again and clears the catalogues you added and the Spotlight. Your filtered rows
stay. On Android TV, **Settings → Appearance and browsing → Home screen** moves
and hides the rows of the same account.

![Arranging the rows of Home](images/v0.8/settings-home.jpg)

### Spotlight

The **Spotlight** shows large pictures at the top of Home and changes them every
eight seconds. Choose up to three of the rows you show, and it takes from them
the titles that have a wide picture. **Previous** and **Next** change the picture,
and the slideshow can be paused; it starts paused on a device that asks for
reduced motion. It is off until you choose a row, and a child account has none.

## Catalogues

**Catalog** opens one catalogue at a time. The picker at the top lists them by
addon, split into films and series, and a genre filter appears when the
catalogue offers one.

Selecting a title opens either a side panel with its sources, or the full
detail. The switch above the results changes it, and so does **Settings →
Appearance and browsing → Selecting a catalogue title**.

Some episodes have no picture in the catalogue. With a TMDB key the server looks
for one there and shows it only when it is sure that it belongs to the same
episode. This needs secure mode, which is on by default; without it the browser
loads the pictures by itself.

![The catalogue with a film's side panel](images/v0.8/catalog.jpg)

## Search

**Search** in the page header looks everywhere at once: in the addon
catalogues, in your libraries and in connected Jellyfin, Emby and Plex servers.
Narrow it to catalogues or libraries, and to films or series. Which addons take
part is set for each addon; see
[Search scopes](downloads.md#search-scopes-and-addon-settings).

The same title from several places is one result. Titles are joined by their ids,
or by name and year. One that an addon lists without a year joins the only result
of the same name; selecting that result asks which version to open.

With a TMDB key, an adult who searches for a name also sees a **People** row with
actors, directors and writers, as long as the search includes catalogues.
Selecting one opens their **filmography**. What you
already have in a library comes first and is marked. Selecting a name under
**Cast and crew** in a title's detail opens the same page.

Recent searches are suggested on all your devices. **Settings → Search and
history** turns that off and deletes them.

## The title detail

It looks the same for something from an addon, from your library or from a media
server.

![A film's detail](images/v0.8/detail.jpg)

- **What will play.** Below **Play** the detail names the source, the video,
  the audio, the subtitles and the file before you start. **1 more**, or the
  arrow beside **Play**, offers the other sources, your own copy among them.
- **Ratings** from IMDb and TMDB, and from Rotten Tomatoes, Metacritic and
  Letterboxd when an administrator added an
  [MDBList key](library-metadata.md#ratings-from-mdblist). For adults, a rating opens the title on that site when there is a link
  to it.
- **Watched.** Mark a film or an episode, or take the mark back. **Watched marks**
  above the episodes does it for a season, the whole series, or everything up to
  an episode. A title of Jellyfin, Emby or Plex that the app can name shares its marks
  with the catalogue and your library; any other keeps a mark of its own.
- **Favourite.** The star of a series is the same at all its episodes. That holds for a
  series of Jellyfin, Emby or Plex that the app cannot name as well.
- **Status.** Watching, Planned, Finished or Dropped; see
  [Status per title](users.md#status-per-title).
- **Rate.** Your own rating from 1 to 10; see [Rating a title](users.md#rating-a-title).
- **More to watch.** Other parts of the same film series, similar titles, and
  rows an addon supplies, such as more from the same studio. **Show all** beside a
  row opens the rest of it. The film series says which films you have, and
  **Download missing films** [adds the rest to the queue](downloads.md#missing-films-of-a-series).
- **To library** and **To device** save the title; see
  [Addons and downloads](downloads.md).
- **On TV** and **Together** play it
  [on a television](playback.md#playing-on-a-television) or
  [with somebody else](playback.md#watching-together).

A series opens on the episode you would watch next. Episodes show their
picture, description and what you have watched. **Season 1** and **Whole
series** download many episodes at once.

![Episodes of a series](images/v0.8/detail-series.jpg)

The age rating, cast photos, the film series and episode ratings come from TMDB,
and so do similar titles unless an addon supplies its own. That needs a key,
which is free, in **Settings → Services and notification channels**. Without one
the detail shows what the addon knows. A series from your own library or a media
server has the same episode ratings and season posters once the app knows which
title it is.

## Lists

Make a **list** for anything you like: films for the children, a wish list, what to
watch at Christmas. Add a title with **To list** in its detail, change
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

While **Remember where you stopped** is on, a random play saves your position like
any other. It does not move the series' next episode, and it is not sent to
Trakt.

## Appearance

| Setting | Where | What it does |
| --- | --- | --- |
| **Interface size** | General | Enlarges text and controls up to 150 %, for this device only |
| **Start page** | General | The page the app opens on |
| **Tile size**, **Tile shape on each page** | Appearance and browsing | Five sizes; posters or wide pictures for each page |
| **Selecting a Continue watching card** | Playback and subtitles (on Android TV in Appearance and browsing) | Opens the detail, or plays from where you stopped |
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
