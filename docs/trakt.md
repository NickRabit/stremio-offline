# Trakt

Connect an account to [Trakt](https://trakt.tv) and both sides keep the same
history: what you finish here is written to Trakt, and what you watched
elsewhere is marked watched here. It works in the browser, in the desktop apps
and on Android TV.

Uses Trakt but is not endorsed or certified by Trakt.

## What the administrator does once

The server needs a Trakt app of its own. Nothing is preset, so until this is
done accounts see **No Trakt app is set up on this server yet**.

1. Sign in at [developer.trakt.tv/apps](https://developer.trakt.tv/apps) and
   create an app.
2. As the redirect URI enter the one the page in step 4 shows
   (`urn:ietf:wg:oauth:2.0:oob`). An app in development is enough for up to 16
   people.
3. Copy its **Client ID**. No client secret is needed.
4. In Stremio Offline open **Settings → Services and notification channels →
   Trakt app**, paste the Client ID and save it.

Trakt needs the server's SQLite storage, which every current installation uses.

## Connecting an account

Each adult connects their own Trakt account:

1. Open **Settings → Account**, find **Trakt** and select **Connect Trakt**. On
   Android TV it is the **Trakt** row in the settings.
2. Open the link on a phone or computer, or scan the QR code, and enter the
   code shown.
3. Approve it on Trakt. The page then says who is connected.

A child account cannot be connected. An administrator sees in **Settings →
Users** which accounts are connected and can disconnect them.

## What is sent

- **Films and episodes you finish**, that is, watch to 94 %.
- **What you mark watched by hand**, with the title's release date. Taking the
  mark back removes it from Trakt too.
- **What you are watching now**, while it plays.

Something that could not be sent waits and is sent later; the settings show how
many are waiting.

Not sent:

- anything while **Settings → Search and history → Remember where you stopped**
  is off,
- [random plays](browsing.md#play-random),
- files the library could not identify,
- plays from Jellyfin, Emby and Plex. Use those servers' own Trakt plugins, or
  the play would be counted twice.

## What is taken over

After connecting, and then every three hours, the server reads your Trakt
history and marks those films and episodes watched here. **Sync now** does it at
once. Reading only ever adds marks; it never removes one you made here. Titles
without an IMDb or TMDB id are left out and counted.

Your **Trakt watchlist** becomes a list of the same name, pinned to Home. Adding
or removing a title here changes it on Trakt as well. If you delete the list or
**Unlink** it, it is not created again.

## Disconnecting

**Disconnect** in the same place withdraws the server's permission at Trakt.
What was already sent stays on Trakt, and what was taken over stays here.

If Trakt no longer accepts the connection, the settings ask you to connect
again; nothing that was waiting is lost.

## Related

- [Accounts → Lists](users.md#lists)
- [Status per title](users.md#status-per-title)
