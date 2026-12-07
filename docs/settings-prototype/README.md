# Settings, Add-ons and Statistics: one place per setting

Open `index.html` through any static server. The bar above the study switches between administrator and ordinary user, a normal and a restricted (demo) server, and desktop and phone. **Ukázat, odkud co přišlo** marks every item that moves and says where it lives today. Every screen has a link: the state is in the address, for example `#role=admin&mode=normal&device=mobile&page=settings&section=security&notes=1`.

The study places every existing control. It does not redesign the editors behind **Upravit** and **Spravovat**. Where an editor stays as it is, a dashed note lists what it keeps.

## The rule

A setting is grouped by **whom it applies to**, then by topic.

- **Moje předvolby** belongs to the signed-in account. Every account except a child sees it.
- **Správa serveru** is managed by an administrator. Its scope varies: some settings apply to the whole server, others to one user, one add-on or one library. Its label is therefore “Spravuje správce”, not “applies to everyone”.
- **Statistiky** are for administrators only and read-only. Anything that changes the server moved out.

Every setting lives in one place. Other screens link to it rather than repeating it.

## Navigation

| Today | Proposed |
| --- | --- |
| Doplňky, Nastavení, Statistiky in the sidebar and the phone's **Více** menu | Nastavení and, for administrators, Statistiky. Doplňky becomes a section of Správa serveru. |
| Seven tabs that scroll sideways on a phone | Desktop: a section index with its own scroll beside the content. Phone: the index is the first screen, and each row shows its current values. A section opens full screen, and back returns to the list at the same place with focus on the row. |
| No search | **Hledat v nastavení** searches section names and every control name, for example “real” finds Real-Debrid under Služby a kanály oznámení. A result opens the section and highlights the control. |
| The account menu opens whichever tab was used last | The account menu opens **Účet**. |

## Sections

**Moje předvolby:** Obecné · Vzhled a procházení · Domovská obrazovka · Přehrávání a titulky · Zdroje a stahování · Hledání a historie · Oznámení · Účet

**Správa serveru:** Knihovny · Doplňky · Pravidla výběru zdroje · Stahování · Uživatelé · Zabezpečení a soukromí · Služby a kanály oznámení · Záloha · Diagnostika

**Statistiky:**
- Traffic only: live playback, the selected period and all time, the graph with its series picker, breakdowns, and recent activity with its filters and pages.
- Sign-in attempts (seven totals, worst sources with block and unblock, attempts with filter and pages) live in **Zabezpečení a soukromí**, next to the address rules. Their periods stop at 90 days, the retention of the sign-in log.

## Who sees what

| | Administrator | Ordinary user | Child | Restricted (demo) build |
| --- | --- | --- | --- | --- |
| Moje předvolby | yes | yes | no (as today) | Search, interface size and signing out of this device still work. Everything else is read-only. Oznámení is hidden. |
| Správa serveru | yes | no | no | Read-only. Pravidla výběru zdroje, Záloha and Diagnostika are hidden, as today. |
| Statistiky | yes | no | no | yes (traffic only) |

The add-on order works differently for the two roles. The server ignores an administrator's personal add-on order (`orderFor`), so an administrator sets the default order for everyone in Doplňky. An ordinary user gets **Doplňky dostupné vašemu účtu** under Zdroje a stahování. It shows their own source order, catalogue-only add-ons, and a name filter, and it is read-only in the restricted build.

## Moves that fix a defect

