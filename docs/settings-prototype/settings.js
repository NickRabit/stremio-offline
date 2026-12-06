// Interactive study of the regrouped Settings / Add-ons / Statistics screens.
// State lives in the URL hash so every screen has a link:
//   #role=admin&mode=normal&device=mobile&page=settings&section=security&notes=1
// Behind every "Upravit" / "Spravovat" the existing editor stays as it is today; the study shows where
// it is reached from, not a redesign of the editor itself.
"use strict";

const ICON = {
  home: '<path d="m3 10 9-7 9 7v10a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>',
  grid: '<rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/>',
  lib: '<path d="M4 4v16M9 4v16M14 4l5 16"/>',
  star: '<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1 6.2L12 17.3 6.5 20.2l1-6.2L3 9.6l6.2-.9z"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
  play: '<circle cx="12" cy="12" r="9"/><path d="m10 8 6 4-6 4z"/>',
  bell: '<path d="M6 8a6 6 0 1 1 12 0c0 7 3 8 3 8H3s3-1 3-8"/><path d="M10 21h4"/>',
  dl: '<path d="M12 3v12m-5-5 5 5 5-5M4 21h16"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1"/>',
  chart: '<path d="M3 3v18h18"/><path d="M7 16V9M12 16V5M17 16v-4"/>',
  pkg: '<path d="m7.5 4.3 9 5.2M21 8l-9-5-9 5v8l9 5 9-5z"/><path d="M3.3 7 12 12l8.7-5M12 22V12"/>',
  more: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
  lang: '<path d="m5 8 6 6M4 14l6-6 2-3M2 5h12M7 2h1M22 22l-5-10-5 10M14 18h6"/>',
  eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12"/><circle cx="12" cy="12" r="3"/>',
  house: '<path d="M3 9h18M9 21V9"/><rect x="3" y="3" width="18" height="18" rx="2"/>',
  filter: '<path d="M3 4h18l-7 8v6l-4 2v-8z"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
  users: '<circle cx="9" cy="8" r="4"/><path d="M2 21a7 7 0 0 1 14 0M16 4a4 4 0 0 1 0 8M22 21a7 7 0 0 0-4-6.3"/>',
  shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10"/><path d="m9 12 2 2 4-4"/>',
  plug: '<path d="M12 22v-5M9 8V2M15 8V2M18 8v5a6 6 0 0 1-12 0V8z"/>',
  save: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3"/>',
  pulse: '<path d="M22 12h-4l-3 9L9 3l-3 9H2"/>',
  back: '<path d="m15 18-6-6 6-6"/>',
  chev: '<path d="m9 18 6-6-6-6"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  refresh: '<path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/>',
  grip: '<circle cx="9" cy="6" r="1"/><circle cx="15" cy="6" r="1"/><circle cx="9" cy="12" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="9" cy="18" r="1"/><circle cx="15" cy="18" r="1"/>',
  ext: '<path d="M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
  lock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
};
const icon = (name) => `<svg viewBox="0 0 24 24" aria-hidden="true">${ICON[name] ?? ""}</svg>`;

// ---------- state ----------
const state = { role: "admin", mode: "normal", device: "desktop", page: "settings", section: "general", sheet: false, edit: "", statsTab: "traffic", hdr: false, prefill: "" };
const admin = () => state.role === "admin";
const restricted = () => state.mode === "restricted";

// ---------- building blocks ----------
const note = (from) => from ? `<div class="note">${from}</div>` : "";
const sel = (value) => `<div class="ctl"><select aria-label="${value}"><option>${value}</option></select></div>`;
const seg = (opts, on = 0) => `<div class="ctl"><div class="segctl">${opts.map((o, i) => `<span class="${i === on ? "on" : ""}">${o}</span>`).join("")}</div></div>`;
const tog = (on = true, locked = false) => `<div class="ctl" style="display:grid"><div class="toggle ${on ? "on" : ""} ${locked ? "locked" : ""}" title="${locked ? "Nejde vypnout" : ""}"></div></div>`;
const btns = (...b) => `<div class="ctl"><div class="btns">${b.join("")}</div></div>`;
const btn = (label, cls = "", ic = "", attrs = "") => `<button class="btn ${cls}" ${attrs}>${ic ? icon(ic) : ""}${label}</button>`;
// `ok` marks a control that still works in the restricted (demo) build.
const row = (t, h, ctl, from, extra = "", ok = false) =>
  `<div class="row ${from ? "moved" : ""} ${ok ? "ok" : ""}"><div><div class="t">${t} ${extra}</div>${h ? `<div class="h">${h}</div>` : ""}${note(from)}</div>${ctl}</div>`;
const panel = (title, sub, body) => `<div class="panel">${title ? `<h3>${title}</h3>` : ""}${sub ? `<p class="sub">${sub}</p>` : ""}${body}</div>`;
const linkRow = (text, target, label) => `<div class="link-row">${text} <a href="#" data-go="${target}">${label} →</a></div>`;
const item = (o) => `<div class="item ${o.from ? "moved" : ""}">${o.grip ? `<span class="arrows" title="Posunout (šipky fungují i bez přetahování)"><i>▲</i><i>▼</i></span>` : ""}${o.logo ? `<span class="logo">${o.logo}</span>` : ""}<div class="main"><b>${o.name}</b><small>${o.meta ?? ""}</small>${note(o.from)}</div><div class="side">${o.side ?? ""}</div></div>`;
const device = '<span class="badge device">jen toto zařízení</span>';
const editorNote = (what) => `<div class="editor-note">Za tlačítkem zůstává dnešní editor: ${what}</div>`;

