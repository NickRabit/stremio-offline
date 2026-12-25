# Kodi client (trial)

Steps 1 and 2 of the [Kodi client](../docs/kodi-client-spec.md): sign-in by code, the
rows of Home, catalogues, search, title pages with sources and related titles, seasons
and episodes, addon subtitles, and playing in Kodi's own player.

Not there yet: the next episode by itself, folders of the libraries, Jellyfin, Emby and
Plex, a password sign-in, languages other than English and Czech, automatic updates.

A film the server has to convert plays and resumes, but cannot be seeked and shows no
length.

## Build and test

```bash
python3 kodi/build.py
```

The zip lands in `kodi/dist/`. The skin, its pictures and the texts are generated;
the sources are `build.py` and `strings.json`.

```bash
cd kodi && python3 -m unittest discover -s tests -t .
```

The code has to run on Python 3.9. `tests/fake_kodi.py` stands in for Kodi, so the pages
are tested without it.

## Install

1. In Kodi, turn on Settings, System, Add-ons, Unknown sources.
2. Copy the zip to a USB stick or a shared folder the box can see.
3. Settings, Add-ons, Install from zip file.
4. Start Stremio Offline under Add-ons, Program or Video add-ons.
5. Type the server's address and confirm the code on your phone.

The server should be 0.8.77 or newer; before that a seek can stop for about
20 seconds. With secure mode off on a server older than this add-on, pictures are missing.
Back on Home opens a menu with Diagnostics.