- Sign-in attempts, blocked addresses and the never-block list leave Statistiky for Zabezpečení a soukromí. **Zablokovat…** on an attempt source fills the block form on the same page. The reason is still required.
- Real-Debrid stays in Služby a kanály oznámení, next to TMDB: both are accounts connected with a token.
- The artwork privacy switch (`secureMode`) leaves the personal Účet tab. It applies to every viewer.
- The automatic manifest refresh moves next to **Obnovit vše**.
- An add-on's Home feeds become **Výchozí řady Domova pro účty s přístupem**. They are defaults for Home screens nobody has edited. An account can still add or remove a catalogue in its own Domovská obrazovka.
- Add-on access is a list of accounts. Administrators always have access. Rows show the count.
- Poster and media-server request counts move to Diagnostika and keep their period.
- The five fixed-period cards, which ignored the selected period, become “za období” and “celkem”.
- The list of addable catalogues on Domovská obrazovka becomes a picker. Rows move with arrows, so dragging is not needed. Added catalogues and filter rows keep remove, edit and delete.
- The tile-shape overview lists all seven shapes, and each keeps its own value.
- Subtitles keep the preview on screen. The HDR switch shows which style is being edited, and both opacities stay.
- The add-on editor folds into sections and keeps the Save and Cancel bar at the bottom. A backdrop tap or Esc no longer discards edits. On a phone it fits above the keyboard (`useDialogViewport`). Cinemeta can be neither disabled nor removed.
- A managed child's TV add-on link moves to that child's user editor. The account's own link stays in Účet.

## Implementation notes

- **Old links.** Keep the `addons` view as an alias. An administrator lands on Správa serveru → Doplňky; others land on Zdroje a stahování. This covers the empty-catalogue onboarding, a view restored after an update, and bookmarks. Map the old `stremio-offline-settings-tab` values to the new section ids.
- **The “only torrents” hint in a title** sends an administrator to Real-Debrid in Služby a kanály oznámení. Others are told an administrator has to connect it.
- **API.** Server routes and field names stay as they are. The Android TV client reads `/api/settings`, `/api/addons`, `/api/source-profiles` and `/api/home/layout`, and writes `/api/settings`.
- **Tests.** `SettingsPage.test.tsx`, `title-detail-app.test.tsx`, `e2e/tests/settings.spec.ts` and the settings screenshot baselines name today's tabs. They move to the index, the section and back.
- **Decided.** **Jazyk názvů ke stažení** stays visible to every account, as today, including accounts that may not download.

## Wording

- **One name per thing:**
  - **Doplňky**, not “Katalogy a zdroje”.
  - **Oznámení**, not Notifikace or Upozornění.
  - **Pravidla výběru zdroje**, not “Pravidla stahování”.
  - **Automatické stahování sledovaných pořadů**, not “Sledování”.
- **Polite form everywhere.**
- **One heading shape on every page:** the eyebrow line, the title and one line of description.
- **The save promise is honest:** most choices save at once, and forms with a password or address have their own Uložit.
- **The backup text describes what today's file contains,** instead of naming a version.

Counts in the study (23 rows, 9 add-ons) and the pixel heights quoted in the notes come from one test server at 375 px and 100 % scale. Real numbers depend on the installation and the account.

## Screens

| Desktop | |
| --- | --- |
| ![Doplňky inside Správa serveru](desktop-addons.jpg) | ![Add-on editor folded into sections](desktop-addon-editor.jpg) |
| ![Zabezpečení a soukromí with the block form filled in from Statistiky](desktop-security.jpg) | ![Statistiky with the graph near the top](desktop-stats.jpg) |

| Phone: administrator | Phone: ordinary user | Restricted build | User's add-ons | Add-on editor | Subtitles | Statistics |
| --- | --- | --- | --- | --- | --- | --- |
| <img src="phone-admin.jpg" width="160" alt="Section index for an administrator"> | <img src="phone-user.jpg" width="160" alt="Section index for an ordinary user"> | <img src="phone-restricted.jpg" width="160" alt="Restricted build with the banner"> | <img src="phone-sources.jpg" width="160" alt="Zdroje a stahování with the user's own add-on order"> | <img src="phone-addon-editor.jpg" width="160" alt="Cinemeta editor on a phone"> | <img src="phone-subtitles.jpg" width="160" alt="Subtitle preview stays visible while scrolling"> | <img src="phone-stats.jpg" width="160" alt="Statistics on a phone with periods in two rows"> |