// ---------- sections ----------
// group: me = this account (everybody but a child); server = managed by an administrator.
// hiddenRestricted: the section is not offered at all in the restricted (demo) build.
const SECTIONS = [
  { id: "general", group: "me", icon: "lang", title: "Obecné", desc: "Jazyk, úvodní stránka a velikost rozhraní.", summary: "Čeština · Domů · 100 %",
    body: () => panel("", "",
      row("Jazyk rozhraní", "Platí na všech vašich zařízeních.", sel("Čeština"), "dříve: Nastavení → Domů → Vzhled") +
      row("Úvodní stránka", "Stránka, na které se aplikace otevře.", sel("Domů"), "dříve: Nastavení → Domů → Vzhled") +
      row("Velikost rozhraní", "Zvětší text a ovládání, pro sledování z gauče.", sel("100 % (výchozí)"), "dříve: Nastavení → Domů → Vzhled; nově označeno, že platí jen pro tento prohlížeč", device, true)) },

  { id: "appearance", group: "me", icon: "eye", title: "Vzhled a procházení", desc: "Dlaždice a co se stane, když něco vyberete.", summary: "Střední dlaždice · slučovat stejné tituly",
    body: () => panel("Dlaždice", "Tvar jde přepnout i přímo na každé stránce; tady je přehled všech sedmi.",
      row("Velikost dlaždic", "Domů, katalog, knihovna, oblíbené a pokračování ve sledování.", sel("Střední (výchozí)"), "dříve: Nastavení → Domů → Vzhled") +
      [["Domů", 0], ["Katalog", 0], ["Knihovna", 0], ["Oblíbené", 0], ["Pokračovat ve sledování", 1], ["Sledované", 0], ["Hledání", 0]].map(([page, on], i) =>
        row(`Tvar: ${page}`, "", seg(["Na výšku", "Na šířku"], on), i === 0 ? "dříve: v Nastavení jen Katalog a Knihovna; ostatních pět šlo přepnout jen na stránce (každá má vlastní uloženou hodnotu)" : "")).join("")) +
      panel("Procházení", "",
        row("Stejné tituly", "Sloučit položky se shodným názvem a rokem.", seg(["Slučovat", "Zvlášť"]), "dříve: Nastavení → Knihovny (vypadalo jako nastavení serveru)") +
        row("Otevření titulu z katalogu", "Co se otevře, když v katalogu vyberete film nebo seriál.", sel("Panel se zdroji vedle výsledků"), "dříve: Nastavení → Domů → Vzhled")) },

  { id: "home", group: "me", icon: "house", title: "Domovská obrazovka", desc: "Vaše řady v pořadí, které si zvolíte.", summary: "23 řad",
    body: () => panel("Řady", "Šipkami změníte pořadí (i na dotyku a klávesnici), přepínačem řadu skryjete.",
      `<div class="list">${[
        ["Pokračovat ve sledování", "vestavěná řada", true, ""],
        ["Oblíbené", "vestavěná řada", true, ""],
        ["Protože jste viděli", "vestavěná řada", false, ""],
        ["Cinemeta · Popular (film)", "výchozí řada z doplňku", true, ""],
        ["CZ Dabing · Netflix (seriál)", "přidali jste vy", true, btn("Odebrat")],
        ["test 3", "řada z filtru", true, btn("Upravit") + btn("Smazat", "danger")],
      ].map(([name, meta, on, extra]) => item({ grip: true, name, meta, side: `${extra}<div class="toggle ${on ? "on" : ""}"></div>` })).join("")}</div>` +
      `<div class="collapsed"><span>… a dalších 17 řad</span>${btn("Zobrazit všechny")}</div>`) +
      panel("Přidat řadu", "",
        `<div class="collapsed"><span>Katalogy z doplňků, které můžete používat a na Domově ještě nemáte.</span><div class="btns">${btn("Přidat katalog", "", "plus")}${btn("Řada z filtru", "", "filter")}</div></div>` +
        `<div class="note" style="margin-bottom:10px">dříve: všechny nabízené katalogy vypsané pod sebou (na testovacím serveru 48 položek); nově výběr s hledáním</div>` +
        `<div class="link-row">${btn("Obnovit výchozí", "link")}</div>`) +
      `<div class="panel hint-panel">Výchozí řady pro nové a neupravené Domovy určuje správce u každého doplňku. Katalog si můžete přidat i tehdy, když ve výchozích není. ${admin() ? `<a href="#" data-go="addons">Doplňky →</a>` : ""}</div>` },

  { id: "playback", group: "me", icon: "play", title: "Přehrávání a titulky", desc: "Jazyky, další díl a vzhled titulků.", summary: "Čeština · titulky čeština",
    body: () => panel("Jazyky", "",
      row("Jazyk zvuku", "Při nedostupnosti se použije angličtina.", sel("Čeština")) +
      row("Jazyk titulků", "Vestavěné titulky mají přednost před doplňkem.", sel("Čeština"))) +
      panel("Během sledování", "",
        row("Nabídnout další díl", "Když je známý začátek závěrečných titulků, nabídne se už tam.", sel("Až díl skončí")) +
        row("Úvod a rekapitulace", "Časy z komunitní databáze IntroDB.", seg(["Tlačítko Přeskočit", "Automaticky"])) +
        row("Karta Pokračovat ve sledování", "Co udělá karta na Domově i v samostatné sekci.", sel("Otevřít detail titulu"), "dříve: Nastavení → Domů → Vzhled")) +
      panel("Vzhled titulků", "Náhled zůstává nahoře, i když posouváte volby.",
        `<div class="sub-preview ${state.hdr ? "hdr" : ""}"><em>${state.hdr ? "Upravujete styl pro HDR" : "Upravujete běžný styl"}</em><span>Kde jsi byl včera večer?</span></div>` +
        row("Styl pro HDR video", "Jasně bílý text může v HDR oslňovat.", `<div class="ctl"><div class="segctl"><span class="${state.hdr ? "" : "on"}" data-hdr="0">Stejný jako běžný</span><span class="${state.hdr ? "on" : ""}" data-hdr="1">Vlastní – upravit</span></div></div>`) +
        row("Velikost", "", sel("100 %")) + row("Barva", "", sel("Bílá")) + row("Krytí textu", "", sel("100 %")) +
        row("Pozadí", "", sel("Žádné")) + row("Krytí pozadí", "", sel("75 %")) + row("Okraj", "", sel("Stín")) +
        row("Výška nad spodním okrajem", "", sel("Výchozí")) +
        `<div class="link-row">${btn("Vrátit výchozí", "link")}</div>`) },

  { id: "sources", group: "me", icon: "filter", title: "Zdroje a stahování", desc: "Který zdroj se vybere a jak se stažené soubory pojmenují.", summary: "Vyvážené · 9 doplňků",
    body: () => panel("Přehrávání", "",
      row("Řazení zdrojů", "Podle něj se řadí „Doporučené“ a Přehrát vybere první vyhovující zdroj.", sel("Vyvážené"))) +
      (admin()
        ? panel("Pořadí doplňků", "",
            linkRow("Správce má jedno pořadí, výchozí pro všechny. Nastavuje se v", "addons", "Doplňky") +
            `<div class="note" style="display:block;color:var(--muted);margin-bottom:10px">Server vlastní pořadí správce nečte (orderFor), proto tu správce osobní seznam nemá.</div>`)
        : panel("Doplňky dostupné vašemu účtu", restricted() ? "V omezeném režimu jen ke čtení." : "Pořadí zdrojů je vaše vlastní. Doplněk výš má přednost; výchozí pořadí určuje správce.",
            `${restricted() ? "" : `<div class="toolbar"><div class="search">${icon("search")}<input placeholder="Filtrovat podle názvu"></div></div>`}` +
            `<h4 class="minor">Zdroje streamů</h4><div class="list">${["Cineshare - Tišnov", "CZ Dabing & Streaming", "Sosáč", "OpenSubtitles v3"].map((name, i) => item({ grip: !restricted(), logo: name[0], name, meta: i === 3 ? "titulky · 1.0.0" : "katalog i zdroje", from: i === 0 ? "dříve: stránka Doplňky – u běžného účtu jediná věc, kterou tam mohl měnit" : "" })).join("")}</div>` +
            `<h4 class="minor">Jen katalogy</h4><div class="list">${item({ logo: "C", name: "Cinemeta", meta: "katalog · 8 katalogů · nejde vypnout" })}</div>`)) +
      panel("Stahování", "",
        row("Ruční stahování", "Pravidla předvybraná v dialogu stahování.", sel("Vyvážené"), "zobrazí se jen, když účet má pravidla, která smí stahovat do knihovny (dnešní podmínka)") +
        row("Automatické stahování sledovaných pořadů", "Pravidla předvybraná při zapnutí sledování.", sel("Vyvážené"), "dříve: „Sledování“ – dalo se splést se sledováním videa") +
        row("Jazyk názvů ke stažení", "Použije odpovídající metadata doplněk; jinak zachová název z katalogu.", sel("Podle rozhraní (Čeština)"), "dříve: jediná položka běžného účtu na kartě Stahování; zůstává všem účtům jako dnes (rozhodnuto 6. 12. 2026)")) },

  { id: "privacy", group: "me", icon: "search", title: "Hledání a historie", desc: "Hledání a co si aplikace pamatuje.", summary: "Ukládá historii",
    body: () => panel("Hledání", restricted() ? "Hledání jde nastavit i v omezeném režimu." : "",
      row("Hledat během psaní", "", tog(true), "dříve: Nastavení → Domů → Hledání", "", true) +
      row("Řazení výsledků", "", sel("Podle shody s názvem"), "", "", true) +
      row("Ukládat nedávná hledání", "", tog(true), "", "", true) +
      row("Historie hledání", "Smaže uložená hledání.", btns(btn("Smazat historii hledání", "danger")), "", "", true)) +
      panel("Sledování", "",
        row("Pamatovat si, kde jste skončili", "Ukládá pozici přehrávání, aby šlo navázat.", tog(true), "dříve: Nastavení → Přehrávání") +
        (restricted() ? "" : row("Historie sledování", "Smaže všechny uložené pozice. Soubory zůstanou.", btns(btn("Smazat historii sledování", "danger")), "dříve: Nastavení → Přehrávání (historie hledání byla jinde)"))) },

  { id: "notify", group: "me", icon: "bell", title: "Oznámení", desc: "Zpráva do telefonu nebo počítače, i se zavřenou aplikací.", summary: "ntfy · tiché hodiny vypnuté", hiddenRestricted: true,
    body: () => panel("Co posílat", "",
      ["Vyšel nový díl sledovaného seriálu", "Sledovaný díl je stažený", "Dokončilo se jiné stahování", "Stahování se nezdařilo", "Automatické stahování potřebuje zásah", "Fronta stahování doběhla"].map((t, i) => row(t, "", tog(i !== 2))).join("") +
      (admin() ? `<h4 class="minor">Jen správce</h4>` +
        row("Fronta stahování se zastavila nebo znovu běží", "Hlásí se hned, i v tichých hodinách.", tog(true)) +
        row("Zdroj přihlášení byl automaticky zablokován", "", tog(true)) +
        row("Opakovaná neúspěšná přihlášení z jednoho zdroje", "", tog(true)) +
        row("Správce se přihlásil z nové adresy", "", tog(true)) +
        row("Bezpečnostní změny na účtech správců", "Odesílají se hned a nejdou vypnout.", tog(true, true)) +
        row("Včetně stahování ostatních účtů", "Ukáže názvy stahování ostatních účtů, nikdy jméno účtu.", tog(false)) : "")) +
      panel("Tiché hodiny", "Zprávy počkají do konce tichých hodin. Výjimky: zastavená fronta a bezpečnostní oznámení přijdou hned.",
        row("Tiché hodiny", "", tog(true)) + row("Od – do", "", `<div class="ctl"><div class="btns"><input type="text" value="22:00" class="time"><input type="text" value="07:00" class="time"></div></div>`)) +
      panel("Kam posílat", "Každý cíl má vlastní podrobnost.",
        `<h4 class="minor">Tento prohlížeč ${device}</h4>` +
        row("Upozornění v tomto prohlížeči", "Služba prohlížeče se dozví jen to, že se něco stalo, nikdy co.", btns(btn("Poslat zkoušku"), btn("Vypnout tady"))) +
        row("Podrobnost", "", seg(["S názvy", "Bez názvů"])) +
        `<h4 class="minor">ntfy</h4>` +
        row("Adresa", "https://ntfy.sh/vlyeyf…  Kdo adresu zná, může oznámení číst.", btns(btn("Kopírovat"), btn("Poslat zkoušku"))) +
        row("Podrobnost", "Pokud oznámení čte i dítě, zvolte „Bez názvů“.", seg(["S názvy", "Bez názvů"])) +
        row("Adresa", "", btns(btn("Nová adresa"), btn("Odebrat", "danger")))) +
      (admin() ? linkRow("Server ntfy a upozornění v prohlížeči pro všechny:", "services", "Služby a kanály oznámení") : "") },

  { id: "account", group: "me", icon: "user", title: "Účet", desc: "Profil, přihlášení, zabezpečení a zařízení.", summary: "NickRabit · 2FA zapnuto",
    body: () => (restricted() ? "" : panel("Profil", "",
      row("Profilový obrázek", "", btns(btn("Změnit obrázek"))) +
      row("PIN profilu", "Jen když účet smí přepínat profily nebo už PIN má.", btns(btn("Změnit PIN"), btn("Odebrat PIN", "danger"))))) +
      panel("Přihlášení", "Přihlášen jako NickRabit",
        (restricted() ? "" :
          row("Uživatelské jméno a heslo", "Změna vyžaduje stávající heslo; kód z ověřovací aplikace jen u účtu se zapnutým dvoufázovým přihlášením.", btns(btn("Změnit údaje"))) +
          row("Dvoufázové přihlášení", "Zapnuto od 29. 11. 2026 · zbývá 10 záchranných kódů · 1 ověřovací aplikace", btns(btn("Spravovat"))) +
          editorNote("zapnutí a povolené vypnutí, přidání a odebrání aplikace, nové záchranné kódy.") +
          row("Obnovovací klíč pro desktop", "Jen v aplikaci pro Mac a Windows. Obnoví přístup, když zapomenete heslo.", btns(btn("Vytvořit klíč")), "doplněno po kontrole: dnes v kartě Účet, v první verzi návrhu chybělo")) +
        row("Odhlásit se", restricted() ? "V omezeném režimu jen odhlášení z tohoto zařízení." : "", btns(btn("Odhlásit tady"), restricted() ? "" : btn("Odhlásit všude", "danger")), "", "", true)) +
      (restricted() ? "" : panel("Zařízení a aplikace", "",
        row("Spárovat zařízení", "Přihlásí televizi nebo telefon kódem, bez psaní hesla.", btns(btn("Spárovat")), "dříve: tlačítko u formuláře hesla") +
        row("Odkaz na TV addon", "Soukromý odkaz na místní knihovnu pro Stremio nebo Nuvio. Kdo odkaz získá, přehraje vše, co profil vidí.", btns(btn("Spravovat můj odkaz"))) +
        (admin() ? `<div class="note" style="display:block">Odkaz pro dětský účet vytváří správce v okně toho dítěte (Správa serveru → Uživatelé → test → TV addon), s jeho jménem v nadpisu. Dnes je to výběr „Profil knihovny“ přímo tady.</div>` : ""))) },

  // ---------- managed by an administrator ----------
  { id: "libraries", group: "server", icon: "lib", title: "Knihovny", desc: "Místní složky, mediální servery a skenování.", summary: "3 místní · 2 servery",
    body: () => panel("Místní knihovny", "Každá knihovna má jeden kořen, jeden typ a jedno prohledání.",
      (restricted() ? "" : `<div class="toolbar">${btn("Přidat knihovnu", "primary", "plus")}${btn("Načíst seznam znovu", "", "refresh")}</div>`) +
      `<div class="list">${[["downloads", "/downloads · Smíšená · 1 titul · 1.9 GB", true], ["TV test – filmy", "/downloads/tv-test-filmy · Filmy · 5 titulů · 4.8 GB"], ["TV test – seriály", "/downloads/tv-test-serialy · Seriály · 4 tituly · 11.5 GB"]].map(([name, meta, split]) => item({ grip: !restricted(), name, meta, side: restricted() ? "" : (split ? btn("Rozdělit…") : "") + btn("Upravit") })).join("")}</div>` +
      editorNote("složky a přístupy, výchozí cíl filmů a seriálů, viditelnost na Domově, v Pokračovat, Oblíbených a Hledání, metadata a plakáty, sken, změna kořene s přesunem nebo bez, odebrání. Nabídku „Rozdělit“ jde u smíšené knihovny skrýt.")) +
      (restricted() ? "" : panel("Mediální servery", "Jellyfin nebo Emby; vzdálený obsah je jen pro čtení.",
        `<div class="toolbar">${btn("Připojit server", "", "plus")}</div>` +
        `<div class="list">${item({ logo: "E", name: "Synology", meta: `Emby · <span class="badge green">dostupné</span> · 3 knihovny`, side: btn("Spravovat") })}${item({ logo: "J", name: "MacMini", meta: `Jellyfin · <span class="badge">nedostupné</span> · 2 knihovny`, side: btn("Spravovat") })}</div>` +
        editorNote("přejmenování, nové přihlášení, povolení místní sítě, vyhledání a připojení knihoven a u každé knihovny přístupy, zobrazení, místní cíle stahování a odebrání. Pořadí vzdálených knihoven se mění šipkami v seznamu knihoven serveru.") +
        `<div class="note">dříve: všechny vzdálené knihovny pod sebou (na testovacím serveru 2 159 px na mobilu)</div>`)) +
      panel("Skenování", "",
        row("Metadata u nakopírovaných titulů", "Titul nakopírovaný do složky dohledá sám, bez ručního skenu.", sel("Dohledávat automaticky")) +
        row("Skenovat i během stahování", "Na slabém stroji ho můžete při stahování pozastavit.", sel("Skenovat dál"))) },

  { id: "addons", group: "server", icon: "pkg", title: "Doplňky", desc: "Instalace, pořadí pro všechny, přístup a kam doplňky ukládají.", summary: "9 doplňků · obnova každých 24 h",
    body: () => (restricted() ? "" : panel("", "",
      `<div class="toolbar">${btn("Přidat doplněk", "primary", "plus")}${btn("Obnovit vše", "", "refresh")}<div class="search">${icon("search")}<input placeholder="Filtrovat podle názvu"></div></div>` +
      row("Automatické obnovování", "Jak často server znovu načte manifesty zapnutých doplňků.", sel("Každých 24 hodin"), "dříve: Nastavení → Služby → Doplňky (tlačítko „Obnovit“ bylo tady)")) +
      `<div class="note" style="margin:-6px 0 12px">dříve: formulář pro URL zabíral celou první obrazovku mobilu; nově dialog po „Přidat doplněk“</div>`) +
      panel("Zdroje streamů", "Pořadí platí pro všechny účty jako výchozí. Běžné účty si ho mohou změnit pro sebe.",
        `<div class="list">${[["OpenSubtitles v3", "zdroje · 1.0.0", "všechny účty"], ["Cineshare - Tišnov", "katalog i zdroje · 2 katalogy", "všechny účty"], ["CZ Dabing & Streaming", "katalog i zdroje · 27 katalogů", "všechny účty"], ["Sosáč", "katalog i zdroje · 2 katalogy", "1 účet + správci"], ["My Pleasure CZ", "katalog i zdroje · mimo hledání", "správci"]].map(([name, meta, who], i) => item({ grip: !restricted(), logo: name[0], name, meta: `${meta} · <span class="badge">přístup: ${who}</span>`, side: restricted() ? "" : `<div class="toggle on"></div><button class="btn" data-edit="${name}">Upravit</button>`, from: i === 3 ? "nové: počet účtů s přístupem (dnes jen v okně každého uživatele)" : "" })).join("")}</div>`) +
      panel("Jen katalogy", "Dodávají katalogy, popisy a plakáty.",
        `<div class="list">${item({ logo: "C", name: "Cinemeta", meta: `katalog · 8 katalogů · <span class="badge">${icon("lock")} povinný</span>`, side: restricted() ? "" : `<div class="toggle on locked" title="Povinný doplněk nejde vypnout"></div><button class="btn" data-edit="Cinemeta">Upravit</button>` })}</div>`) },

  { id: "rules", group: "server", icon: "filter", title: "Pravidla výběru zdroje", desc: "Předvolby, ze kterých si účty vybírají, a Real-Debrid.", summary: "4 předvolby · Real-Debrid připojen", hiddenRestricted: true,
    body: () => panel("Pravidla výběru zdroje", "Podle pravidel se vybírá zdroj pro přehrávání, ruční stahování i sledované pořady.",
      `<div class="list">${[["Vyvážené", "720p–2160p · upřednostnit můj jazyk · do ~4 GB na díl", false], ["Nejlepší kvalita", "1080p–2160p · upřednostnit můj jazyk", false], ["Menší soubory", "480p–720p · do ~1,5 GB na díl", false], ["Jen můj jazyk", "720p–1080p · jen můj jazyk", false], ["Rodinné", "vlastní · 720p–1080p · jen čeština", true]].map(([name, meta, custom]) => item({ name, meta, side: btn("Upravit") + btn("Duplikovat") + (custom ? btn("Smazat", "danger") : "") })).join("")}</div>` +
      `<div class="toolbar">${btn("Přidat pravidla", "", "plus")}</div>` +
      editorNote("rozsah a pořadí zdrojů (vlastní, nebo podle pořadí doplňků diváka), jazyky, titulky, kvalita, velikost a filtry videa; při souběžné změně jiným správcem se editor načte znovu.") +
      `<div class="note" style="margin-bottom:10px">dříve: Nastavení → Zdroje, pod osobními volbami; jinde se stejná věc jmenovala „Pravidla stahování“</div>`) +
      panel("Real-Debrid", "Zpřístupní torrentové zdroje přes účet Real-Debrid.",
        row("Token", `<span class="badge green">uložen</span> Nový token se před uložením ověří.`, btns(btn("Nahradit"), btn("Odebrat", "danger")), "dříve: Nastavení → Služby")) },

  { id: "downloads", group: "server", icon: "dl", title: "Stahování", desc: "Fronta, časové okno a rychlost pro celý server.", summary: "3 najednou · bez omezení",
    body: () => panel("Fronta", "",
      row("Souběžná stahování", "Kolik souborů se stahuje najednou dohromady.", sel("3")) +
      row("Souběžně z jednoho zdroje", "Většina poskytovatelů omezuje souběžná spojení.", sel("1")) +
      row("Segmentů na soubor", "Zdroje bez podpory rozsahů použijí jedno spojení.", sel("4"))) +
      panel("Kdy a jak rychle", "",
        row("Kdy stahovat", "Čas podle časového pásma serveru: Europe/Prague.", sel("Kdykoli")) +
        row("Omezení rychlosti", "Jeden limit pro všechna stahování. Přehrávání se neomezuje.", sel("Bez omezení"))) +
      `<div class="panel hint-panel">Stránka Stahování ukazuje stav okna a rychlosti; nově u nich bude odkaz „Změnit“ sem.</div>` },

  { id: "users", group: "server", icon: "users", title: "Uživatelé", desc: "Účty na serveru, jejich přístupy a omezení.", summary: "2 účty",
    body: () => panel("", "",
      (restricted() ? "" : `<div class="toolbar">${btn("Přidat účet", "primary", "plus")}</div>`) +
      `<div class="list">${item({ logo: "N", name: "NickRabit", meta: `<span class="badge">Správce</span><span class="badge">2FA</span> naposledy 5. 12. 2026`, side: restricted() ? "" : btn("Upravit") })}${item({ logo: "T", name: "test", meta: `<span class="badge">Dítě</span><span class="badge danger">přihlášení zablokováno</span> knihovny 7 · doplňky 7`, side: restricted() ? "" : btn("Odemknout") + btn("Upravit") })}</div>` +
      (restricted() ? "" : editorNote("role a stav, heslo a vynucení změny, délka relace, obrázek, přepínání profilů a PIN, dětský katalog a jeho Domov, stahování do knihovny i do zařízení, přístup ke knihovnám a doplňkům, reset 2FA, smazání; u dítěte nově i jeho odkaz na TV addon.") +
        `<div class="note">karty okna uživatele přejmenovat na „Účet · Přístup ke knihovnám · Přístup k doplňkům · Stahování“; Účet, Knihovny a Stahování se dnes jmenují stejně jako karty Nastavení</div>`)) +
      linkRow("Povinné dvoufázové přihlášení správců je nově v:", "security", "Zabezpečení a soukromí") },

  { id: "security", group: "server", icon: "shield", title: "Zabezpečení a soukromí", desc: "Přihlašování, blokované adresy a co prohlížeče načítají zvenku.", summary: "0 blokovaných · obrázky přes server",
    body: () => panel("Přihlašování", "",
      row("Vyžadovat dvoufázové přihlášení u správců", "Správci bez něj si ho nastaví při příštím přihlášení.", tog(false), "dříve: Nastavení → Účet → Uživatelé")) +
      (restricted() ? "" : panel("Blokované adresy", "Vaše adresa: 172.16.5.1",
        (state.prefill
          ? `<div class="block-form"><div class="row wide"><div><div class="t">Zablokovat adresu</div><div class="h">Předvyplněno ze Statistik. Důvod je povinný.</div></div></div>` +
            row("Adresa nebo rozsah", "", `<div class="ctl"><input type="text" value="${state.prefill}"></div>`) + row("Doba", "", sel("1 den")) +
            row("Důvod", "", `<div class="ctl"><input type="text" placeholder="Povinné" autofocus></div>`) + `<div class="toolbar">${btn("Zablokovat", "primary")}${btn("Zrušit", "", "", "data-unprefill")}</div></div>`
          : `<div class="collapsed"><span>Žádná adresa není blokovaná.</span>${btn("Zablokovat adresu", "", "plus")}</div>`) +
        `<div class="note" style="margin-bottom:10px">dříve: Statistiky → Zabezpečení přihlášení, pod výpisem pokusů. Zůstává: rozsah, doba, povinný důvod, zákaz bez známé vlastní adresy, odebrání a varování při překryvu.</div>`) +
      panel("Nikdy neblokovat", "Například vaše domácí síť. Omezení opakovaných pokusů platí dál.",
        `<div class="list">${["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "127.0.0.0/8"].map((r) => item({ name: r, meta: "výchozí", side: btn("Odebrat") })).join("")}</div><div class="collapsed"><span>… a 2 další</span>${btn("Přidat rozsah", "", "plus")}</div>`)) +
      panel("Soukromí", "",
        row("Obrázky stahovat přes server", "Po vypnutí prohlížeč načítá plakáty přímo od poskytovatele, který tak vidí adresu každého diváka.", sel("Přes server"), "dříve: Nastavení → Účet → Soukromí (platí pro celý server, ne pro účet)")) +
      (restricted() ? "" : linkRow("Pokusy o přihlášení a nejčastější zdroje neúspěchů:", "stats-login", "Statistiky")) },

  { id: "services", group: "server", icon: "plug", title: "Služby a kanály oznámení", desc: "Napojení na TMDB a doručování oznámení.", summary: "TMDB · ntfy.sh",
    body: () => panel("Metadata z TMDB", "Názvy, popisy a plakáty v jazyce rozhraní.",
      row("Klíč", `<span class="badge green">uložen</span>`, restricted() ? "" : btns(btn("Nahradit"), btn("Odebrat", "danger")))) +
      (restricted() ? "" : panel("Kanály oznámení", "Co komu posílat si nastavuje každý účet sám v Oznámeních.",
        row("Upozornění v prohlížeči", "Každý účet si je může zapnout ve svých prohlížečích.", tog(true)) +
        row("ntfy", "Použijte ntfy.sh nebo vlastní server.", tog(true)) +
        row("Adresa serveru", "Například https://ntfy.sh. Ukládá se samostatně.", `<div class="ctl"><div class="btns"><input type="text" value="https://ntfy.sh">${btn("Uložit")}</div></div>`) +
        row("Server je v mé domácí síti", "Povolí soukromou adresu jen pro tento server.", tog(false)) +
        row("Přístupový token", "Jen pokud server vyžaduje přihlášení. Uloží se k aktuální adrese serveru.", btns(btn("Uložit token"), btn("Odebrat", "danger"))))) },

  { id: "backup", group: "server", icon: "save", title: "Záloha", desc: "Nastavení serveru a vaše předvolby do souboru a zpět.", summary: "export / import", hiddenRestricted: true,
    body: () => panel("", "",
      `<p class="sub" style="margin-top:10px">Obsahuje nastavení serveru, doplňky a jejich pořadí, pravidla ukládání, pravidla výběru zdroje, odkazy na knihovny (jméno, typ, kořen) a mediální servery bez přihlášení, a vaše osobní předvolby. Neobsahuje soubory, další účty ani historii sledování.</p>` +
      `<p class="sub" style="color:var(--note)">Adresy doplňků a token Real-Debrid jsou v souboru čitelné. Zálohu uchovávejte jako heslo.</p>` +
      `<p class="sub">Po importu jsou mediální servery vypnuté: přihlaste se k nim znovu a nastavte přístupy ke knihovnám.</p>` +
      `<div class="toolbar">${btn("Exportovat", "", "dl")}${btn("Importovat")}</div>` +
      `<div class="note" style="margin-bottom:10px">dříve: Nastavení → Účet; text popisuje obsah dnešní zálohy místo čísla verze</div>`) },

  { id: "diagnostics", group: "server", icon: "pulse", title: "Diagnostika", desc: "Stav serveru, úložiště, mezipaměť a záznamy.", summary: "21 hlášení", hiddenRestricted: true,
    body: () => panel("Stav", "",
      row("Server", "verze 0.7.205 · běží 3 dny · převod videa: VideoToolbox", `<div class="ctl"><span class="badge green">v pořádku</span></div>`) +
      row("Úložiště", "Cesta v kontejneru <code>/downloads</code>. Skutečné umístění určuje DOWNLOAD_PATH v souboru .env.", `<div class="ctl"><span class="badge">412 GB volno</span></div>`, "dříve: Nastavení → Knihovny → Úložiště")) +
      panel("Mezipaměť a volání ven", "Technické počty pro ladění; řídí se zvoleným obdobím.",
        `<div class="periods small">${["24 hodin", "7 dní", "30 dní"].map((p) => `<span class="${p === "30 dní" ? "on" : ""}">${p}</span>`).join("")}</div>` +
        `<details><summary>Plakáty <small>vzdálené knihovny · místní knihovny · katalog · Domů</small></summary></details>` +
        `<details><summary>Volání na media server <small>5 397 za 30 dní, 14 druhů</small></summary></details>` +
        `<div class="note" style="margin-bottom:10px">dříve: Statistiky → Provoz, nad grafem</div>`) +
      panel("Hlášení a záznamy", "",
        row("Přehrávání, fronta, chyby úloh, poskytovatelé", "Rozbalitelné jako dnes.", btns(btn("Zobrazit"))) +
        row("Záznam serveru", "Filtry období, závažnosti a počtu řádků, zalamování.", btns(btn("Zobrazit"), btn("Kopírovat"), btn("Stáhnout"), btn("Vymazat", "danger"))) +
        row("Záznamy z aplikací", "Balíčky záznamů z klientů.", btns(btn("Zobrazit"))) +
        row("Úroveň záznamu", "", sel("Běžná"))) },
];

