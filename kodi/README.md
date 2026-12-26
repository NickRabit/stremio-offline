# Kodi client

A client of the [Kodi client specification](../docs/kodi-client-spec.md): sign-in by
code or by name and password, the rows of Home, catalogues, search, libraries, title
pages with sources and related titles, seasons and episodes, addon subtitles, and
playing in Kodi's own player.

- Leaving a film with Back stops it.
- Accounts remembered on this device are offered when a session expires. Account settings can add
  or remove an account and change its picture.
- Skip intro, recap and credits appear over the picture. The account decides whether intros
  and recaps are skipped automatically.
- The next episode is offered at the account's chosen point before the end, or after the
  episode when that is the account's setting. The card plays it after 5 seconds;
  OK plays it now and Back closes it. After several episodes in a row Kodi asks whether you
  are still watching.
- Sources are looked for as soon as a title page opens. Every library and addon is
  asked at once, and the list fills as they answer.
- OK on an episode chooses it. Play, Sources and Watched then belong to that episode.
- Home reads Continue watching and Favourites again on every return.

The pages, texts, colours and icons follow the Android TV app. `python3 sync_tv.py` in this
folder takes the shared texts, colours and icons over from it, and a test fails when they
drift. Only what the TV app has no words for lives in `strings.json`, in English and Czech.

MP4, MKV, WebM, TS, AVI, MPEG, Windows Media and FLV play as they are. A film the server
has to convert plays and resumes, but cannot be seeked and shows no length.

## Build and test

```bash
python3 kodi/build.py
```

The zip lands in `kodi/dist/`. The add-on carries the version of the server, from the
root `package.json`. The skin, its pictures and the texts are generated;
the sources are `build.py`, `skin/`, `strings.json` and the TV app's texts.

```bash
cd kodi && python3 -m unittest discover -s tests -t .
```

The code has to run on Python 3.9. `tests/fake_kodi.py` stands in for Kodi, so the pages
are tested without it.

## Install

The Docker image carries the add-on, and Kodi installs and updates it straight from
your server. The address is in Settings, Account, Kodi; it is the server's own address
with `/kodi/` at the end. The desktop builds do not carry the add-on yet.

1. In Kodi, turn on Settings, System, Add-ons, Unknown sources.
2. Settings, File manager, Add source: type the address.
3. Settings, Add-ons, Install from zip file: open the source and pick
   `repository.stremio.offline`.
4. Install from repository, Stremio Offline Repository: install Stremio Offline.
5. Start Stremio Offline under Add-ons, Program or Video add-ons.
6. Type the server's address, then confirm the code on your phone or sign in with your
   name and password.

Kodi looks for a newer version about once a day. The repository keeps the address it
was installed from, so install it again when the server's address changes. An add-on
installed earlier from a zip file stays signed in when the repository replaces it.

`/kodi/` answers without a sign-in, because Kodi has none. It gives out the program only.

The server should be 0.8.77 or newer; before that a seek can stop for about
20 seconds. With secure mode off on a server older than this add-on, pictures are missing.
Diagnostics are under the account, About.
