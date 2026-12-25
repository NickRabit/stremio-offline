# Kodi client (trial)

Step 1 of the [Kodi client](../docs/kodi-client-spec.md): sign-in by code, the rows of
Home, and playing a film, an episode or a library file in Kodi's own player. It exists
to find out whether the idea works on a real box.

Not there yet: catalogues, search, title pages, series pages, folders, Jellyfin, Emby
and Plex, addon subtitles, a password sign-in, automatic updates.

A film the server has to convert plays and resumes, but cannot be seeked and shows no
length.

## Build and test

```bash
python3 kodi/build.py
```

The zip lands in `kodi/dist/`. The skin, its pictures and the texts are generated;
the sources are `build.py` and `strings.json`.

```bash
cd kodi && python3 -m unittest tests.test_addon
```

The code has to run on Python 3.9.

## Install

1. In Kodi, turn on Settings, System, Add-ons, Unknown sources.
2. Copy the zip to a USB stick or a shared folder the box can see.
3. Settings, Add-ons, Install from zip file.
4. Start Stremio Offline under Add-ons, Program or Video add-ons.
5. Type the server's address and confirm the code on your phone.

The server should be 0.8.77 or newer; before that a seek can stop for about
20 seconds. Back on Home opens a menu with Diagnostics.
