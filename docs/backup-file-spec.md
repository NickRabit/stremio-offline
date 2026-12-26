# A server backup as one file

For a server without a second disk: an administrator downloads a backup as one encrypted file,
keeps it on a computer, and can give it back to this server or to a new one. How to use it is in
[backup.md](backup.md#a-backup-as-a-file); restoring itself is in
[backup-restore-spec.md](backup-restore-spec.md).

## Does the file come back?

Yes. The page takes such a file, puts it among the server's backups, and from there it is
restored like any other. Nothing else could open the file, so without this it would only look
like a backup. Restoring needed no change for it.

## The file

`stremio-offline-backup-2026-12-23_030000.sobackup`. All of it is encrypted except the header.

| Part | Bytes | |
| --- | --- | --- |
| Mark | 8 | `SOBACKUP` |
| Version | 1 | `1` |
| Salt | 16 | Random; new for every password given |
| Nonce prefix | 7 | Random; new for every download |
| Chunks | | Each up to 1 MiB of content, encrypted, plus a 16-byte tag |

- The key is made from the password with scrypt (`N` 2^15, `r` 8, `p` 3), the same cost the
  settings export has. The cost belongs to the version and is never read from the file: a crafted
  file must not choose how much memory the server spends.
- Every chunk is AES-256-GCM on its own. Its nonce is the prefix, the number of the chunk (4
  bytes) and a mark on the last one (1 byte); the header is authenticated with every chunk. So
  chunks cannot be reordered, left out or taken from another file, a file cut short is
  recognised, and nothing that has not been verified is ever written to the disk.
- The content is a list of the files (4 bytes of length, then JSON with names and sizes) and the
  files one after another. It is not compressed: the size is then known beforehand, the browser
  shows progress and notices a download that broke off.

One GCM message for everything, which the settings export uses, would mean holding a whole backup
in memory on the way in: its tag comes last, and nothing before it may be trusted. An ordinary
encrypted archive (7z, age) would need a program or a library the image does not have.

## Downloading

1. The dialog asks for the account's password (and code) and for a new password for the file, at
   least eight characters. A backup holds everybody's password hashes and the keys to their
   accounts elsewhere, so a session left open must not be enough.
2. The server answers with a link that works for five minutes, for this session only.
3. The browser opens the link and saves the file itself. It never passes through the page, so a
   big backup does not fill the memory of a phone.

The server reads the backup, encrypts and sends. **It writes nothing to the disk.** Each file is
checked against the size and the SHA-256 in the backup's own list on the way; a file that does not
match, or a backup removed meanwhile, breaks the download off, and the browser reports it as failed.

## Giving it back

The file goes up in one request, with its password in front of it. The server decrypts and
unpacks it as it comes, into `.upload-…` in the backup folder, checks it against the list inside
and only then renames it to a backup. Refused are:

| | |
| --- | --- |
| Wrong password, or a changed file | Known from the first chunk, or from the one that was changed |
| A file cut short | The last chunk is missing |
| A damaged backup inside | A size or a SHA-256 differs from the list in its manifest |
| Something else | No mark at the start, or a list that makes no sense: names that lead outside, twice the same, sizes that do not add up |
| No room | It needs twice its size, as every backup does |
| A backup that is there already | Same date and version |
| Any upload during a restore | It would change the list under it |
| Another upload under way | One at a time |

When the connection breaks, the unfinished folder is deleted at once, or by the next backup or
upload when the server went down with it. A connection silent for two minutes counts as broken:
a phone that lost its network says no goodbye, and nobody else can upload meanwhile. **Cancel**
ends an upload too.

**Only one uploaded backup is kept**, apart from the four and the two safety copies; the next one
replaces it. Otherwise an old one would disappear at the next scheduled backup, or push a newer one
out. It counts neither as the last backup nor for the schedule.

A proxy in front of the server may limit the size of a request (nginx takes 1 MB unless told
otherwise). The page then says to use the server's local address. One request may take an hour;
Node would cut it after five minutes, which every other request is still held to.

## Who may do it

Administrators only; not in restricted mode.

| Route | |
| --- | --- |
| `POST /api/backups/:name/download` | Password, code and the password for the file; answers with a link |
| `GET /api/backups/files/:ticket` | The file |
| `POST /api/backups/upload` | The password and the file |

Only the web has this. A television has nowhere to put the file, so Android TV and Kodi are left
out.

## Left out

- Going on with an upload or a download that broke off. It starts again.
- Sending backups somewhere by itself. `BACKUP_DIR` and a backup tool do that.