// ---------- routing ----------
const visibleSections = () => SECTIONS.filter((s) => (s.group === "me" || admin()) && !(restricted() && s.hiddenRestricted));
// Old view and tab names keep working: links, the empty-catalogue onboarding and a view restored after an update.
const LEGACY = { addons: "addons", libraries: "libraries", home: "home", playback: "playback", services: "services", account: "account" };
function readHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  for (const k of ["role", "mode", "device", "page", "section", "statsTab"]) if (p.get(k) !== null) state[k] = p.get(k);
  state.edit = p.get("edit") ?? "";
  state.prefill = p.get("prefill") ?? "";
  if (p.get("notes") === "1") document.getElementById("notes").checked = true;
  if (state.page === "addons") { state.page = "settings"; state.section = admin() ? "addons" : "sources"; }
  if (LEGACY[state.section] === undefined && !SECTIONS.some((s) => s.id === state.section)) state.section = "";
  normalise();
}
function normalise() {
  if (!admin()) { state.page = "settings"; state.edit = ""; }
  if (restricted()) state.edit = "";
  if (state.section && !visibleSections().some((s) => s.id === state.section)) state.section = "";
  if (!isMobile() && !state.section) state.section = visibleSections()[0].id;
  if (restricted() && state.statsTab === "login") state.statsTab = "traffic";
}
function hashFor() {
  const p = new URLSearchParams({ role: state.role, mode: state.mode, device: state.device, page: state.page, section: state.section, statsTab: state.statsTab });
  if (state.edit) p.set("edit", state.edit);
  if (state.prefill) p.set("prefill", state.prefill);
  if (document.getElementById("notes").checked) p.set("notes", "1");
  return "#" + p.toString();
}
// Opening a section is a history step, so the phone's back gesture returns to the list.
function navigate(push) {
  normalise();
  if (push) history.pushState(null, "", hashFor()); else history.replaceState(null, "", hashFor());
  render();
}
const realMobile = () => window.innerWidth < 700;
const isMobile = () => state.device === "mobile" || realMobile();

