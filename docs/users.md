# Accounts

The first screen of a fresh install asks for a name and a password and creates
the **administrator**. Everything after that is one instance shared by the
people in the household: an administrator adds an account per person, and
decides which libraries and addons each of them sees.

An account is a real identity, not a second interface. Its own addon orders,
preferred languages, tile settings, favourites, watch history, resume
positions and the sort, filter and layout of the library and download queue are
kept apart from everybody else's, and its unfinished downloads belong to it.

Addons have three orders: **Sources**, **Catalogs** and **Search**. An
administrator edits them in **Settings → Addons**, other adults in **Settings →
Sources and downloads → Addons available to your account**. The three tabs appear
when an addon supplies catalogues. The sources order is the original addon order and also
ranks streams and subtitles. The catalogs order also arranges the addon rows of
the default Home once somebody sets one; until then Home keeps the instance
order, and an account that arranged its own Home keeps its layout. An
administrator sets the instance defaults.
An ordinary account may set its own order for any of the three; its catalogs and
search orders start with its own list, then follow the administrator's list for
that resource, then its sources order, and finally any addon neither list names
in instance order. Its sources order uses only its own list over the instance
order. An administrator's stored personal lists are not applied. The settings
backup keeps the sources order (the order of the addons it lists) but not the
catalogs and search orders.

A new administrator password needs at least 12 characters. Other accounts need
at least six. New passwords are checked for common choices. Existing passwords
continue to work until changed.

## Roles

| Role | What it may do |
| --- | --- |
| **Administrator** | Everything: accounts, settings, addons, libraries, the whole media tree. Sees every library and every addon by role. |
| **Library manager** | What a Downloader may, and also edit titles and manage files in every library the account sees. |
| **Downloader** | Play, download to the library and save to the device it is using. |
| **Viewer** | Play and save to the device it is using. A new account starts here. |

Everybody but the administrator browses, searches, plays and manages their own
rows, and sees only the libraries and addons granted to them. A role adds four rights:

