# Your library in Stremio and Nuvio

Stremio Offline can publish itself as a **private addon** for one account. Paste
its address into Stremio or Nuvio, on a Samsung TV or anywhere else, and the
client shows the same rows as the app's Home: your libraries, your Jellyfin,
Emby and Plex libraries and the catalogues of your addons. Every title opens and plays
through your server.

No new app goes on the television. The household keeps the player it already
knows, and the NAS does the work:

- **One address for everything.** For these rows, their sources and the video
  the TV talks to your server and nothing else. It never contacts a debrid
  service, an addon or a Jellyfin server for them, and their addresses and
  tokens never reach it. The client's own metadata addon is the exception: see
  [Security and privacy](#security-and-privacy).
- **Any client that speaks the addon protocol.** A client that installs a
  Stremio addon from a manifest URL can use it. Stremio and Nuvio are the
  clients it is built and tested for.
- **The account's rights, live.** The TV sees exactly what the account sees in
  the app. Take a library away or remove the link, and the rows empty and a
  film that is already playing stops.

## How it works

Every request from the TV goes to the server. The server checks the account,
then fetches from wherever the title lives:

```mermaid
flowchart LR
    TV["Stremio or Nuvio<br/>on the TV"]

    subgraph NAS["Your server (Stremio Offline)"]
        direction TB
        ADDON["Private addon<br/>one link per account"]
        CHECK["Access check<br/>on every request"]
        PROXY["Media proxy<br/>files, streams, subtitles, posters"]
        ADDON --> CHECK --> PROXY
    end

    LIB[("Libraries<br/>on the NAS")]
    JF["Jellyfin, Emby<br/>or Plex"]
    ADD["Your addons<br/>and debrid service"]
    META["Metadata<br/>and artwork"]

    TV <-->|"rows, detail,<br/>sources, video"| ADDON
    PROXY --> LIB
    PROXY --> JF
    PROXY --> ADD
    PROXY --> META
```

What the TV asks for and what it gets back:

| The TV asks for | The server answers with |
| --- | --- |
| The addon's manifest | The list of rows the account sees, in its Home order |
| A row, a page, a genre or a search | Titles from that library or that addon catalogue, filtered by the account's access. A large answer is compressed for a client that asks for it |
| A title's detail | Description, cast, seasons and episodes with their description and picture where the source has them, with every image address pointing at the server |
| The sources of a film or an episode | Local copies first, then Jellyfin, Emby and Plex versions, then the account's addon sources, each as a short-lived link on the server |
| A source's link | The video, with seeking. A remote stream is fetched by the server and passed through; an HLS playlist keeps its segments on the server too |
| A subtitle | WebVTT converted to UTF-8, from a file beside the video or from Jellyfin, Emby or Plex |
| A poster, a backdrop, a still | The image, served by the server after an access check |

### Playing a film

The TV gets a link that works for this one source and this one account. The
server only turns it into video once it has checked the account again:

```mermaid
sequenceDiagram
    autonumber
    participant TV as Stremio / Nuvio on the TV
    participant S as Stremio Offline
    participant U as Library, Jellyfin or addon

    TV->>S: Sources for this film?
    S->>S: Which copies and addons may this account use?
    S->>U: Ask the account's addons and media servers
    U-->>S: Sources, with their own addresses and tokens
    S-->>TV: Sources as short-lived links to the server
    Note over TV,S: No outside address or token is in the answer
    TV->>S: Play this link
    S->>S: Is the link valid and the account allowed now?
    S->>U: Fetch the file or the stream
    U-->>S: Video
    S-->>TV: Video, with seeking
    loop While it plays
        S->>S: Re-check access
    end
```

The server asks everyone at once and answers when the last one has. An addon
that says nothing for about 45 seconds is left out and the rest of the list goes to
the TV: the Nuvio apps wait 60 seconds and then show nothing at all.

Each source shows the addon's name with its own quality line below it, and the
description the addon wrote. A source also tells the client which one to take
for the next episode, so Stremio and Nuvio can go on without asking. A library
with one file per episode goes on through the whole season. When episodes have
several, the one with the lowest resolution is followed by the next episode's
lowest or only one. A better one is followed by the same resolution where that
is not the lowest there; otherwise the client asks. For files on the NAS the quality is the one in the file name. An addon's sources go on
when the addon itself marks them as belonging together.

## What the TV shows

| Row | Where it comes from |
| --- | --- |
| Home rows | The account's [Home layout](home-spec.md): Favourites, Recently added, New episodes, Ready to play and the addon catalogues placed there, in the same order and with the same names, in the account's language |
| Libraries | A film row and a series row for every library the account sees |
| Jellyfin, Emby and Plex | A film row and a series row for every remote library the account sees |
| Addon catalogues | Every catalogue of every addon the account may use, as its own row named `<Addon> – <Catalogue>`, for example `Sosáč – Populární`, with that addon's genres |

Rows are never merged: a library and an addon stay apart, as they do in the app.
Library rows and addon catalogues have paging and search, and genres where the
source has them. A Home row such as Favourites is one short list, as in the app,
with nothing to search. An addon catalogue has only what the addon offers. A title
from an addon row opens its detail and episodes through the server, so the addon
does not have to be installed on the TV.

Titles opened from somewhere else in the client, such as another addon's row,
still get the account's sources: the server answers for any film or episode
with an IMDb number.

## Setting it up

1. Open the app at the address the TV will use. The link is built from the
   address of the page, unless [`PUBLIC_URL`](configuration.md#paths-and-identity)
   is set; then that address is used.
2. Go to **Settings → Account → TV add-on link** and select **Create link**.
   An administrator can pick a child account in **Library profile** and create
   the link for that child instead.
3. Copy the **Manifest URL**. If you lose it, you can show it again later; see
   [Showing the link again](#showing-the-link-again).
4. In Stremio or Nuvio, open the addons screen and install an addon from a URL.
   Paste the link. Stremio also accepts it in its addon search field.
5. Open Home or Discover in the client. The rows appear under the name
   **Stremio Offline**.

If the client already has addons installed that the server also has, they show
their own rows next to ours, and their sources go straight from the TV. Remove
them from the TV client to keep all traffic on the server.

### Showing the link again

**Show link** in the same place shows the address again after you enter your
password, and a code from your authenticator app if you use two-factor
sign-in. It is the same address as before: nothing changes on the TVs and
phones that already have it. An administrator shows a child's link with their
own password.

A link created before version 0.7.205 can be shown again only after a TV or
phone has loaded the addon from the server once since the update; Stremio and
Nuvio do that when they refresh their addons. Until then, **Show link** says it
cannot be shown, and **Rotate link** is the way to a new address.

When an adult account is turned into a child account, its link keeps working,
but nobody can show it, so the administrator never learns an address the adult
installed. Rotate it to get one that can be shown.

### Rotating and removing the link

Both reach every TV and phone that has the link, so the app asks first.

- **Rotate link** issues a new address. The old one stops working at once, on
  every device that installed it. Install the new one in the client.
- **Remove link** turns the addon off. The client keeps showing its rows until
  it refreshes, but every request is refused.
- Changing the account's password or signing it out of all devices also stops
  the link. Create a new one afterwards.

## Who sees what

The link carries the account, not the person holding the remote. Anyone who has
it can see and play what that account can, so treat it like a password:

- **Account sync.** Stremio and Nuvio sync installed addons to every device on
  the same client account. A TV signed in to a shared Stremio account gives the
  link to everyone on it. Use a separate Stremio or Nuvio account per person,
  or install the link of the account that should be shared.
- **One link per account.** Every person in the household can have their own,
  with their own libraries and addons.
- **Children.** An administrator creates a child's link. It shows the libraries
  granted to the child. Addon rows and addon sources appear only when the child
  has **Catalogue browsing** turned on, and only from the addons granted to the
  child. Turning it off removes them at once, including links the TV already
  holds. See [Child accounts](users.md#child-accounts).
- **Changes reach the TV.** Taking away a library, an addon or a Jellyfin
  connection empties the matching rows, refuses their images and stops a film
  of theirs that is playing.

## Security and privacy

- The addon reads rows, details, sources, images, subtitles and video. The one
  thing it writes is how far you got in a film or an episode (see
  [Continue watching](#continue-watching)). It cannot sign in to the app, change settings, start downloads or make the
  server fetch an address of the TV's choosing.
- A video, subtitle or image link is bound to the account and to one item, and
  expires within 12 hours. The TV asks for fresh sources when it needs them.
- Every image address in the answers points at the server, so no artwork
  provider learns what the TV is browsing in our rows.
- A title with an IMDb number is one the whole addon world knows. The client
  reads its detail from its own metadata addon, on Stremio usually Cinemeta, and
  asks our server only for the sources. Titles without one, and titles of your
  addons with ids of their own, get their detail from the server too.
- The server keeps the link encrypted with a key tied to the account, so it can
  be shown again. Changing the password or signing out of all devices makes
  that copy unreadable, together with the link itself. It is never part of
  the settings export.
- The access key in the link is never written to the log; such requests are
  logged as `/tv-addon/[redacted]`. Responses are marked private, so a shared
  cache does not keep them.
- The server's own addon link is never asked for sources, so an instance that
  has its own link installed as an addon does not ask itself in a loop.
- A subtitle file or a poster that is a link to a file outside its library is
  refused.

The general advice in [Security](../README.md#security) applies: at home use
the local address, away from home an HTTPS reverse proxy or a VPN. Clients may
refuse a plain-HTTP addon address that is not on the local network.

## Continue watching

Pause or close a film in Stremio or Nuvio, and the app's **Continue watching**
has it, at the same place. Finish an episode, and the app offers the next one.

- The client reports a start, a pause, a seek and the end. If the TV loses power
  in the middle of a film, the app knows only the last of those.
- The client reports the films and episodes with an IMDb number, also when one
  played from another addon. To keep none of it, turn off **Remember where
  you stopped** in the account's settings.
- Nothing is kept until about 30 seconds have played, so opening a film on the TV
  for a moment does not lose the place you had in the app.
- A film neither your addons nor your library can name is left out.
- A film counts as watched when you leave it near the end. Moving to the end and
  back does not count.
- Titles that exist only in a Jellyfin, Emby or Plex library, without an IMDb
  number, are not reported.
- Nothing goes to Trakt from here. Stremio and Nuvio have a Trakt connection of
  their own, and the film would be there twice.

It needs a client from October 2026 or newer. A link you already installed has to
learn about it: in Stremio open the addon and select **Update**, Nuvio does it by
itself within a few hours.

## Limits

- **The TV plays the original.** The server sends the file or the stream as it
  is, without converting it. A format the TV cannot decode will not play there;
  the app's own player or the [Android TV app](install-android-tv.md) can
  convert it. See [Playback](playback.md).
- **HTTP sources only.** Addon sources that are web addresses, such as debrid
  links, are offered. A raw torrent is not.
- **Progress goes one way.** What you watch on the TV shows up in the app. What
  you watch in the app does not show up in Stremio or Nuvio: their Continue
  watching is their own.
- **Row changes need a refresh.** The client stores the list of rows. A row the
  account lost is empty at once, but a new or moved row waits for the client.
  Nuvio looks for changes when it starts and every few hours. Stremio does not:
  open the addon in its addon list and select **Update**, or install the same
  link again.
- **A restart of the server ends the links it gave out.** A film that was
  playing stops, and a source list the TV still shows no longer plays. Go back
  to the film and open its sources again.
- **A minute has a limit.** One link may ask for 300 rows, searches and details
  a minute, and separately 120 times for sources and media-server subtitles. No person with a remote gets there;
  a client that has gone wrong does.

## When something does not work

| Symptom | What to check |
| --- | --- |
| **Create link** says the address is not available | The page was opened at an address the server does not accept for the link. Set [`PUBLIC_URL`](configuration.md#paths-and-identity) to the address the TV uses. |
| The client cannot install the link | Open the link in a browser on the same network as the TV; it should show a small JSON document. If it does not, the TV cannot reach that address either. |
| Rows are there, but empty | The link was rotated or removed, the password was changed, or the account lost access to that row. Create a new link and install it. |
| Behind an HTTPS reverse proxy, rows show no pictures or films do not start | The addon answers with `http://` addresses when it cannot tell the TV came over HTTPS. Have the proxy send `X-Forwarded-Proto: https`, or set [`PUBLIC_URL`](configuration.md#paths-and-identity) to the HTTPS address. |
| Sources take most of a minute to appear | One of the account's addons does not answer. The server log names it. Turn it off, or remove it from the account. |
| A source worked a while ago and now does not start | The link expired after 12 hours, or the server was restarted. Open the film's sources again. |
| A film does not start | Play the same source in the app. If it plays there only after conversion, the TV cannot decode the original. |
| An addon row is missing for a child | Turn on **Catalogue browsing** for the child and grant the addon. |

Technical details of the contract are in the
[implementation specification](samsung-addon-spec.md).