// ---------- rendering ----------
function sidebar() {
  const navs = [["home", "Domů"], ["grid", "Katalog"], ["lib", "Knihovna"], ["star", "Oblíbené"], ["list", "Seznamy"], ["play", "Pokračovat ve sledování"], ["bell", "Sledované"], ["dl", "Stahování"]];
  return `<aside class="sidebar">${navs.map(([i, l]) => `<button class="nav">${icon(i)}${l}</button>`).join("")}<div class="nav-sep"></div>` +
    `<button class="nav ${state.page === "settings" ? "active" : ""}" data-page="settings">${icon("gear")}Nastavení</button>` +
    (admin() ? `<button class="nav ${state.page === "stats" ? "active" : ""}" data-page="stats">${icon("chart")}Statistiky</button>` : "") +
    `<button class="nav removed" title="Doplňky jsou nově v Nastavení">${icon("pkg")}Doplňky</button></aside>`;
}

function idxButton(s, mobile) {
  return `<button class="idx ${s.group} ${!mobile && state.section === s.id ? "active" : ""}" data-section="${s.id}"><i class="ico">${icon(s.icon)}</i><span>${s.title}<small>${s.summary}</small></span>${mobile ? `<i class="chev">${icon("chev")}</i>` : ""}</button>`;
}