| Right | What it allows |
| --- | --- |
| **Download to the library** | Queue downloads onto the server. |
| **Save to this device** | Save allowed content to the device the person is using. |
| **Edit titles** | Match a file to its title, confirm suggestions, change artwork and the choices about lookups. Where a library writes NFO files, a confirmed match writes one. In a library of a media server it covers [identifying titles there](#identifying-on-a-media-server). |
| **Manage files** | Delete, move, copy and rename files and create folders. A delete takes the favourites and playback positions of everybody for that file with it, and the question before it says so. In a library of a media server it covers [deleting titles there](#deleting-on-a-media-server), and [moving and renaming them](#moving-and-renaming-on-a-media-server) where that is set up. |

**Settings → Users → Roles** lists the roles and who holds them, and adds up to 20
of your own from the same four rights. A change applies at once to everybody who
holds the role; a role somebody still holds cannot be deleted. Two more roles,
**Watching only** and **Library downloads only**, are offered only to an account
that already has one: they keep what the download ticks of older versions allowed.

A library can give an account another role than its own: open the account, then
**Libraries**, and pick it beside the ticked library. So one person can look after
the family videos and only watch the rest. The role in one library decides about
editing titles and managing files there; downloads follow the role of the account.
In a library inside another one, both have to allow it. Moving needs **Manage files**
where the file is and where it goes, copying only where it goes.

### Deleting on a media server

A film, an episode, a season or a whole series can be deleted on Jellyfin, Emby and Plex
from its detail or its menu. It is off until an administrator ticks **Allow changes on
this server** at the connection in **Settings → Libraries**; the connection then says what the
connected account may do there. The action shows only to people with **Manage
files** in that library, and only where the server would really do it. On Plex,
**Allow media deletion** has to be on in the server's Library settings.

The files are deleted from the server's disk and disappear for everybody who uses the
server. This cannot be undone, and there is no bin here to take them from.

- **Jellyfin and Emby delete the whole folder of a film that has one of its own**, with
  every version, the subtitles and whatever else lies in it. The dialog names the folder
  and the title has to be typed. The same goes for a season and a series.
- A film in a folder with others loses its own file, and on Jellyfin and Emby also the files
  beside it with the same name, such as subtitles.
- Plex deletes only the files of the title, and a folder that is left empty.
- Jellyfin and Emby list a file with two episodes in it as one episode, so both go with it.
- After a film with several versions is deleted, Jellyfin and Emby can go on listing one of
  them until their next scan.
- A file or folder that holds other titles too is refused, such as one file with two episodes
  or a season folder with an episode of another season. So is a title whose files cannot be
  told. Delete such a title on the server itself.
- A title that somebody plays or copies from here at the moment is refused as well. A
  paused download does not count, and it fails once the title is gone.
- When the same files are in another library, the account needs **Manage files** there too.
  When that library cannot be read, or is empty, only an administrator can delete the title.

What would go is read again right before the delete, and any difference brings the dialog
back. A change on the server in the very moment between the two cannot be caught. The title
then disappears here from listings and Continue watching; the watch history stays. A star
also stays when the film or series is one the catalogue knows, because it belongs to the
title and not to the copy that was deleted.

### Identifying on a media server

When Jellyfin, Emby or Plex took a film or a series for another one, an account with **Edit
titles** in that library can put it right from the detail or the menu of the title. The same
switch **Allow changes on this server** has to be on, and on Jellyfin and Emby the connected
account has to be an administrator of the server.

- The server itself searches, by a name and year or by an IMDb number, and the chosen title is
  set there. Its name, description and pictures change **for everybody who uses the server**, and
  so do the episodes of a series. Pictures somebody chose by hand are replaced.
- **When the library already has that title, Plex makes one title of the two** with the files of
  both. The dialog says so and asks once more, because deleting that title later deletes them all.
  Jellyfin and Emby keep two titles. Emby 4.9 shows them as versions of one, but deleting takes
  only the files of the title it was asked for.
- Positions and watched marks here stay with the title, under its new name. When Plex joined two,
  the position in the title that went away is not carried over. A star moves on to the
  right title, and the wrong one keeps it too until somebody takes it off.
- **Look up missing data** asks the server to fill in what the title lacks, of a series with all its
  episodes. Pictures and most of what is there stay, but Plex and Jellyfin 10.10 also put back a
  name somebody changed by hand and did not lock there. It goes on in the background, and what it found
  shows the next time the title is opened. On Emby the connected account need not be an
  administrator for it.

### Moving and renaming on a media server

Jellyfin, Emby and Plex cannot move or rename a file themselves. This app can do it for them when
the same files are also in one of its own libraries, for example when both use the same folder
on a NAS.

An administrator sets it up in **Settings → Libraries**: tick **Allow changes on this server** at the
connection, open the library of the server and pick the **Library with the same files**. The app
compares the two before it accepts the choice. At least three files have to agree in their place and
size, and at least four out of five of those it compares. When another folder holds copies of the same
files, a backup for example, and nothing tells the two apart, the choice is refused. The setting is not part of a backup.
When the folders on the server change later, tick **Compare the files again** there and save.

A film or a series then has **Move** and **Rename** in its detail and its menu. An episode has them
in its menu where the library is browsed by folders. The account needs **Manage files** in both libraries.

- It is an ordinary move in the local library, in the same queue, so it waits for playback and
  survives a restart. A film or a series with a folder of its own moves whole, with subtitles,
  pictures and extras. The dialog says when other videos would go along.
- **Rename** changes the folder or the file on the disk, not the title on the server. A server that
  does not know the title may name it after the folder.
- The app then asks the server to look at both places. **The title may be missing there for a
  minute or two**, on Plex for a few seconds.
- Jellyfin and Emby take a moved title for a new one. Favourites, positions, watched marks and ratings
  of every account here move on to it; the app knows it by its new place, not by its name. What the
  server itself remembered about the title can be lost there. Until the server shows the title,
  it cannot be deleted, identified or moved again from here, and no other title can come to the
  place it left. When its files are moved on in the local library meanwhile, the app looks for it there.
- A series put into the folder of another series becomes a part of that one. Its episodes keep
  their records, but its favourite and rating are not given to the other series.
- The dialog warns when the server probably does not look into the chosen folder. The title then
  disappears from the server, and the files stay where they were put. The app keeps looking for it for a week.
- When the files do not make one title in the local library, they have to be moved there.

### Sending marks to a media server

Favourites, watched marks and [ratings](#rating-a-title) belong to each account here, and a media
server is told nothing about them. In **Settings → Media servers** an administrator can choose
**one** account per server whose marks are written there as well. Nobody is chosen to begin with.

- Everybody who uses the same account on the server as this app sees the marks. That is why only
  one account can be chosen.
- Only what the account marks from then on is sent, and only for titles of that server: a star, a
  watched mark, a rating, and taking any of them back. Playing a title to its end is not a mark. A star
  or a rating given at an episode goes to the whole series.
- A title rated, unstarred or marked watched in the catalogue is sent too, once the account has
  marked it in the library of the server. The same goes for a whole season or series marked at
  once: only the episodes the account already marked there are sent.
- **Watched** in the title detail on a TV counts as playing the title to its end, so it is not sent.
- A server that is off or refuses gets the mark later: after a minute, then after longer and longer
  waits, for a week. The mark here stays as it is either way.
- Nothing is read back. What somebody marks on the server does not show here.
- **Plex** has no favourites, so it gets watched marks and ratings. **Emby** takes a rating but
  shows it nowhere, so it gets favourites and watched marks. Jellyfin gets all three, and keeps the
  rating without showing it in its own pages.
- Choosing another account or nobody drops what still waits. What the server already has stays there.

Scanning, adding, removing and setting up a library stay with the administrator,
and a library manager is never shown where a library lies on the host.

The gate is an allow-list, not a list of denials: an endpoint nobody has decided
about is administrator-only, so a route added later is closed until somebody
opens it on purpose.

An ordinary account still has a **Settings** page and a **queue**, but a smaller
one: the personal half of the settings — interface language, preferred audio and
subtitles, the second audio and subtitle languages, whether the subtitle menu shows only
those languages, tile sizes and shapes, stream sorting, the title language for
downloads, and an optional away-from-home quality limit — and its own downloads. The
instance's half, from secure mode and the
log level to the refresh interval, the default libraries and the API tokens, is
refused.

It is not only refused to write: `GET /api/settings` does not answer an ordinary
account with it either, and `GET /api/libraries` names each granted library
without saying where it lives on the host. How many files the instance fetches
at once, what it scans and when, whether it holds a TMDB or a Real-Debrid token,
which library a download lands in, the path a library sits at — none of it
reaches an account that could not change it anyway. Two flags are the exception,
because the interface behaves on them rather than displaying them: **secure
mode**, which decides whether a trailer is framed or opens in a new tab, and
whether a Real-Debrid token is configured, without which the interface would
offer torrent sources it cannot save. Both say nothing about the host beyond
what watching already shows.

## Status per title

An account can mark a film or series as **Watching**, **Planned**, **Finished**
or **Dropped** from the title page on the web. It is one status per title, whether
the page was opened from the catalogue, your library or a media server; an item of
a media server has it once the app knows which title it is. With no mark, a watched film is
shown as Finished, a title with progress or a next episode is Watching, and a
starred title is Planned. A mark remains in charge until
playback happens later, at which point the derived status takes over again. A
watched mark replaces an older mark for good, so unmarking the title afterwards
does not bring the old one back. A library show with no catalogue match keeps
its status under its folder, and the library filter and Continue watching
follow it there.

Dropping a title removes it from Continue watching on every client until it is
played again. The web library can be filtered by any of the four statuses. Title
statuses are stored with the account and are not part of the settings backup.
On Android TV the catalogue title detail has a **Status** action after List: the
name under its icon is the current status, and OK opens the same five choices in
a side panel.

### Rating a title

Every account can rate a film or a series from 1 to 10 on its page on the web, and take the rating
back. It is the account's own: nobody else sees it here, and it changes no listing. One title has
one rating, wherever it is opened from. A film in a local library can be rated once the app knows
which film it is, a title of a media server always. An administrator can have the ratings of one account
[sent to a media server](#sending-marks-to-a-media-server).

## What an administrator grants

Everything lives in **Settings → Users**, one row per account, opened as a
dialog:

- **Libraries.** An account sees the libraries ticked for it, both the ones on
  this host and the remote libraries attached from a Jellyfin or Emby server.
  Everything an account may not reach answers exactly as something that does not
  exist — same status, same body — so the interface cannot be used to discover
  what is on the disk or on the media server.
- **Addons.** An account may use only the addons ticked for it. Its catalogue,
  search and streams are built from those, and it can arrange a separate order
  for sources, catalogs and search for itself without changing anyone else's.
- **The role.** What the account may do, see [Roles](#roles). *Download to the
  library* lets it queue files onto the server, and send a single download to another granted library it can
  write to, into a folder it picks there ([downloads.md](downloads.md#choosing-the-place-for-one-download));
  *Save to this device* lets it save content to the device it is using.
  An administrator has both.
- **Quality away from home.** The server default is set under **Settings →
  Away from home**. An administrator can set a per-account value under **Settings →
  Users**: inherit the server default, No limit, 1080p, 720p or 480p. An adult can also
  choose its own value under **Settings → Playback and subtitles**. A child account cannot change it
  and inherits the administrator's choice: the per-account value or the server default.
- **The account itself.** Whether it is enabled, and a new password.

The local and the remote libraries share one **Libraries** pane, one row each,
the remote rows carrying their provider and type. A remote library is read only:
unless an administrator allowed changes on its server (see
[Deleting](#deleting-on-a-media-server),
[Identifying](#identifying-on-a-media-server) and
[Moving](#moving-and-renaming-on-a-media-server) on a media server) or chose an account whose
[marks are sent there](#sending-marks-to-a-media-server), this app
changes nothing there. It keeps position and favourites to itself, and an
attached library arrives administrator-only like a local one. The ticks are the
same grant either way; a remote tick writes to that library's own account list,
so the account's other grants are untouched. The credentials that connect to the
server are set up on the instance's own settings, apart from these grants, and
are never shown to the accounts.

Saving a remote original into a local library requires both the app account’s
download permission and the native server account’s content-download permission.
The account must see the source library and be allowed to write to the chosen local
library. A library’s configured copy destination does not grant access to that
destination. Progress, watched state and favourites remain local to this app, except the marks of the
account chosen for [sending](#sending-marks-to-a-media-server).

Access is an explicit list: a library or an addon is reachable only where it is
ticked, and a library or addon created later arrives administrator-only. The
create dialog opens with everything ticked so the administrator clears what that
person should not have — the ticks apply the moment the account is created —
while an account created through the API with no lists reaches nothing. A new
account is a **Viewer** until another role is picked.

Promoting somebody to administrator does not clear what was ticked for them. The
grants lie dormant — the role already sees every library and uses every addon, so
the entry grants nothing and the dialog hides the panes — and they come back as
they were if the account is made ordinary again. Nothing else records what an
account was granted, so the alternative would be an administrator rebuilding the
ticks by hand from memory. Deleting the account does clear the lists: that id
will never name anybody again.

The roles in single libraries are not kept: a promotion drops them, and a role that
may edit titles or manage files is replaced by the one with the same downloads. An
account made ordinary again has to be given those rights again, on purpose.

A right that is taken away takes effect at once. Changing a role, a permission,
an enabled flag or a grant list bumps the account's permission version, which
signs its other devices out of the affected work and stops live streams that were
relying on it — a library removed from an account mid-film does not keep playing
until the session happens to expire.

## Passwords and sessions

The password is stored only as a scrypt hash, and a session is a signed ticket
with the account's id in it, so a restart signs nobody out. Changing your own
password rotates that account's signing secret, so the tickets of your other
devices stop working at once; it does not disturb anybody else.

### Signed-in devices

**Settings → Account → Signed-in devices** lists every browser, desktop app,
phone and television signed in to the account: its name, what it is (browser
and system, *Android TV app*, *Desktop app*), when it was last used, the
address it came from (at home or away), and *Playing* while it plays (a film
downloaded to the device for offline use is not *Playing*). The current device
is marked *This device* and listed first. Two devices with the same name, such
as two *Chrome · Windows*, also show when each was first seen, in the list and
in the sign-out question. The list is read again when the page comes back to
the foreground.

On a reporting Android TV, expand the version line to see the model, Android
API level, update setting and the last attempted and successful checks. The
arrow points from the version that ran to the intended update. The timestamp
shows when the server received the report. A TV can go to sleep or lose its
connection before reporting a change. Reopen the app to confirm the installed
version. See [TV updates](install-android-tv.md#updates) for actions on the TV.

Reports belong to the current signed-in device. They do not extend a session
or count as viewer activity. Older clients, remembered accounts, children and
restricted installations do not send these reports. Administrators can see
the same details under **Settings → Users → account → Devices**.

On a supported Android TV, **Request update** queues an immediate check for the
next time the television opens or returns to the foreground. The server repeats
an unconfirmed request until the TV reports that it received it; it expires
after 24 hours without that confirmation. A confirmed request whose check
does not finish within one hour is shown as timed out. The browser shows each
of those states. This does not wake the TV, install during playback or override
the TV's automatic-update switch. TV clients older than 0.7.288 cannot collect the request. When a TV reports
such a version the button is disabled. Compare the current server version
with the last TV report. Reports older than 24 hours or showing an outdated
target are marked stale. Android 11 and older require local confirmation.

Changing **Device name** on the web, desktop or Android TV is sent to the
server immediately. If the device is offline at that moment, the new name
appears after its next successful contact.

The home/away label reflects each device's latest observed address. Private
addresses always count as home, and the label also honours the administrator's
[Home network ranges](configuration.md#home-network).

- **Rename** gives a device a name in the list. An empty name gives the
  device's own name back: the one set under **Settings → General → Device name** on the
  web or in the television's settings. A device sends that name each time it
  starts, so a renamed television shows the new name without signing in again.
  The description beside the name always comes from the device itself, so a
  browser cannot hide behind a television's name.
- **Sign out** on another device ends that device's sign-in, stops what it
  plays and ends its browser notifications. The device asks for a new sign-in
  and says it was signed out; a television that was asleep does so when it
  wakes.
- **Sign out other devices** asks for the password, and a code when the
  account has two-step sign-in, then signs out every other device, including
  ones signed in before the list existed. This device stays signed in and keeps
  its notifications. The Stremio addon link is sealed with the account's secret,
  so it stops working and has to be installed again.

A device appears in the list the first time it opens the app after signing in,
and stays until its sign-in runs out or is ended. A request alone, such as a
film a player reads, does not add a device: every client opens with the call
that names it.

The account's TV add-on link is listed below the devices once Stremio or Nuvio
has used it, with when and from where it was last used and *Playing* while it
plays. It signs no device in, so it has no **Sign out** or **Rename**: rotate
or end the link where it is issued. A rotated or ended link drops out of the
list. Restricted mode hides the
list, and an installation without SQLite shows it only until a restart.
Children do not see the list; their devices are managed by an administrator.

An administrator opens **Devices (n)** beside an account in **Settings →
Users** to see the same list with addresses, sign one device out, rename a
child's devices, or **Sign out everywhere** for that account (not for their own
account, which uses **Sign out other devices**).

The list costs little: a device row is written when it first appears, when
its sign-in or name changes, and at most once a day as it keeps being used.
Last-used times between those writes and *Playing* are kept in memory and
written once more when the server shuts down, so a restart keeps them. The
add-on link's last use is kept the same way.

**Settings → Users** says when each account was last active: the latest of its
last sign-in, its signed-in devices and its TV add-on link.

An administrator can choose how long a remembered sign-in lasts for each
account: 1, 7, 30, 90 or 365 days, or no limit. The default is 30 days. A
remembered session is refreshed about once a day while the device is in use, so
the lifetime is how long a device may stay unused. Lowering the lifetime
shortens existing sessions on their next request without signing them out. No
limit means 400 days without use, the longest a browser keeps a cookie.
Sign-ins without **Remember me** still use a browser-session cookie and last at
most one day.

An administrator who sets somebody's password marks it **must change**: the
account is asked for a new one at its next sign-in, and its other devices are
signed out. The administrator never has to know the new value.

After five failed sign-ins, further failures pause sign-in, doubling from a
second up to a minute; the count is forgotten after fifteen minutes. Failures are
counted per source address and per account name at that address. A pause at one
address leaves other addresses free to sign in, including first-time browsers.
Clients that the server sees at the same address share the source limit.

### Sign-in security

On SQLite-backed installations the server also keeps a persistent record of
sign-ins and enforces longer bans and locks on top of the short pause above.
Behind a reverse proxy or Cloudflare Tunnel it needs `TRUST_PROXY`
([Configuration](configuration.md)) to see the real client address; without
it every request comes from the proxy, which is a private address and is never
banned. The JSON-only storage fallback keeps no history and no bans.

Docker Desktop on macOS and Windows replaces the source address of every
incoming connection with its own network gateway (for example `172.16.5.1`), so
the server sees one private address for every client and the real one (say
`192.168.2.10`) never reaches it. Sign-in history then shows that gateway, no
address is ever banned automatically, and the account lock counts it as a
single source. Docker on Linux, including Synology and Unraid, keeps the real
client address with the default bridge network.

- **History.** Administrators see **Settings → Security and privacy → Sign-in attempts**: totals per
  outcome, the sources with the most failures, and a paged list of attempts with
  the time, outcome, address, the name as typed, the matching account and a
  coarse device description. A successful sign-in is marked when its address or
  device has not been seen for that account in the previous 30 days. Detailed
  attempts are kept for 30 days or 50,000 rows, hourly totals for 90 days.
- **Automatic source ban.** 20 wrong passwords or codes from one public address
  within an hour ban that address for 24 hours, or 7 days when it was banned
  automatically in the previous 30 days. A banned address gets a message with
  the remaining wait on password and code entry, on the web and on the TV;
  pairing a TV or a browser by phone stops when the ban outlasts the code, and
  otherwise waits it out. Private, loopback and link-local addresses, trusted
  proxies and addresses on the never-blocked list are never banned
  automatically.
- **Account lock.** 30 failures for one account name from at least three
  different sources within an hour (IPv6 addresses in one /64 count as one)
  lock fresh sign-ins of that name for 15 minutes. A locked account gets the
  usual "wrong name or password" answer, so the lock does not reveal that the
  account exists. Administrators see a **Sign-in locked** badge in
  **Settings → Users** and can lift it with **Unlock sign-in**. Signed-in
  devices keep working.
- **Manual rules.** Under the attempts list an administrator can block an
  address or a range (CIDR) for an hour, a day, seven days or permanently, with
  a reason, and remove any block; **Block** and **Unblock** also sit beside each
  top source. A rule that covers the administrator's own address, a trusted
  proxy or a never-blocked address is refused, and so is a block from a
  connection whose address the server cannot determine. The **Never blocked**
  list starts with loopback and the private home ranges and can be edited.
- **Alerts.** Administrators are notified of an automatic ban, of ten failures
  from one source within ten minutes, and of an administrator signing in from a
  new address (see [Notifications](notifications.md)). Each can be
  switched off in **Settings → Notifications**; the messages never name an
  address or an account.
- **Recovery** clears the bans and locks it could otherwise leave in place:
  `ADMIN_PASSWORD_RESET`, and the desktop recovery key for an administrator,
  lift every ban, lock and counter; the desktop recovery key for an ordinary
  account lifts only that account's lock. The never-blocked list and the
  history stay. See [Recovering a lockout](#recovering-a-lockout).

### Two-factor sign-in

An adult account can ask for a second step at sign-in: a six-digit code from an
authenticator app on a phone (any app that reads TOTP QR codes). Turn it on in
**Settings → Account → Two-factor sign-in**: confirm the current password, scan
the QR code (or type the key shown beneath it), and enter the first code. The
dialog then shows ten **recovery codes** once; copy or download them, because
each one signs you in a single time when the phone is not at hand. **New
recovery codes** in the same section replaces the whole set.

An account can have up to five authenticator apps, for example a phone and a
tablet, or a phone and a password manager. Each app has its own key and a name
shown in the same section with when it was added and last used; a code from any
of them is accepted. **Add another app** asks for the password and a code from
an app already set up, or a recovery code (which is then used up, even if the
new app is never finished), and then shows a new QR code. **Remove** beside an
app asks for the password and a code from any app or a recovery code. The last
app cannot be removed; **Turn off** does that. Adding or removing an app keeps
the other apps, the recovery codes and every signed-in device as they are. A
lost phone: remove its app, then sign the phone out in **Signed-in devices**.

From then on a sign-in with the password asks for a code, or a recovery code
through **Use a recovery code**. Sessions already signed in stay signed in, and
turning the factor on or off signs the account's other devices out. Changing
the password and turning the factor off ask for the password and a code. A
code is accepted once; the phone's clock and the server's must agree to within
a minute. Child accounts do not use two-factor sign-in.

**Settings → Users → Require two-factor sign-in for administrators** makes it
mandatory for administrators. Only an administrator who already has it can
switch the requirement on. An administrator without it is not locked out: after
the password they see only the setup and **Sign out** until they finish it.

Elsewhere:

- **Profile switching.** Entering an account that has the factor with its
  password also asks for its code; entering it with its PIN asks only for the PIN.
  An account with the factor always uses a PIN once one is set. Until then it
  opens with the password and code, and it is never opened with **Nothing**.
- **Android TV.** After the password the TV asks for the code from the app or
  a recovery code; **Sign in with phone** (below) works too. An administrator
  who still has to set up the factor is asked to do it in the web interface
  first. A profile with the factor is not entered from the TV's switcher by
  password: use **Add account** and sign in as that account.
- **An administrator** can turn another account's factor off in **Settings →
  Users →** the account → **Turn off two-factor sign-in**, for a lost phone.
  The account is signed out everywhere.
- **Security alerts.** When an administrator account changes how it signs in
  (two-factor sign-in turned on, an app added or removed, new recovery codes, a new password, the factor
  turned off, a sign-in with a recovery code), when an administrator is added
  or removed, or when the requirement is switched off, every administrator gets
  a notification through ntfy at once, even in quiet hours. These alerts cannot
  be switched off. See [Security alerts](notifications-spec.md#security-alerts-for-administrators).

The secrets behind the codes are stored in the data folder beside the password
hash. It is never in the settings backup and never in the log. Restoring a
settings backup leaves the administrator requirement as it was.

### Desktop recovery key

An adult account on the desktop app can prepare a separate recovery key in
**Settings → Account → Desktop recovery key**. It is independent of two-factor
sign-in: the account creates or replaces it with its current password, and when
two-factor sign-in is on it also confirms a current authenticator code or uses
one of its one-time two-factor recovery codes. The server shows the new key
once and stores only its digest. The digest is never included in account data,
the settings backup or a log.

If the password and authenticator are both unavailable, **Recover an account…**
in the desktop app's Server or tray menu asks for the account name, the new
password and this recovery key. A valid key resets the password once, turns
two-factor sign-in off, signs the account's devices out and is consumed. A
missing, wrong or already-used key changes nothing and does not fall back to
the operator reset. Replacing the key immediately invalidates the old one; an
account password change, password reset, switch to a child profile or account
disablement also invalidates it. The desktop app
checks a running local server before restarting it, then checks and consumes
the key again inside the serialized reset.

### Signing a TV in with a code

The Android TV and Apple TV apps can request a short code instead of having a password typed
with the remote. Enter the server address on the TV — the other fields and
buttons stay closed until the server answers — and select **Sign in with
phone**. Scan the QR code beside the code with a phone: it opens this server's
web interface with the code filled in, after a sign-in if the phone has none.
Or, on a phone or computer that is already signed in, open **Settings → Account
→ Pair a device** and enter the code by hand. Either way, check the device name
and account and select **Sign in this device**. The TV receives an
ordinary remembered session only after that explicit approval.

The code expires after five minutes and can be used once. The TV keeps its own
session: signing the phone out later does not sign the TV out, signing the TV out
does not affect the phone, and both expire after 30 days unless a new sign-in
replaces them. Pending codes exist only in memory, so restarting the server
cancels unfinished pairings and the TV must request a new code. Restricted mode
disables pairing.

The confirmation shows the server-reported username and the device label sent by
the TV. Treat that label as untrusted text, and approve only a code displayed on
a device you intend to sign in, and a link from anyone else is no reason to:
the QR link only fills in the code, and the approval is still yours to give.
When typing, O counts as 0 and I or L as 1. The QR link uses the address the TV
was given, so a phone that reaches the server under another name has to enter
the code by hand. A paired television appears in **Signed-in devices**. There is
no server discovery yet.

### Signing a browser in with a phone

A browser that has no session yet can be signed in the same way. On the sign-in
screen select **Sign in with phone**: the browser shows a QR code, the short
code and how long it stays valid. Scan the QR code with a phone; it opens the
approval on this server, after a sign-in (and the two-factor code, if the
account has one) when the phone is not signed in yet. Check the device and the
account there and select **Sign in this device**. The browser then signs itself
in with its own remembered session. Scanning alone approves nothing.

**Cancel** goes back to the password form. A request that is cancelled, left
behind or runs out is ended on the server, and a session an approval had
already issued for it is revoked, so an approval that arrives late never signs
the browser in. If the browser was signed in with a password in another tab
meanwhile, that sign-in stays and the approval is dropped.

The QR link is the address the browser has open, a reverse-proxy path prefix
included. A browser opened on `localhost` (the desktop app, or a browser on the
server itself) has no address a phone could reach, so it shows no QR code: on a
phone that is already signed in, open **Settings → Account → Pair a device** and
type the code. Set `PUBLIC_URL` (see [Configuration](configuration.md)) to give
those browsers a QR code that points at the address phones use.

## Switching profiles

Every device remembers the accounts that signed in on it, and its profile
switcher lists those and nothing else: a television in the living room shows
the household members who signed in there, a guest who signed in once shows up
only on that television, and an account that never signed in on a device is
never named there. Nobody sets anything up: an account becomes remembered on a
device by signing in there with its password (and second factor), or by a
pairing its own phone approved. A sign-in on the web with **Keep me signed in**
off is a one-off and is not remembered.

- **Add account** in the switcher opens the ordinary sign-in screen, with a
  back arrow that returns to the account that was active. On Android TV the
  pairing is approved on the phone of the person being added.
- **Change server** (**Settings → Account → Server address**, in the apps for
  phones and televisions) signs in on another server. It signs nobody out, and
  going back before the sign-in is finished returns to the account that was
  active. A browser shows the address only: open the other server's address there.
  A child cannot do it. When the server does not answer at the start, the app
  does not know who was signed in and offers it to everybody; the other server
  still asks for an account of its own. Films saved in the iPhone stay with the
  account and server they came from. The same server at another address shows the
  same films.
- **Sign out** ends the active account and forgets it on this device. While
  other accounts remain, the device shows a full-screen *Who is watching?*
  chooser instead of the sign-in screen. **Sign out of all accounts on this
  device** forgets every one.
- **Remove from this device** (the row's menu on the web, a long press on the
  tile on the television) forgets another remembered account; it takes what
  entering that account takes. An account can also remove itself from a device
  in **Settings → Account → Signed-in devices**, where remembered devices are
  listed as *Remembered, not active*.
- An administrator can sign an account in on the device in front of them from
  **Settings → Users →** account → **Sign in on this device**; that account's
  own password is still asked for.
- At most 10 accounts are remembered on one device. A remembered account stays
  remembered as long as its sign-in would last there: while active it renews
  with use, and once the device switches away the remaining time runs down. An
  account whose time ran out stays listed for 30 more days with a key and opens
  only with its password.

Only one account is signed in on a device at a time. A switch never extends a
sign-in, and the account switched away from is signed out on that device, with
its playback and device downloads stopped. Notifications reach only the account
that is active on a device.

What entering an account takes is a property of the account and applies on
every device that remembers it: **Nothing** or a **PIN**. An administrator and
an account with two-step sign-in always use the PIN, and until one is set they
open with the password (and code for two-step sign-in). Any other account opens
with nothing or its PIN as chosen. If it chose the PIN but has none, or its PIN
was removed, it opens with the password until a PIN is set; it never silently
opens with nothing.

The account chooses in **Settings → Account → Opening this account**, confirmed
with its current password; an administrator can set it for anybody, and sets
it for a child account. An account that never chose opens with *Nothing*,
except an administrator or an account with two-step sign-in, which never open
with *Nothing*. The account's own password is always accepted instead of its
PIN, including after a PIN lockout, for an expired entry and for the first
entry of a migrated account.

A PIN is 4 to 8 digits. The administrator can set or remove it in the account
dialog without ever seeing it; the account can set, change or remove its own in
**Settings → Account → Profile PIN**, confirmed with its current password.
Removing a PIN keeps the account's choice of PIN; it opens with the password
until a new PIN is set. A PIN protects against a slip, not against somebody
who watched it being typed.

Where to switch:

- **Web and desktop:** the face in the right corner of the top bar, on a phone
  too. Its menu lists the other remembered accounts.
- **Android TV:** OK on the account item at the bottom of the rail. Add account
  and Sign out are in the same screen.

Earlier versions had an administrator choose which accounts took part in a household
switcher. After the update each device keeps the faces it showed before, but
the first time each of those is entered it asks for its password.

### Profile pictures

A profile shows its initial on a colour until somebody gives it a picture:
one of 96 built-in ones, or an uploaded one. An account changes its own from
the account menu or **Settings → Account**; an administrator changes
anybody's in **Settings → Users →** account. On Android TV a profile picks
from the built-in set in **Settings → Account → Profile picture**; uploading is on the
web. A child account may pick from the set (from the account menu on the web,
from **Change picture** in the switcher on the television) and cannot upload.

An uploaded picture is cropped to a square and scaled down in the browser,
stored as one small file per account in the data directory, and shown only to
the account, to administrators and on the devices that remember it. The
built-in pictures are Fluent Emoji by Microsoft, under the MIT License.

A switch itself never extends a sign-in: the new session starts with the
previous expiry, and the previous one is revoked with its playback and device
downloads stopped, exactly like a sign-out of that device. On its next request,
the session follows the target account's lifetime and daily renewal. The web
page reloads so nothing of the previous account is drawn; the TV rebuilds its
session.

Failed attempts are counted per target account, whatever device or address they
come from. The first five cost nothing; after that each attempt waits, from 30
seconds doubling up to 15 minutes. After ten failures without a success the PIN
is locked and the profile takes only its password, until the account signs in
or switches with its password, or an administrator sets a new PIN. The counter
lives in memory, so a restart clears it. Somebody in the household can lock a
relative's PIN on purpose; the cost is typing that password once.

Restricted mode lists no profiles and refuses the switch.

## Browser notifications

An adult can turn on **This browser** in **Settings → Notifications**; the whole
set-up, ntfy included, is in [Notifications](notifications.md).
The page asks the browser for permission, subscribes this browser and lets the
account choose whether lock-screen text shows titles or only a generic message.
The test button confirms delivery. The same subscription stays with the browser
across profile switches and is removed on sign-out.

Web Push works in desktop browsers and Android Chrome, and only when the app is
opened over https or on `localhost`. On iPhone and iPad it
requires iOS or iPadOS 16.4 or newer and the app added to the home screen; it
does not work in Safari browser chrome. The desktop apps show no browser option.
An administrator can switch Web Push off for the instance under
**Settings → Services and notification channels**; it is on by default.

## Child accounts

A child account is an ordinary account with one more switch: **Settings →
Users →** account → **Child account**. An administrator can never be one, and
promoting a child account clears the switch. The switch only takes things
away, and the server enforces all of it: hiding a button is never the rule.

What a child account gets:

- **A small app.** Home, Library and Search, on the web, the desktop apps and
  Android TV. No Downloads, Addons, Settings, Statistics, Following,
  Favourites or Continue watching pages.
- **Home with three rows:** Continue watching, favourites and recently added.
  It cannot be rearranged, and no addon row appears on it. An administrator
  can add a fourth, **Home list**, under the child switch: one of that
  administrator's own [lists](#lists). It shows only the titles of the list
  the child can play from a library ticked for it, local, Jellyfin or Emby;
  titles that exist only in a catalogue are left out. With none left, the row
  is not shown. Deleting the list, or the account that owns it, clears the
  choice.
- **Only the libraries ticked for it**, local, Jellyfin or Emby, exactly as
  for any other account.
- **A simpler title page:** play, the episodes and the favourite star. No
  downloads or copies, no trailer, no links to other sites, no cast and no
  similar titles.

What it cannot do, whatever else is ticked for the account: download or save
anything, to the library or to the device; change a setting, its password or
its PIN; approve the sign-in of another device. The two download permissions
stay as they were set and count again once the switch is cleared. Marking an
account pauses the downloads it had queued.

**Catalogue browsing** is a second switch under the first, off by default.
With it the child account also gets the catalogues, the search, the sources
and the stars of the addons ticked for it, and may follow a series for
new-episode notices, without automatic downloads. Addons are not filtered by
age: ticking this is the parent's decision about those addons. Without it the
account reaches no addon at all, and catalogue titles it watched or starred
before stay stored but are not listed.

**Leaving a child account** takes another profile's PIN or password. In the
profile switcher a child account sees only the adult accounts remembered on
that device that need one, never a profile set to *Nothing* and never another
child account, and the server refuses the switch to those. So give the parent's
profile a PIN and sign the parent in once on the child's device. A child cannot
add or remove accounts, and can sign out only when nobody else is remembered on
the device. After a child session ends, the device stays under the child's
rules until an adult enters with a PIN or password.

A password an administrator sets for a child account is final, because the
account cannot change it itself. The interface and playback languages are set
by the administrator.

Limits worth knowing:

- **No age filter.** The parent chooses the libraries; nothing is judged by
  rating.
- **The device is not locked into the child profile.** A television or a phone
  left in an adult's profile is an adult's session: switch to the child's
  profile before handing it over.
- **Wrong PINs delay the adult.** Attempts are counted per target profile, so a
  child guessing a parent's PIN cannot get in and can make the parent wait or
  type the password instead.
- **Desktop apps.** While a child account is on screen the server list and the
  settings in the app's menu and tray are switched off, because another saved
  server keeps its own signed-in session. They open again after a switch to an
  adult profile.
- **Files already saved to a device** before the account became a child
  account stay on that device.

## Lists

Every adult account can make named lists of titles on the web, on a server with
SQLite storage (**Lists**, and
**Add to list** in a title's detail) and share a list with chosen adult
accounts. Only the owner changes a list; the people it is shared with read it
and decide whether to pin it to their own Home. A child account has no lists
of its own and is never offered as someone to share with.

On Android TV the rail has **Lists** too: it shows the account's own and
shared lists, opens one, and pins or unpins it; the title detail of a
catalogue film or series has **Add to list** for the account's own lists.
Lists are made, renamed, shared and reordered on the web.

Each reader sees only the titles it may see: a title added from a catalogue is
visible to every adult reader; a title added from a library is visible only
to a reader that is granted a library holding a copy. The count, the four
preview posters and the Home row are built from that set alone, so a list
never shows what is in a library the reader has not been granted. A list
shared with an account that is later disabled or made a child account stops
being readable by it; the share comes back when the switch is cleared.

Deleting an account deletes its lists and removes it from the lists shared
with it. An account can have 200 lists, with up to 1,000 titles in each.

### Lists from elsewhere

**Lists → Add from outside** on the web brings in a list made somewhere else.

- **MDBList.** Paste the address of a list, or search for a public one.
  **Link** keeps it up to date: when somebody opens it and the last
  check is more than twelve hours old, the server looks for changes. **Refresh**
  does it at once. Its titles cannot be edited here. **Copy once** makes an ordinary
  list of your own. **Unlink** turns a linked list into one. It needs an
  administrator's [MDBList key](library-metadata.md#ratings-from-mdblist).
  IMDb, Letterboxd and Trakt lists can be added to MDBList on its website and
  linked from there.
- **A file from IMDb or Letterboxd.** Export the list or watchlist there as CSV
  and choose the file, of up to 2 MB, for a new list or an existing one. A
  Letterboxd file needs a TMDB key on the server. The result says how
  many titles were added, already there, or not found.
- **Trakt.** An account [connected to Trakt](trakt.md) gets its Trakt watchlist
  as a list that works both ways.

## Disabling and deleting

- **Disable** stops the account signing in and keeps everything it has: its
  history, its settings, its grants. Its unfinished downloads pause rather than
  being thrown away, so switching it back on resumes them.
- **Delete** removes the account and its watch history, and cancels its
  unfinished downloads. Files already downloaded stay in the library.

An instance needs at least one enabled administrator, so the last one cannot be
demoted, disabled, or deleted, and an administrator cannot delete the account
they are signed in with. Both refusals come back as `409` and change nothing.

## Recovering a lockout

In order of preference:

1. **A recovery code** at sign-in, for a lost phone.
2. **Another administrator** turns the account's two-factor sign-in off, or
   sets a new password, in **Settings → Users**.
3. **`ADMIN_PASSWORD_RESET`** on a Docker or NAS install: see
   [Configuration → Account fallback](configuration.md#account-fallback). It
   sets a new password, turns two-factor sign-in off and lifts a pending
   password change for that one account.
4. **The desktop app:** **Recover an account…** in the **Server** menu or the
   tray menu opens Settings with a section that asks for the account name,
   desktop recovery key and a new password. The key must first be prepared in
   **Settings → Account** while signed in. The app restarts its own server to
   apply a valid reset. It only acts on the app's own server, never on a remote
   one. Installations with no recovery key prepared can still use the unattended
   `ADMIN_PASSWORD_RESET` operator fallback described above.

A successful recovery also lifts sign-in bans and locks: `ADMIN_PASSWORD_RESET`
and the desktop recovery key of an administrator clear all of them, the desktop
recovery key of an ordinary account clears that account's lock only. An
administrator can also remove a ban or lift a lock by hand, see
[Sign-in security](#sign-in-security).

If administrators must use two-factor sign-in, a recovered administrator sets
it up again right after signing in; that works in restricted mode too.
`ADMIN_USERNAME` with `ADMIN_PASSWORD` only seeds the first administrator of an
install that has never had one; neither variable is a way to sign in.

## Upgrading from one account

An install that predates accounts keeps working: the account it had becomes the
administrator, its preferences, favourites, history and resume positions move
into its own `UserData`, and the libraries and addons it could reach stay
reachable. `schemaVersion` goes to 3; see
[Troubleshooting → Rolling the image back](troubleshooting.md#rolling-the-image-back).

## Restricted mode

`RESTRICTED_MODE=1` is not a second user and not a role: it locks the whole
instance for a shared demo. Addons, settings, passwords and secret export become
read-only for everybody, the account list is visible and unchangeable, and
guests can still browse, play, download to the library and save to their own
device. Real separation between people is an account.


## Activity history

Administrators can view recent playback starts, completed library downloads and
successful device responses in Statistics, filtered by period, activity and user.
The history stores the username at the time of the action and starts when this
feature is installed; older traffic totals cannot reliably identify a user.
Playback starts do not assert that a title was watched to the end. Device responses
confirm that the server sent the response, not that a browser saved it on disk;
range responses appear as partial transfers, and HEAD requests are excluded.

In **Statistics**, selecting a viewer's name beside a running stream shows that
account's activity.

The server keeps at most 5,000 entries, in `application.sqlite` or, without
SQLite, in `activity.json`. Writes are
coalesced over one second and flushed on graceful shutdown. Reads use memory,
return at most 50 entries, and use an ID cursor so new events do not shift older
pages. The interface requests history only on opening, filtering, paging or
manual refresh, independently of the live-stream poll. A sudden process failure
can lose the last second of history.
