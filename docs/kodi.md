# Kodi add-on

New in 0.9.0. A Kodi box, for example one with OSMC, LibreELEC or plain Kodi on a
computer, can be a full client of your Stremio Offline server. You find the same Home,
libraries and lists as on the web and on the
[Android TV app](android-tv.md), and the add-on looks and behaves like that app. Films
play in Kodi's own player.

Your server carries the add-on and a small Kodi repository. Kodi installs the add-on
from there and later updates it from there too, so there is nothing to download from
anywhere else.

## What you need

- Kodi 19 or newer. It has been tried in Kodi 21; no particular box has been tested yet.
- Stremio Offline 0.9.0 or newer from the Docker image. The Mac, Windows and Linux
  apps do not carry the add-on yet.
- An address of the server that the Kodi box can reach.

## Installing it

### 1. Copy the address

On the web, open **Settings → Account** and find **Kodi**. The address there is your
server's address with `/kodi/` at the end, for example
`http://192.168.1.20:8090/kodi/`.

Open the web at the address the Kodi box will use as well. An address with `localhost`
works only when Kodi runs on the same computer as the server.

### 2. Allow add-ons from outside Kodi

In Kodi, open **Settings** (the gear), then **System → Add-ons**, and turn on
**Unknown sources**. Kodi asks you to confirm it. This setting applies to every
add-on, so afterwards install only from places you trust.

### 3. Add the server as a source

1. Go back to **Settings** and open **File manager**.
2. Choose **Add source**.
3. Choose **\<None\>**, type the address from step 1 and confirm it.
4. Give the source a name, for example `Stremio Offline`, and choose **OK**.

### 4. Install the repository

1. Go back to **Settings** and open **Add-ons**.
2. Choose **Install from zip file** and open the source you have just added.
3. Pick `repository.stremio.offline-1.0.0.zip`. Kodi says when the repository is
   installed.

### 5. Install the add-on

1. Still in **Add-ons**, choose **Install from repository**.
2. Open **Stremio Offline Repository**, then **Video add-ons** or **Program add-ons**.
3. Open **Stremio Offline** and choose **Install**.

### 6. Sign in

Start **Stremio Offline** from **Add-ons** on Kodi's home screen and type the server's
address, this time without `/kodi/`. Then either

- scan the QR code with a phone that can open the server, or enter the code in
  **Settings → Account → Pair a device** on the web, and approve it there, or
- choose **Sign in** and type your name and password. With two-factor sign-in Kodi then
  asks for the code from your app or a recovery code.

## Updates

After you update the server, Kodi finds the new version of the add-on by itself. It
looks about once a day. To have it at once, open **Settings → Add-ons → Install from
repository**, bring up the menu on **Stremio Offline Repository** (the C key, or a long
press of OK) and choose **Check for updates**. If Kodi does not install updates by
itself, look at **Settings → System → Add-ons → Updates**.

The repository remembers the address it was installed from. When your server moves to
another address, repeat steps 3 and 4 with the new one. The add-on says that it cannot
reach the server and lets you change the address; then you sign in again.

## Using it

- The menu on the left has Search, Home, the catalogues, libraries, Continue watching,
  Favourites, Lists and Downloads. The picture at the bottom opens your account, other
  accounts remembered on this device and the settings.
- **OK** opens and **Back** goes one step back. The menu key (C) opens the account and the
  settings, and on a library or a folder it offers random play.
- A title's page finds sources in all your libraries, media servers and addons at
  once. **Play** starts the one that fits your rules best, **Sources** shows them all.
  Choosing one there does not start it yet: it goes back to **Play**, and both **Play**
  and **To library** then use the source you chose.
- With a series, **OK** on an episode chooses it. Play, Sources and Watched then belong
  to that episode.
- During playback the add-on offers to skip the intro, recap and credits, and offers the
  next episode near the end. Audio and subtitles are in Kodi's own player menu, with
  the subtitles from your addons among them.
- Where you stopped is saved on the server, so you can carry on the television, phone
  or computer. **Back** during a film ends it.

## What it does not do

- A film the server has to convert, such as AV1 on a box that cannot play it, plays and resumes but
  cannot be moved forward and back.
- These are only in the Android TV app or on the web: the look and automatic timing of
  subtitles, the sleep timer, zoom, night audio, voice search, playing on the TV from
  the phone and watching together.

## When something goes wrong

| What you see | What to do |
| --- | --- |
| The source is empty or Kodi cannot open it | Open the address in a browser on the same network. It shows a link to a zip file and two more. If it says *Not found*, the server is older than 0.9.0 or runs from a desktop app |
| Kodi refuses the zip file | Turn on **Unknown sources** (step 2) |
| There is no **Kodi** in the web's settings | The same as *Not found* above, or you are signed in as a child |
| The repository is empty | Choose **Check for updates** on it. If your server is behind a reverse proxy, the proxy has to pass on the original host and send `X-Forwarded-Proto` |
| The add-on cannot reach the server | Choose to change the address in the message it shows. Enter it with the port and without `/kodi/` |
| Something else | The account picture → **Settings → About** shows the diagnostics |

Kodi has no sign-in for its repositories, so `/kodi/` answers to anybody who can reach
your server. It gives out the program only, never your library or accounts.

[What each client can do](tv-clients.md) compares it with the other apps. How it is built and tested is in the [developer's readme](../kodi/README.md), the
design is in the [specification](kodi-client-spec.md).