function settingsIndex(mobile) {
  const me = visibleSections().filter((s) => s.group === "me");
  const server = visibleSections().filter((s) => s.group === "server");
  const wrap = (items) => mobile ? `<div class="card">${items}</div>` : items;
  return `<div class="${mobile ? "mlist" : "index"}">` +
    `<label class="search">${icon("search")}<input id="settingsSearch" placeholder="Hledat v nastavení" autocomplete="off"></label>` +
    `<div id="searchResults" class="search-results" hidden></div><div id="idxGroups">` +
    (admin() ? `<div class="group-label">Moje předvolby</div>` : "") +
    wrap(me.map((s) => idxButton(s, mobile)).join("")) +
    (server.length ? `<div class="group-label">Správa serveru</div>` + wrap(server.map((s) => idxButton(s, mobile)).join("")) : "") +
    `</div><div class="index-foot"><span>Stremio Offline 0.7.205</span><a href="#">♥ Podpořit projekt na Ko-fi</a></div></div>`;
}

function sectionView(s) {
  const scope = s.group === "me"
    ? `<span class="scope me">Jen pro váš účet</span>`
    : `<span class="scope all">Spravuje správce</span>`;
  return `<div class="sec"><div class="sec-head ${s.group}"><i class="ico">${icon(s.icon)}</i><div><h2>${s.title}</h2><p>${s.desc}</p>${scope}</div></div>${s.body()}</div>`;
}

