# Trakt

If you use [Trakt](https://trakt.tv), you can connect it. What you finish here goes to
your Trakt history, and what you watched elsewhere gets marked here. It works in the
browser, in the desktop apps and on Android TV.

The two won't always match exactly. If you clear your history here, for example, it
stays on Trakt.

Uses Trakt but is not endorsed or certified by Trakt.

## What the administrator does once

Trakt wants every server to have its own app registered there. It takes a few
minutes and you do it once. Until then accounts see **No Trakt app is set up on this server yet**.

1. Sign in at [developer.trakt.tv/apps](https://developer.trakt.tv/apps) and
   create an app.
2. As the redirect URI enter the one the page in step 4 shows
   (`urn:ietf:wg:oauth:2.0:oob`). An app in development is enough for up to 16
   people.
3. Copy its **Client ID**. No client secret is needed.
4. In Stremio Offline open **Settings → Services and notification channels →
   Trakt app**, paste the Client ID and save it.

Trakt needs the server's SQLite storage, which every current installation uses,
and the server's secret key. If the settings say the key is unavailable, see
[Remote media servers](configuration.md#remote-media-servers).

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
- **What you mark watched by hand**, with the title's release date, also at a
  title of Jellyfin, Emby or Plex. Taking the mark back removes it from Trakt too.
- **What you are watching now**, while it plays.

When Trakt cannot be reached, the server tries again later. The settings show how
many changes are waiting and how many could not be sent, for example because Trakt
does not know the title.

Not sent:

- plays and watched marks while **Settings → Search and history → Remember where
  you stopped** is off; changes to your Trakt watchlist still go through,
- [random plays](browsing.md#play-random),
- files the library could not identify,
- plays from Jellyfin, Emby and Plex. Use those servers' own Trakt plugins, or
  the play would be counted twice.

## What comes from Trakt

After connecting, and then every three hours, the server reads your Trakt
history and marks those films and episodes watched here. **Sync now** does it at
once. Reading only ever adds marks; it never removes one you made here. Titles
without an IMDb or TMDB id are left out and counted.

Your **Trakt watchlist** becomes a list of the same name, pinned to Home, with up
to 1,000 titles, unless the account already has 200 lists. Adding or removing a
title here changes it on Trakt as well; a title without an IMDb or TMDB id cannot
be added. If you delete the list or
**Unlink** it, it is not created again.

## Disconnecting

**Disconnect** in the same place removes the connection, drops the changes still
waiting and stops updating the watchlist, and the server asks Trakt to withdraw
its permission. What was already sent stays on Trakt. Watched marks and list
entries that came from there stay here.

If Trakt no longer accepts the connection, the settings ask you to connect
again; nothing that was waiting is lost.

## Related

- [Accounts → Lists](users.md#lists)
- [Status per title](users.md#status-per-title)
