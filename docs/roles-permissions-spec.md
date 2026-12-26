# Roles, library rights and changes on media servers

Status: accepted for building on 2026-12-24. Parts A and B are implemented.
The owner asked for the
direction: roles made of rights, the administrator decides who gets them, and
remote libraries can be changed where their server supports it. The details
below are recommendations until the owner accepts them; the choices worth a
second look are under [Open questions](#open-questions).

## Goal

Today an account is an administrator or a user. Only an administrator may
delete, move, rename or identify anything, so letting one more person tidy one
library means giving them the whole instance. Jellyfin, Emby and Plex libraries
cannot be changed from here by anybody.

Two parts, in this order:

- **Part A, roles and rights.** Named roles made of rights, given to an account
  and changeable for one library. The same rights cover local and remote
  libraries.
- **Part B, changes on media servers.** Delete, identify and refresh on
  Jellyfin, Emby and Plex, on top of Part A, then ratings and sending the marks of one account.

## What already exists

- `Role` is `"admin" | "user"` and `UserPermissions` holds `downloadToLibrary`
  and `downloadToDevice`, both for the whole account (`server/src/users.ts`).
- What an account sees is a list on the resource: `visibleTo` on a local
  library, `allowedUsers` on a remote library and on an addon.
- `USER_ALLOWED` and the child list in `server/src/roles.ts` are allow-lists. A
  route on neither is administrator-only.
- The local library writes live in `server/src/routes/content.ts` and
  `curate.ts`. Delete, move, rename and folder creation check `assertStillAdmin`
  again after their waits. Matching checks once, at the start of the request.
- Bulk work runs in `server/src/library-ops.ts` after its request has ended, also
  after a restart. It does not check the account that asked again.
- `permissionsVersion` and `server/src/revocation.ts` stop playback, transfers and
  downloads when access is withdrawn. They do not touch library operations.
- `resolveLibraryPath` takes the library from the path it is given. A file in a
  library nested in another one can also be addressed through the outer library,
  and delete and move accept that. Harmless while only administrators can.
- Deleting a file removes its favourites and positions, and moving one carries
  them over, for **every** account (`server/src/library-actions.ts`).
- `RemoteCapabilities` in `server/src/media-server-types.ts` types `rename`,
  `move`, `delete`, `identify` and `writeArtwork` as the literal `false`.
- The web shows library actions behind one `admin` flag in `web/src/App.tsx`.
  Android TV has no file management.

## Part A: roles and rights

### Rights

| Right | Scope | Allows |
| --- | --- | --- |
| `downloadToDevice` | account | Save to the device, as today |
| `downloadToLibrary` | account | Queue downloads into a visible library, as today |
| `editMetadata` | library | Confirm, change or remove a match, turn a suggestion down, skip lookup, choose between a poster and a mosaic, regenerate artwork; identify and refresh on a media server |
| `manageFiles` | library | Create a folder, rename, move, copy into the library, delete; delete on a media server |

Seeing a library is not a right in a role. It stays the tick it is today, and
without it the other rights mean nothing.

### Roles

| Role | `downloadToDevice` | `downloadToLibrary` | `editMetadata` | `manageFiles` |
| --- | --- | --- | --- | --- |
| **Viewer** (default for a new account) | yes | no | no | no |
| **Downloader** | yes | yes | no | no |
| **Library manager** | yes | yes | yes | yes |
| **Watch only** | no | no | no | no |
| **Library downloads only** | no | yes | no | no |
| **Administrator** | everything, in every library, by role | | | |

- The built-in roles cannot be edited or deleted. *Watch only* and *Library
  downloads only* exist because an account can have those permissions today; the
  interface offers them only where they are in use.
- An administrator can add up to 20 custom roles: a name and the four ticks. A
  custom role can never be made equal to an administrator.
- An account has exactly one role. No role stacking and no "deny" rules: the
  answer to "why can they do this?" has to be readable in one place.
- For one library the administrator can choose a different role. It replaces
  the account's role there for `editMetadata` and `manageFiles`, up or down. The
  two download rights always come from the account's own role.
- A role in use cannot be deleted. The dialog says which accounts and libraries
  use it.

### What stays administrator-only

Accounts and roles, settings, addons, media-server connections, adding, removing,
re-rooting or configuring a library, granted folders, scans, logs, statistics and
backups. A library manager never learns the host path of a library.

### Child accounts

A child account never has `editMetadata`, `manageFiles` or a download right,
whatever role is stored. The child routes stay as they are. Turning child mode
off brings the stored role and library roles back, so the dialog lists them before
saving.

### Promotion and demotion

Becoming an administrator removes the account's library roles, and a role with
`editMetadata` or `manageFiles` is replaced by the one with the same two download
rights from the migration table. Taking the administrator role away therefore
gives back what it does today, the ticked libraries and the download rights, and
never quietly the right to delete. It has to be given again. One case cannot be
seen: an older server that promotes and demotes the same account between two starts
of the new one leaves the record as it was, and the account keeps its role.

### Deciding a right

One server function answers every question. No route reads the role itself.

```
may(user, right, library?):
  disabled, or must change password   -> no
  role is admin                       -> yes
  child                               -> no
  downloadToDevice, downloadToLibrary -> account role has it
  library missing or not visible      -> no
  otherwise                           -> (library role ?? account role) has it
```

An unknown role id gives no rights in a library. When the server starts, an account
with one gets the role for its two download permissions, which is logged.

### Storage and migration

- `state.roles`: custom roles only, `{ id, name, rights }`, with ids
  `role_` + 8 hex. Built-in roles are code.
- `UserRecord.roleId` for every account, also a child or an administrator, for
  whom it is not used while they are one. `UserRecord.role` stays the
  `admin`/`user` switch, so every existing administrator check keeps its meaning.
- `roleOverrides?: Record<userId, roleId>` on `LibraryRecord` and
  `RemoteLibraryRecord`, beside the visibility list. Removing the visibility
  tick or the account removes the entry. It has its own route and is never part
  of attaching or patching a library, whose strict key lists would refuse it.
- Custom roles and library roles are not in the settings backup, like the accounts
  and the visibility lists. The full backup has them, inside `state.json`.
- Migration happens when the state is read. Filling in a missing role depends on the
  record alone and needs no write of its own. It maps the two stored permissions, not the
  effective ones, to a role with exactly the same effect. Nobody gains or loses
  anything:

| `downloadToLibrary` | `downloadToDevice` | Role after the update |
| --- | --- | --- |
| no | yes | Viewer |
| yes | yes | Downloader |
| no | no | Watch only |
| yes | no | Library downloads only |

- `permissions` stays on the record and in the API as a copy derived from the
  role, written in the same update. An older server started on the new state
  then keeps the right download rights and ignores the rest, and an older client
  keeps working.
- When the new server starts and `permissions` differs from what the role gives,
  an older server changed it. The new one takes the role for that pair from the
  table, logs it and writes it at once, so that the older server cannot bring the old
  role back later. A Library manager can lose the library rights that way, but
  nobody gets back a right that was taken from them.
- An API client that still sends `permissions` keeps today's meaning: a missing
  field keeps the stored value (or the default of a new account), and only the
  complete pair is looked up in the table. If the pair does not change, the role
  does not either. Sending both `permissions` and `roleId` is refused.

### Enforcement

- The routes below join `USER_ALLOWED`, not the child list. The middleware only
  opens the door; each handler checks the right.

| Route | Right |
| --- | --- |
| `DELETE /api/library/item`, `POST /api/library/folder`, `rename`, `rename-plan` | `manageFiles` in the library that owns the path |
| `POST /api/library/move` | `manageFiles` in both libraries; with `copy`, the source only has to be visible |
| `POST /api/library/match`, `DELETE /api/library/suggestion` | `editMetadata` |
| `GET /api/library/suggestions` | only rows of libraries with `editMetadata` |
| `GET /api/library/search` | `editMetadata` in at least one library |
| `GET /api/library/folders` | as today for downloads; for a move, only libraries with `manageFiles` |
| the Home row with titles to confirm | rows of libraries with `editMetadata` |
| `POST /api/library/ops` | by operation, for every item: `delete`, `rename`, `move`, `copy` as above; `match`, `unmatch`, `skipLookup`, `mosaic`, `artwork` need `editMetadata` |
| `GET` and `DELETE /api/library/ops` | an ordinary account sees and cancels only its own jobs |

- `reroot`, `forget` and the bulk `favorite` stay administrator-only.
- **The library that decides is the innermost one that contains the path**, for the
  source and for the destination, whatever library the request named. It is found
  with `withinLibraryRoot` over the same nested roots, as written and as resolved,
  that browsing uses. A path inside an invisible library answers `404`. A folder
  that holds another library's root cannot be deleted, moved or renamed, as today,
  and the refusal does not name that library.
- `assertStillMay(right, path)` replaces `assertStillAdmin` in these routes. It runs
  synchronously after the last wait, right before the first write of a file or of
  metadata. Matching gets this second check, which it does not have today.
- A queued job stores the account that asked. The right is checked when the job is
  queued and again for each item, after the queue has saved the item and right
  before its first change. A check before that save is too early. An account that
  is missing, disabled, has to change its password or lost the right stops all the
  items that have not started.
- An item that has started is finished, also after a restart and after the right
  is gone, so the files and the state never disagree. That covers both journals,
  the job's own step and the rename intent. `library-rename-recovery.ts` today
  finishes a rename only for an enabled administrator; it has to finish every
  rename that passed the check when it was recorded.
- NFO files and artwork that follow a finished match belong to that match and are
  not stopped.
- An invisible library answers `404`, the same as one that does not exist. A
  visible library without the right answers `403`.
- Changing a role, an account's role or a library role raises
  `permissionsVersion` of every affected account.
- Turning on `editMetadata` can lead to NFO files being written where the
  library has that switched on. That is part of the right.
- `manageFiles` reaches other people's data: a delete removes favourites and
  positions of every account for that path, a move carries them over. That is
  intended, because the file is shared. The delete dialog says it.
- `GET /api/libraries` sends `visibleTo` with account ids to every account today.
  It becomes administrator-only, and library roles are never sent to others.
- A job's error may contain an absolute path (`stagingPath` does). An ordinary
  account gets the translated message without it.
- Each delete, move, rename and match writes one log line with the account, the
  library, the operation and the path or item. Role changes go to the existing
  account audit.

### Interface

- **Settings → Users → account**: the role is a select under the name. In the
  libraries pane each ticked library has a small select, *Same as the account* by
  default. Libraries of media servers have it since part B1. The Downloads pane goes away, because its two ticks now come from the
  role.
- **Settings → Users → Roles**: the list of roles, the four ticks in plain
  words, and how many accounts use each.
- `GET /api/libraries` and `GET /api/remote-libraries` return
  `rights: { editMetadata, manageFiles }` for the signed-in account. The web uses
  them in place of the `admin` flag, for each library. The server stays the
  authority.
- A selection with items from several libraries offers only what is allowed in
  all of them.
- A destination picker lists only libraries where the account may write.
- Android TV gets no new actions. It must keep working with an unknown role.
- The names in Czech: Divák, Stahující, Správce knihovny, Administrátor.

## Part B: changes on media servers

### What the servers offer

Taken from the published API documentation on 2026-12-24 and tried on real servers on
2026-12-25, see [What the trial showed](#what-the-trial-showed).

| Operation | Jellyfin (12.4 description) | Emby | Plex |
| --- | --- | --- | --- |
| Delete with files | `DELETE /Items/{id}` | `DELETE /Items/{Id}` | `DELETE /library/metadata/{ids}` |
| Is it allowed | `CanDelete` on the item, `EnableContentDeletion` and `EnableContentDeletionFromFolders` on the account | the same account fields; `GET /Items/{Id}/DeleteInfo` answers 400 without the right | server setting `allowMediaDeletion`; only the server owner |
| Identify | search, then `POST /Items/RemoteSearch/Apply/{id}`, **administrator** | the same, **administrator** | `GET /library/metadata/{id}/matches`, `PUT …/match` |
| Refresh | `POST /Items/{id}/Refresh`, **administrator** | `POST /Items/{Id}/Refresh`, any user | `PUT /library/metadata/{ids}/refresh` |
| Rating | `POST /UserItems/{id}/Rating` takes like or dislike; `UserData` also has a numeric `Rating` | `POST /Users/{UserId}/Items/{Id}/Rating`, like or dislike only | `PUT /:/rate` |
| Watched | `/UserPlayedItems/{id}` | `/Users/{UserId}/PlayedItems/{Id}` | `PUT /:/scrobble`, `/:/unscrobble` |
| Favourite | `/Users/{UserId}/FavoriteItems/{id}` | the same | none; the nearest is a collection or a rating |
| Move or rename a file | none found | none found | none found |

Sources: [Jellyfin](https://api.jellyfin.org/openapi/jellyfin-openapi-stable.json),
[Emby](https://dev.emby.media/reference/RestAPI/LibraryService/deleteItemsById.html),
[Plex](https://developer.plex.tv/pms/),
[Plex library settings](https://support.plex.tv/articles/200289526-library/).

None of the three moves or renames a file on request. It can only be done where this
app sees the same folder on the disk, see [Moves](#moves-in-a-shared-folder).

### What the trial showed

Seven disposable servers in Docker with artificial videos on 2026-12-25: Jellyfin 12.4,
10.11.11 and 10.10.7, Emby 4.9.3.0 and 4.8.11.0, Plex 1.43.6.11212 and 1.43.3.10861 (the
oldest this app accepts). Every call in the table that was tried works on all versions of
its server.

**Delete**

- **Jellyfin and Emby delete the whole folder of a film that has a folder of its
  own**: every version, the subtitles and files that have nothing to do with the film. A
  film lying loose in the library, or sharing a folder with another film, loses only its
  own file, sometimes with files of the same name. An episode loses its file, a season
  and a series their folder. On Emby an episode that has a folder to itself takes that
  folder.
- With one film directly in a folder and another in a folder below it, Jellyfin deletes the
  upper folder and so both of them.
- A season without a folder of its own, its episodes lying loose beside other seasons, cannot
  be deleted as a season on any of the two.
- Emby names what it will delete in `DeleteInfo`, and for a film that is its folder.
  Jellyfin does not say it anywhere.
- Emby listed a film with two versions as one item with one source, so the second version
  is not visible before the delete. Jellyfin 12.4 and both Emby versions kept showing the
  other, already deleted version for a while.
- Plex deletes only the files of the item and their subtitles, and leaves other files in the
  folder. It can also delete a single version.
- `CanDelete` is true for a file on a read-only disk. The delete then answers 500 (400 on
  Plex) and the item stays.
- Emby answers 204 for an id that does not exist, so its success proves nothing. Jellyfin
  answers 404, version 10.11.11 also 500, and 401 rather than 403 without the right.
- Emby 4.8 leaves `CanDelete` out of lists, so it has to be read from the item itself.
- An administrator account can be without the right to delete.
- `allowMediaDeletion` is on by default on Plex. Switched off, it is missing from the
  answer, and a delete gets 403.

**Identify and refresh**

- Applying a match needs an administrator on Jellyfin and Emby; searching does not. Refresh
  needs one on Jellyfin only. No file was written beside the videos.
- Jellyfin and Emby search in under a second and offer at most a few dozen titles, the same film
  sometimes from several of their sources. They find by an IMDb id too. Plex offers up to 20, and
  finds by an IMDb id written in place of the name.
- Applying a match on Jellyfin and Emby otherwise answers only when it is done, a film within a second
  and a short series within ten. The item keeps its id, and the episodes change with it. Plex
  answers at once; the name changes immediately, the ids and the picture within about a second.
- A match to a title the library already holds leaves two items on Jellyfin and Emby. Emby 4.9
  lists them as one with the files of both as its versions, yet both ids stay, `DeleteInfo` names
  only the folder of the one asked for, and a delete takes only that folder.
- Emby 4.9 answers a match of a series at once: the ids change immediately, the name about half a
  second later.
- A refresh brought an emptied description back within a second on Jellyfin, Emby 4.8 and Plex. A
  name changed by hand and not locked stayed on Jellyfin 12.4 and 10.11 and Emby 4.8, and was put
  back on Jellyfin 10.10 and Plex.
- Two series joined on Plex keep the keys of the one that stayed; an episode both had loses the
  key of the other.
- A refresh answers at once and runs in the background. Emby answers 204 for an id that does
  not exist, too.
- **Plex joins two items matched to the same title into one.** The item that was there keeps its
  key and has the files of both; the key of the one that was matched is gone. Deleting the item then
  deletes the files of both. Matching to a title the library already holds has to
  warn, and the confirmation of a delete has to list every file.

**Favourites, watched, ratings**

- All of them work for an ordinary account on Jellyfin and Emby and stay with that account.
- Emby accepted a favourite written under another account's id, so this app must only ever
  use the id it is signed in with. Writing Emby's `UserData` as a whole reset the watched
  mark, so only the single-purpose calls may be used.
- Plex keeps ratings and watched marks. It has no favourites in a library.

**Files moved on the disk**

- All servers find the new place. Plex does within a second of being asked to scan that folder,
  Jellyfin and Emby need about a minute or longer.
- Moved to another library, the title gets a new id. A title the server had identified keeps
  its favourite and watched mark on all three; one it had not identified lost them on Emby.
- Not measured: whether the id survives a move within one library on Jellyfin and Emby.

### Who may do it

All four have to agree:

1. the account has the right in that library (Part A),
2. the administrator switched **Allow changes on this server** on for the
   connection; it is off by default, also after the update,
3. the connected server account is allowed to do it,
4. the server says so for that item, where it can.

The last two are read from `CanDelete` of the item, the deletion rights of the account,
whether it is an administrator, and Plex's `allowMediaDeletion`. `GET /api/media-servers/:id/changes` tells the
administrator which of them the connected account has.

The interface shows an action only when all known answers are yes. A missing
answer counts as no. The connection's page says in words what is missing, for
example that the connected Jellyfin account is not an administrator and so
cannot identify titles.

### Delete

- A film, an episode, a season or a whole series. One item at a time in the first
  version, no bulk delete.
- The dialog names the title, the server and the library, lists how many episodes
  and versions go with it, and says that it disappears for everybody who uses that
  server and cannot be undone from here. For a season or a series the title has to
  be typed.
- The server counts every version the delete removes, also those this app cannot
  play and leaves out elsewhere.
- **On Jellyfin and Emby the dialog says that the whole folder goes, with everything in it,
  and names the folder** (its last part only). Emby's `DeleteInfo` decides whether it is a
  folder. On Jellyfin, which does not say, a film counts as having its own folder unless
  another title lies directly in the same one or it lies in the root of the library.
- **A file or folder that also holds other titles is refused**: a film further down in the
  same folder, an episode of another season in the folder of a season, or a second episode in
  the same file. Plex 1.43.6 deleted the file of both when one of the two was deleted. A
  delete where the files that would go cannot be told is refused too. Such a title has to be
  deleted on the server itself.
- Whenever a folder goes whole, the title has to be typed, as for a season or a series.
- A film with several versions says that all of them go. Only Plex can delete a single one,
  and that is not offered in the first version.
- **The confirmation is a snapshot**, used once and valid for five minutes: the
  connection and its generation, the item id, its identity (provider ids or the
  Plex GUID, otherwise name and year), and the ids of all episodes and versions.
  Right before the delete everything is read again past every cache and compared.
  Any difference refuses and shows the dialog again. This also catches a Plex key
  that now belongs to another title.
- The servers have no conditional delete, so a change in the moment between that
  read and the delete cannot be caught. The guide says so.
- **The same title can be in several libraries of the server.** The account needs
  `manageFiles` in every attached library that holds the item or its files.
  Otherwise it is refused as something for an administrator, without naming the
  other library. A library that cannot be read, or that lists nothing, refuses with a reason
  of its own. A library that is not attached here cannot be checked; the dialog
  covers it with the sentence about everybody.
- An item playing here, or being copied from here, is refused as busy. A paused download is
  not counted: it could block the delete for ever.
- Emby can list the versions of one film as films of their own. They go together, so they
  are checked and marked as gone together.
- Plex gets exactly one key, digits only. The `{ids}` in its address would accept a
  list, and this app must never send one.
- The request is sent once and never repeated automatically. After a timeout or a
  lost connection the item is looked up by its id, not by its library: not found means
  *no longer on the server*, without claiming who deleted it. Found means *not deleted*
  only when the server had answered the delete; otherwise it may still be at it, so that is
  *unknown*, as is no answer at all. A proxy that gave up waiting (408, 502 to 504) is not an
  answer of the server. An item that only left the library was not deleted.
- After success, or when it is no longer on the server, the item is marked as gone
  for every account. That hides it from listings, search, sources and Continue watching
  and keeps the watch history. The star of an identified title belongs to the catalogue
  title and stays. A new title under the same id does
  not inherit the old record.

### Identify and refresh

- Identify searches with the server's own search and applies the chosen result.
  It changes the title for everybody who uses that server, and the dialog says so.
- On Plex, a match to a title the library already holds joins the two items. The dialog
  warns about it before it is applied.
- Refresh asks for missing data only. It never asks to replace all metadata or pictures.
- A title is set by its place in the answer of the search. The ids of the server's sources never
  leave this app, and a client cannot send its own.
- Before it is applied the item is read again. When it is no longer the one the search was for,
  nothing is sent.
- Before two are joined, neither the title nor any of its episodes may be playing or being copied.
- Afterwards the item is read again and says what became of it. The same title as before is
  *unknown*, also when the server said yes, because it may still be at it; only choosing the title
  it already is counts as done. It is never sent twice.
- What is held about the title is dropped for every connection to that server, not only for the
  one that changed it.
- A server takes one change at a time from this app, a delete included, so that no title is joined
  between the last look at its files and their delete.
- The records of every account take over the new name and ids. A star is adopted by the new title and
  stays with the old one too. Plex titles of old agents, whose
  address does not start with `plex://`, are not offered.
- A refresh runs on the server in the background, so the interface says *requested*.

### Transport

- Each operation is one named entry in the closed request vocabularies
  (`media-server-security.ts`, `plex-vocabulary.ts`), with validated ids. No
  general "send this method to this path".
- The connection switch is a new key of the connection patch. It is not in the
  settings backup, so a restore leaves it off.
- The `RemoteCapabilities` literals `false` become values computed on the server.
  `writeArtwork` stays `false`; `move` and `rename` follow the link of [a shared folder](#moves-in-a-shared-folder).
- Log lines never hold the token, the address or the remote file path. `DeleteInfo`
  paths never reach a client.

### Personal ratings

Done in 0.8.76. The app had no rating of its own before.

- Every account can rate a film or a series from 1 to 10 and clear it. It is kept
  with the account, like favourites, for local, remote and catalogue titles. It
  needs no right.
- Everybody here shares one account on the media server, so ratings of several
  people would overwrite each other there. Writing to the server is off by
  default; an administrator may choose **one** account per connection whose
  ratings are sent. The same later applies to watched state.
- Nothing is read back. Jellyfin gets the number (`UserData.Rating`, a call that leaves the other
  marks alone), Plex the number as well.
- **Emby gets no rating.** The plan was like for 6 to 10 and dislike for 1 to 5. Emby 4.8 and 4.9
  accept that call and then neither return it with the item nor filter by it (measured on
  2026-12-25), so nobody would see it, and this app could not tell whether it was kept.
- It is kept under the title's ids, so a title has one rating in the catalogue, in a local library
  and on every server. A remote title nobody identified is rated by itself, and a local film
  without a match cannot be rated.
- An episode has no rating of its own; one given at an episode is its show's.

### Sending favourites and watched marks

Done in 0.8.76, asked for by the owner on 2026-12-25. Before it every mark stayed in this app.

- The same switch and the same **one** chosen account per connection as for ratings: its
  favourites and watched marks are also written to the server. Off by default.
- Films, episodes and series on Jellyfin and Emby. Plex gets watched marks and ratings
  only, and the setting says why favourites are missing. A collection would be visible to
  everybody on that server, so it is not used in its place.
- Only a change made from then on is sent. A failed write is tried again later and never
  undoes the mark here.
- What waits is noted on the account's own record of the title, so several changes make one
  request with the last state, and a restart loses nothing. The waits grow from a minute to
  six hours, and after a week the mark is given up. A title the server refuses waits by itself
  and does not hold the others.
- The switch is separate from **Allow changes on this server**: it touches nothing but the
  connected account's own marks. It is not part of the settings export, and a test instance
  sends nothing.
- The chosen account has to be enabled and see the library at the moment of sending; until then
  the mark waits. Changing the choice drops what waits.
- Before each request the title is read from the server. A title that is gone, or a Plex number that
  belongs to another title by now, takes no mark. The server has to prove who it is before a
  "not found" counts, because a proxy may say that for a server that is off.
- A star here belongs to the show, so a star at an episode stars the show there.

### Moves in a shared folder

Asked for by the owner on 2026-12-25. A media server cannot move a file, but this app can
where the same folder is mounted for both.

- An administrator links a remote library with a local library of this app that holds the same
  files. The link is accepted only after the relative paths and sizes of several titles agree
  on both sides.
- Move and rename are then offered on the remote title for an account with `manageFiles` in
  both libraries. They run as the ordinary operation of the local library, with its queue and
  its recovery after a crash.
- After the move this app asks the server to look at the old and the new folder, and says that
  the title may be missing there for a minute.
- A title that got a new id there keeps the favourite and position this app holds for it.
  It is recognised by its new path in the linked folder, not by its name.
- Without a link the interface says that this server cannot move files.

Measured on disposable servers on 2026-12-25 (Jellyfin 12.4 and 10.11.11, Emby 4.9.3.0,
Plex 1.43.6), and built on it:

| | Jellyfin | Emby | Plex |
| --- | --- | --- | --- |
| Request | `POST /Library/Media/Updated` | the same | `GET /library/sections/{id}/refresh?path=` |
| Any account may ask | yes | yes | the owner's token |
| The title is at its new place | after about a minute | after half a minute to a minute and a half | after seconds |
| Its id | always another | always another | the same for a film when the new folder is named first and the old one a few seconds later; some episodes of a series get another |

- The link keeps pairs of folders, the server's and ours. It is accepted when at least three
  sampled files, and four in five of them, have the same relative path and size. The administrator's
  client learns only which local library it is, nobody learns the server's paths. Of several copies of
  a file, the one whose path agrees the furthest counts. When two folders explain the same files
  equally well, the link is refused, because a move could otherwise touch the copies.
- The preview reads the files of the title on the server and finds each in the local library by
  place and size. What moves is the title's unit there: its folder, or its files where it has none. A
  film folder whose other videos are only extras moves whole. The order repeats the paths of the
  preview, so nothing else can move.
- The move is written to `remote-moves.json` before its job is queued, and the job carries its
  number. The right on the server's side is read again right before the files are touched, and
  the job waits while somebody plays or copies the title from the server.
- Afterwards the app looks for the title at its new path: first when the server should have it, then
  at growing intervals for a week. From the fourth look it asks the server again each time. An
  id that changed is carried over in every account's favourites, positions, watched marks and
  ratings, seasons and series included. On Plex an id without a matching `guid` has to be the same
  twice, because Plex may show a new title first and join it with the old one a moment later.
- Whatever moves the files on in the local library meanwhile, a job, a rename or a move noticed on the
  disk, takes the awaited place along, and the week starts again.
- A library nested in the linked one is a part of what the server sees, so a title moved there is
  followed too. Of several episodes in one file, each is recognised only by its own number.
- Until then the title cannot be deleted, identified or moved again, and its marks are not sent.
  Nothing may come to the place it left, because some servers number titles by their place.
- Jellyfin 10.11.11 can lose the episodes of a moved series from its list a few seconds after it
  shows them. The app looks once more half a minute later and asks it to read the series again.

### Documents that change with it

- With B1: the read-only sentences in [users.md](users.md),
  [media-server-libraries-spec.md](media-server-libraries-spec.md),
  [plex-provider-spec.md](plex-provider-spec.md) and the roadmap. Writing artwork stays forbidden.
- With B2: the same sentences about identify and re-scan.
- With B3: the history isolation rule, for the one chosen account only. Playing a
  title still marks nothing as watched there by this app's own decision.

## Delivery

| Step | Contents | Usable result |
| --- | --- | --- |
| A1 | Roles, `may()`, migration, derived `permissions`; no new route opened | Nothing changes for anybody |
| A2 | Route and job enforcement for local libraries, per-library roles | Rights work through the API |
| A3 | Users and Roles screens, per-library actions on the web, guides | A person can look after one library |
| B1 | Capability reading, the connection switch, delete on all three servers | Delete on a media server |
| B2 | Identify and refresh | Fix a wrong match there |
| B3 | Personal ratings, then sending one account's favourites, watched marks and ratings | A mark made here shows on the server |
| B4 | Linking a remote library with the same local folder, move and rename there | Moving files a media server shows |

A2 and A3 are released together. The trial on disposable servers was done
on 2026-12-25.

## Tests

- The full table of `may()`: role, right, library role, visibility, child,
  disabled, unknown role.
- Migration: all four permission combinations keep the same effect; running it
  twice changes nothing; an older server reads the new state.
- Promotion and demotion; a `permissions` patch with one field; an older server that
  changed `permissions` in between.
- Every route in the enforcement table, with: no visibility (`404`), no right
  (`403`), the right in another library only, a child, and the right withdrawn
  while the request waits.
- A bulk job across two libraries; a right withdrawn halfway, during the queue's
  own save, and before a restart in the middle of a move and of a rename.
- Nested libraries: rights in the outer one give nothing in the inner one, also
  when the request addresses the inner file through the outer library, through
  different letter case and through a link.
- Media servers, on a fake server and on real ones in Docker: refusal, a timeout
  after the delete was carried out, an item moved to another library, a title in two
  libraries, a version replaced by another, a reused Plex key, the connection switched off mid-request.
- Browser: an ordinary account manages one library and sees no action in another.

## Review

DeepSeek and Grok each reviewed the first draft on 2026-12-24 against the code.
Their main findings were checked in the code and are worked in: nested libraries
addressed through the outer one, the check before the queue's save, rename recovery,
partial `permissions` patches, going back to an older server, promotion, one title in
several remote libraries, and the confirmation snapshot. They disagreed about which
value wins after an older server ran. The text takes the one that never gives a
right back.

## Open questions

| # | Question | Recommendation |
| --- | --- | --- |
| 1 | Are custom roles needed at once, or only the built-in ones? | At once. They come with A2 and A3; the migration does not need them. |
| 2 | Should deleting be a right of its own, apart from moving and renaming? | No. Moving a file away takes it from the library as well. It can be split later without changing roles. |
| 3 | Should `downloadToLibrary` also follow the library role? | Later. The queue checks it for the whole account today. |
| 4 | Should a deleted local file go to a trash first? | A separate item. It helps most once more people can delete. |
| 5 | Should a delete that takes a whole folder on Jellyfin or Emby be offered at all? | Yes, with the folder named in the dialog and the title typed, as for a series. |
| 6 | Whose favourites go to the server? | One account chosen for each connection, off by default. |

## Out of scope

Rules that deny, groups of accounts, rights for single titles or folders, rights
with an expiry date, moving files a media server shows without a shared folder, bulk delete on media servers,
and copying a remote original here and then deleting it there.