function settingsPage() {
  const mobile = isMobile();
  const current = visibleSections().find((s) => s.id === state.section);
  const heading = `<div class="heading"><small>Nastavení</small><h1>Nastavení</h1><p>Většina voleb se uloží hned po změně; formuláře s heslem nebo adresou mají vlastní tlačítko Uložit.</p></div>`;
  const banner = restricted() ? `<div class="restricted-banner">${icon("lock")} Omezený režim: jde měnit jen hledání, velikost rozhraní a odhlášení z tohoto zařízení.</div>` : "";
  if (mobile) {
    if (!current) return heading + banner + settingsIndex(true);
    return `<button class="back" data-back>${icon("back")}Nastavení</button>` + banner + sectionView(current);
  }
  return heading + banner + `<div class="settings">${settingsIndex(false)}<div>${sectionView(current ?? visibleSections()[0])}</div></div>`;
}

function statsPage() {
  const login = state.statsTab === "login";
  // The sign-in log keeps 90 days, so its period list stops there.
  const periods = login ? ["hodina", "24 hodin", "7 dní", "30 dní", "90 dní"] : ["hodina", "24 hodin", "7 dní", "30 dní", "90 dní", "rok"];
  const head = `<div class="heading"><small>Správa serveru</small><h1>Statistiky</h1><p>Co se na serveru děje teď a v čase. Jen ke čtení; nastavení je v Nastavení → Správa serveru.</p></div>` +
    `<div class="tabs"><span class="${login ? "" : "on"}" data-stats="traffic">Provoz</span>${restricted() ? "" : `<span class="${login ? "on" : ""}" data-stats="login">Přihlášení</span>`}</div>` +
    `<div class="periods">${periods.map((p) => `<span class="${p === "30 dní" ? "on" : ""}">${p}</span>`).join("")}</div>`;
  if (login) {
    const totals = [["Špatné heslo", 1], ["Špatný kód", 0], ["Omezeno", 0], ["Neznámá adresa", 0], ["Ověření vypršelo", 0], ["Vyžádán kód", 5], ["Přihlášeno", 4]];
    return head + `<div class="kpis seven">${totals.map(([k, v]) => `<div class="kpi"><small>${k}</small><b>${v}</b></div>`).join("")}</div>` +
      panel("Zdroje s nejvíce neúspěchy", "", `<div class="list">${item({ name: "172.16.5.1", meta: "1 neúspěch · naposledy 2. 12. 2026 18:19", side: btn("Zablokovat…", "", "", 'data-block="172.16.5.1"') })}${item({ name: "203.0.113.9", meta: `3 neúspěchy · <span class="badge danger">blokováno do 7. 12.</span>`, side: btn("Odblokovat") })}</div>`) +
      panel("Pokusy", "", `<div class="toolbar"><div class="ctl" style="min-width:180px"><select><option>Všechny výsledky</option></select></div>${btn("Obnovit", "", "refresh")}</div>` +
        `<div class="list">${[["Přihlášeno", "172.16.5.1 · NickRabit · Chrome · macOS", "5. 12. 17:33"], ["Vyžádán kód", "172.16.5.1 · zadáno NickRabit · Chrome · macOS", "5. 12. 17:33"], ["Přihlášeno", "172.16.5.1 · NickRabit · Android TV · nové zařízení", "5. 12. 9:52"]].map(([a, b, c]) => item({ name: a, meta: `${b} · ${c}` })).join("")}</div><div class="toolbar">${btn("Novější")}${btn("Starší")}</div>`) +
      `<div class="panel hint-panel">„Zablokovat…“ otevře Nastavení → Zabezpečení a soukromí s předvyplněnou adresou; blokované adresy a výjimky se spravují tam.<div class="note">dříve: formulář i seznam tady, pod výpisem pokusů</div></div>`;
  }
  const bars = [8, 22, 5, 40, 12, 0, 30, 55, 18, 9, 61, 25, 14, 33, 47, 6, 20, 70, 11, 38, 27, 15, 52, 44, 9, 36, 19, 58, 23, 31];
  const bd = (title, rows) => panel(title, "", rows.map(([n, v, p]) => `<div class="bd-row"><div><span>${n}</span><b>${v}</b></div><div class="bar"><i style="width:${p}%"></i></div></div>`).join("") + `<div class="link-row">${btn("Zobrazit všechny", "link")}</div>`);
  return head + panel("Právě běží", "", item({ logo: "▶", name: "Alita: Bojový Anděl", meta: "Webshare · přímé přehrávání · 1080p · 4.2 MB/s · 812 MB · 0:14 · <span class=\"badge green\">plynule</span>" })) +
    `<div class="kpis"><div class="kpi"><small>Za 30 dní</small><b>17.2 GB</b><span>dokončeno 44</span></div><div class="kpi"><small>Celkem</small><b>279.8 GB</b><span>dokončeno 622 · od 9. 10. 2026</span></div></div>` +
    `<div class="note" style="margin:-6px 0 12px">dříve: pět karet (hodina/24 h/7 dní/30 dní/celkem), které se neřídily zvoleným obdobím; „Aktivní účty“ z první verze vypuštěny – taková míra se neměří</div>` +
    panel("Provoz za zvolené období", "Klepnutím na řádek v rozpadu níže ho přidáte do grafu jako čáru.", `<div class="chart">${bars.map((b) => `<i style="height:${b + 4}%"></i>`).join("")}</div><div class="axis"><span>7. 11.</span><span>19. 11.</span><span>30. 11.</span><span>6. 12.</span></div><div class="legend-row"><span class="badge">Celkem</span>${btn("Zrušit výběr", "link")}</div>`) +
    `<div class="note" style="margin:-6px 0 12px">dříve: graf pod plakáty a voláním na media server (ty jsou nově v Diagnostice)</div>` +
    `<div class="cols">${bd("Podle poskytovatele", [["Webshare", "11.4 GB", 66], ["Synology", "4.1 GB", 24], ["Real-Debrid", "1.7 GB", 10]])}${bd("Podle doplňku", [["Cineshare - Tišnov", "9.8 GB", 57], ["CZ Dabing & Streaming", "5.2 GB", 30], ["Sosáč", "2.2 GB", 13]])}${bd("Podle druhu provozu", [["Přehrávání", "12.9 GB", 75], ["Stažení do knihovny", "3.6 GB", 21], ["Do zařízení", "0.7 GB", 4]])}</div>` +
    panel("Poslední aktivity", "", `<div class="toolbar"><div class="ctl" style="min-width:160px"><select><option>Všechny aktivity</option></select></div><div class="ctl" style="min-width:160px"><select><option>Všichni uživatelé</option></select></div>${btn("Obnovit", "", "refresh")}</div>` +
      `<div class="list">${[["Alita.Battle.Angel.2019.1080p.mkv", "Spuštěné přehrávání · NickRabit · 6. 12. 10:47"], ["Primetime (2026).mp4", "Staženo do knihovny · NickRabit · 30. 11. 17:00 · 811 MB"]].map(([n, m]) => item({ name: n, meta: m })).join("")}</div><div class="toolbar">${btn("Novější")}${btn("Starší")}</div>`);
}

