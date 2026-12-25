# Roles, library rights and changes on media servers

Status: accepted for building on 2026-12-24. Part A is implemented; part B is not.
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
  Jellyfin, Emby and Plex, on top of Part A. Personal ratings come last.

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
  libraries pane each ticked local library has a small select, *Same as the account* by
  default. Remote libraries get theirs with part B, before that it would decide nothing. The Downloads pane goes away, because its two ticks now come from the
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

Checked on 2026-12-24 in the published API documentation, not on real servers.

| Operation | Jellyfin (12.4 description) | Emby | Plex |
| --- | --- | --- | --- |
| Delete with files | `DELETE /Items/{id}` | `DELETE /Items/{Id}` | `DELETE /library/metadata/{ids}` |
| Is it allowed | `CanDelete` on the item, `EnableContentDeletion` and `EnableContentDeletionFromFolders` on the account | the same account fields; `GET /Items/{Id}/DeleteInfo` answers 403 without the right | server setting `allowMediaDeletion`; only the server owner |
| Identify | search, then `POST /Items/RemoteSearch/Apply/{id}`, **administrator** | the same, **administrator** | `PUT /library/metadata/{ids}/matches`, `match`, `unmatch` |
| Refresh | `POST /Items/{id}/Refresh`, **administrator** | `POST /Items/{Id}/Refresh`, any user | `PUT /library/metadata/{ids}/refresh` |
| Rating | `POST /UserItems/{id}/Rating` takes like or dislike; `UserData` also has a numeric `Rating` | `POST /Users/{UserId}/Items/{Id}/Rating`, like or dislike only | `PUT /:/rate` |
| Watched | `/UserPlayedItems/{id}` | `/Users/{UserId}/PlayedItems/{Id}` | `PUT /:/scrobble`, `/:/unscrobble` |
| Move or rename a file | none found | none found | none found |

Sources: [Jellyfin](https://api.jellyfin.org/openapi/jellyfin-openapi-stable.json),
[Emby](https://dev.emby.media/reference/RestAPI/LibraryService/deleteItemsById.html),
[Plex](https://developer.plex.tv/pms/),
[Plex library settings](https://support.plex.tv/articles/200289526-library/).

Moving and renaming files on a media server is therefore out of scope.

### Who may do it

All four have to agree:

1. the account has the right in that library (Part A),
2. the administrator switched **Allow changes on this server** on for the
   connection; it is off by default, also after the update,
3. the connected server account is allowed to do it,
4. the server says so for that item, where it can.

None of the last two is read today: `providerItem` drops `CanDelete`, the account
policy leaves out the deletion and administrator fields, and Plex answers with a
fixed owner policy. B1 adds these reads, including Plex's `allowMediaDeletion`.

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
  other library. A library that is not attached here cannot be checked; the dialog
  covers it with the sentence about everybody.
- An item playing here, or being copied from here, is refused as busy.
- Plex gets exactly one key, digits only. The `{ids}` in its address would accept a
  list, and this app must never send one.
- The request is sent once and never repeated automatically. After a timeout or a
  lost connection the item is looked up by its id, not by its library: found means
  *not deleted*, not found means *no longer on the server*, without claiming who
  deleted it, and no answer means *unknown*. An item that only left the library
  was not deleted.
- After success, or when it is no longer on the server, the item is marked as gone
  for every account. That hides it from listings, search, sources, favourites and
  Continue watching and keeps the watch history. A new title under the same id does
  not inherit the old record.

### Identify and refresh

- Identify searches with the server's own search and applies the chosen result.
  It changes the title for everybody who uses that server, and the dialog says so.
- Refresh asks for missing data only. It never replaces all metadata or pictures.
- Both run on the server in the background, so the interface says *requested*,
  then reads the item again.

### Transport

- Each operation is one named entry in the closed request vocabularies
  (`media-server-security.ts`, `plex-vocabulary.ts`), with validated ids. No
  general "send this method to this path".
- The connection switch is a new key of the connection patch. It is not in the
  settings backup, so a restore leaves it off.
- The `RemoteCapabilities` literals `false` become values computed on the server.
  `rename`, `move` and `writeArtwork` stay `false`.
- Log lines never hold the token, the address or the remote file path. `DeleteInfo`
  paths never reach a client.

### Personal ratings

A separate, last step. The app has no rating of its own today.

- Every account can rate a film or a series from 1 to 10 and clear it. It is kept
  with the account, like favourites, for local, remote and catalogue titles. It
  needs no right.
- Everybody here shares one account on the media server, so ratings of several
  people would overwrite each other there. Writing to the server is off by
  default; an administrator may choose **one** account per connection whose
  ratings are sent. The same later applies to watched state.
- Nothing is read back. Emby gets like for 6 to 10 and dislike for 1 to 5.

### Documents that change with it

- With B1: the read-only sentences in [users.md](users.md),
  [media-server-libraries-spec.md](media-server-libraries-spec.md),
  [plex-provider-spec.md](plex-provider-spec.md) and the roadmap. Moving, renaming
  and writing artwork stay forbidden.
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
| B3 | Personal ratings, then sending one account's ratings | Ratings |

A2 and A3 are released together. Before B1 is designed in detail, a spike runs
delete, identify and refresh against disposable Docker servers of all three and
records the oldest server version each call works on.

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

## Out of scope

Rules that deny, groups of accounts, rights for single titles or folders, rights
with an expiry date, moving files on media servers, bulk delete on media servers,
and copying a remote original here and then deleting it there.