function addonDialog() {
  if (!state.edit || !admin() || restricted()) return "";
  const essential = state.edit === "Cinemeta";
  const d = (title, hint, body, open = false) => `<details ${open ? "open" : ""}><summary>${title}<small>${hint}</small></summary>${body}</details>`;
  return `<div class="scrim" data-scrim><div class="dialog" role="dialog" aria-modal="true" aria-labelledby="dlgTitle"><header><span class="logo">${state.edit[0]}</span><h2 id="dlgTitle">${state.edit}</h2><button class="btn" data-close aria-label="Zavřít">${icon("x")}</button></header><div class="dbody">` +
    d("Adresa a role", essential ? "katalog · povinný" : "katalog i zdroje",
      row("URL manifestu", "Může obsahovat token, zacházejte s ní jako s heslem.", `<div class="ctl"><input type="text" value="https://wshare5.streamstr…/manifest.json"></div>`) +
      row("Úloha", essential ? "Povinný doplněk nemůže být jen zdrojem." : "", seg(essential ? ["Automaticky", "Katalog"] : ["Automaticky", "Katalog", "Zdroje"])) +
      `<div class="link-row"><a href="#">${icon("ext")} Nastavit u poskytovatele</a> (jen u doplňků, které to umí)</div>`, true) +
    d("Účast v aplikaci", "hledání, Pokračovat, Domov",
      row("Zahrnout do společného hledání", "", tog(true)) + row("Zobrazovat v Pokračovat ve sledování", "", tog(true)) +
      row("Výchozí řady Domova pro účty s přístupem", "Platí pro Domovy, které si účet sám neupravil. Každý si může katalog přidat i odebrat ve své Domovské obrazovce.", tog(true)) +
      row("Které katalogy", "2 ze 2: Webshare vyhledávání (film, seriál)", btns(btn("Vybrat vše"), btn("Zrušit výběr"), btn("Vybrat…"))) +
      `<div class="note">dříve: „Katalogové feedy na domovské stránce“ – vypadalo jako druhé místo pro vlastní Domov</div>`) +
    (essential ? "" : d("Kam ukládat soubory", "Filmy → TV test – filmy",
      `<h4 class="minor">Filmy</h4>` + row("Knihovna", "", sel("TV test – filmy")) + row("Podsložka", "", `<div class="ctl"><input type="text" value="Cineshare"></div>`) + row("Struktura", "", seg(["Složka pro titul", "Vše v jedné"])) +
      `<p class="path">Příklad: /downloads/tv-test-filmy/Cineshare/Alita (2019)/Alita (2019).mkv</p>` +
      `<h4 class="minor">Seriály</h4>` + row("Knihovna", "", sel("TV test – seriály")) + row("Podsložka", "", `<div class="ctl"><input type="text" value=""></div>`) + row("Struktura", "", seg(["Řady ve složkách", "Vše v jedné"])) +
      `<p class="path">Příklad: /downloads/tv-test-serialy/The Mentalist/Řada 1/The Mentalist S01E02.mkv</p>`)) +
    d("Přístup", essential ? "všechny účty" : "všechny účty",
      `<div class="h" style="margin:4px 0 8px">Správci vidí každý doplněk vždy. Ostatním účtům se přístup zapíná jednotlivě – stejný seznam jako v okně uživatele.</div>` +
      row("test (dítě)", "", tog(true)) + `<div class="note">nové: dnes se nastavuje jen v okně každého uživatele</div>`) +
    d("Další akce", "", `<div class="toolbar">${btn("Obnovit manifest", "", "refresh")}${btn("Kopírovat URL")}${btn("Exportovat JSON")}${essential ? "" : btn("Odebrat doplněk", "danger")}</div>`) +
    `<div class="note">klepnutí mimo okno ani Esc nezahodí neuložené změny (zeptá se); okno používá společný dialog s hlídáním klávesnice na telefonu</div>` +
    `</div><footer><span></span><div class="btns"><button class="btn" data-close>Zrušit</button>${btn("Uložit změny", "primary")}</div></footer></div></div>`;
}

let listScroll = 0;
function render() {
  const mobile = isMobile();
  document.body.classList.toggle("real-mobile", realMobile());
  document.querySelectorAll(".seg").forEach((g) => g.querySelectorAll("button").forEach((b) => b.classList.toggle("on", state[g.dataset.key] === b.dataset.v)));
  const page = state.page === "stats" && admin() ? statsPage() : settingsPage();
  const sheet = state.sheet ? `<div class="more-sheet">${[["star", "Oblíbené"], ["list", "Seznamy"], ["play", "Pokračovat ve sledování"], ["bell", "Sledované"]].map(([i, l]) => `<button class="nav">${icon(i)}${l}</button>`).join("")}<div class="nav-sep"></div><button class="nav" data-page="settings">${icon("gear")}Nastavení</button>${admin() ? `<button class="nav" data-page="stats">${icon("chart")}Statistiky</button>` : ""}</div>` : "";
  const bottom = `<nav class="bottom">${[["home", "Domů"], ["grid", "Katalog"], ["lib", "Knihovna"], ["dl", "Stahování"]].map(([i, l]) => `<button>${icon(i)}${l}</button>`).join("")}<button class="active" data-more>${icon("more")}Více</button></nav>`;
  document.getElementById("stage").innerHTML =
    `<div class="app ${mobile ? "m" : ""} ${restricted() ? "restricted" : ""} ${document.getElementById("notes").checked ? "show-notes" : ""}">` +
    `<header class="topbar"><div class="brand"><span class="brand-mark">${icon("play")}</span>${mobile ? "" : "<b>Stremio <span>Offline</span></b>"}</div><div class="top-right">${mobile ? "" : "Server online"}<button class="avatar" data-section="account" title="Účet – otevře Nastavení → Účet">N</button></div></header>` +
    `<div class="body">${mobile ? "" : sidebar()}<main>${page}</main></div>${mobile ? bottom + sheet : ""}${addonDialog()}</div>`;
  // The phone scrolls the body, the desktop scrolls main; a section starts at its top,
  // and going back to the list returns to where it was, with focus on the row left from.
  const scroller = mobile ? document.querySelector(".body") : document.querySelector("main");
  if (mobile && !state.section && state.page === "settings") {
    scroller.scrollTop = listScroll;
    document.querySelector(`[data-section="${lastSection}"]`)?.focus({ preventScroll: true });
  } else scroller.scrollTop = 0;
  bindSearch();
}
let lastSection = "";

// ---------- search in settings ----------
// Indexes the visible text of every section the viewer can open, so "Real-Debrid" finds Pravidla výběru zdroje.
function searchIndex() {
  const out = [];
  for (const s of visibleSections()) {
    const doc = new DOMParser().parseFromString(`<div>${s.body()}</div>`, "text/html");
    out.push({ s, label: s.title, target: "" });
    doc.querySelectorAll(".row .t, .item .main b, .panel > h3, h4.minor").forEach((el) => {
      const label = el.textContent.trim();
      if (label && !out.some((o) => o.s === s && o.label === label)) out.push({ s, label, target: label });
    });
  }
  return out;
}
function bindSearch() {
  const input = document.getElementById("settingsSearch");
  if (!input) return;
  input.addEventListener("input", () => {
    const q = input.value.trim().toLocaleLowerCase("cs");
    const results = document.getElementById("searchResults");
    document.getElementById("idxGroups").hidden = Boolean(q);
    results.hidden = !q;
    if (!q) return;
    const hits = searchIndex().filter((o) => o.label.toLocaleLowerCase("cs").includes(q) || o.s.title.toLocaleLowerCase("cs").includes(q) && !o.target).slice(0, 12);
    results.innerHTML = hits.length
      ? hits.map((o) => `<button class="idx ${o.s.group}" data-section="${o.s.id}" data-target="${o.target}"><i class="ico">${icon(o.s.icon)}</i><span>${o.label}<small>${o.target ? o.s.title : (o.s.group === "me" ? "Moje předvolby" : "Správa serveru")}</small></span></button>`).join("")
      : `<p class="sub" style="padding:8px 10px">Nic nenalezeno.</p>`;
  });
}
function reveal(label) {
  if (!label) return;
  const el = [...document.querySelectorAll(".row .t, .item .main b, .panel > h3, h4.minor")].find((e) => e.textContent.trim() === label);
  const box = el?.closest(".row, .item, .panel");
  if (!box) return;
  box.scrollIntoView({ block: "center" });
  box.classList.add("flash");
}

// ---------- events ----------
document.addEventListener("click", (event) => {
  const el = event.target.closest("[data-v],[data-page],[data-section],[data-go],[data-more],[data-edit],[data-close],[data-stats],[data-back],[data-hdr],[data-block],[data-unprefill],[data-scrim]");
  if (!el) { if (state.sheet) { state.sheet = false; render(); } return; }
  // A tap on the dimmed backdrop does not discard the editor.
  if ("scrim" in el.dataset) { if (event.target === el) document.querySelector(".dialog")?.classList.add("shake"); return; }
  event.preventDefault();
  const seg = el.closest(".seg");
  if (seg && el.dataset.v) { state[seg.dataset.key] = el.dataset.v; if (seg.dataset.key === "device") state.section = state.device === "mobile" ? "" : state.section; state.sheet = false; return navigate(false); }
  if (el.dataset.page) { state.page = el.dataset.page; state.sheet = false; if (isMobile() && el.dataset.page === "settings") state.section = ""; return navigate(true); }
  if ("back" in el.dataset) { history.back(); return; }
  if ("section" in el.dataset) {
    if (isMobile() && !state.section) { listScroll = document.querySelector(".body").scrollTop; }
    state.page = "settings"; state.section = el.dataset.section; lastSection = el.dataset.section; state.sheet = false; state.prefill = "";
    navigate(true);
    reveal(el.dataset.target);
    return;
  }
  if (el.dataset.go) {
    if (el.dataset.go === "stats-login") { state.page = "stats"; state.statsTab = "login"; }
    else { state.page = "settings"; state.section = el.dataset.go; }
    return navigate(true);
  }
  if (el.dataset.block) { state.page = "settings"; state.section = "security"; state.prefill = el.dataset.block; return navigate(true); }
  if ("unprefill" in el.dataset) { state.prefill = ""; return navigate(false); }
  if ("more" in el.dataset) { state.sheet = !state.sheet; return render(); }
  if (el.dataset.edit) { state.edit = el.dataset.edit; return navigate(true); }
  if ("close" in el.dataset) { state.edit = ""; return navigate(false); }
  if (el.dataset.stats) { state.statsTab = el.dataset.stats; return navigate(false); }
  if (el.dataset.hdr) { state.hdr = el.dataset.hdr === "1"; return render(); }
});
document.getElementById("notes").addEventListener("change", () => navigate(false));
window.addEventListener("resize", render);
window.addEventListener("popstate", () => { readHash(); render(); });
window.addEventListener("hashchange", () => { readHash(); render(); });
readHash();
history.replaceState(null, "", hashFor());
render();
