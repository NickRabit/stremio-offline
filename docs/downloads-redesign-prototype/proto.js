const S = {
  device: "desktop", role: "admin", scenario: "normal",
  selected: new Set(), offPage: 0, allQueued: false, except: new Set(), selecting: false,
  expanded: new Set(["d1"]), menu: null, collapsed: new Set(["completed"]),
  filtersOpen: false, query: "", seriesChip: false, dialog: null, opener: null, toast: null,
};

/* Base queue. Scenarios derive their own copy in jobsFor(). */
const BASE = [
  { id: "a1", sec: "attention", title: "Flow", year: 2024, lib: "Filmy", src: "MediaFusion", st: "failed", label: "Chyba", err: "Zdroj přestal odpovídat po 3 pokusech", got: 0.4, total: 4.2 },
  { id: "a2", sec: "attention", title: "Interstellar", year: 2014, lib: "Filmy 4K", src: "Torrentio", owner: "tereza", st: "paused", reason: "permission", label: "Bez oprávnění", err: "Účet nemá právo stahovat do knihovny Filmy 4K", got: 0, total: 31.0 },
  { id: "d1", sec: "active", title: "Dune: Part Two", year: 2024, lib: "Filmy", src: "Torrentio · Real-Debrid", st: "downloading", label: "Stahuje se", got: 6.2, total: 14.8, speed: "39,8 MB/s", eta: "4 min", seg: 4, audio: "čeština · titulky čeština · 3 zdroje prověřeny" },
  { id: "d2", sec: "active", title: "Severance", ep: "S02E07", epName: "Chikhai Bardo", follow: true, lib: "Seriály", src: "Jellyfin", st: "downloading", label: "Stahuje se", got: 1.1, total: 3.4, speed: "12,6 MB/s", eta: "4 min" },
  { id: "d3", sec: "active", title: "The Brutalist", year: 2024, lib: "Filmy", src: "Comet", owner: "tereza", st: "checking", label: "Kontrola zdrojů", note: "Ověřuje se zvuková stopa" },
  { id: "q1", sec: "queued", pos: 1, title: "Anora", year: 2024, lib: "Filmy", src: "Torrentio · Real-Debrid", st: "waiting", label: "Čeká na Real-Debrid", debrid: 42 },
  { id: "q2", sec: "queued", pos: 2, title: "Severance", ep: "S02E08", epName: "Sweet Vitriol", follow: true, lib: "Seriály", st: "queued", label: "Ve frontě", lazy: true },
  { id: "q3", sec: "queued", pos: 3, title: "Wicked", year: 2024, lib: "Filmy", src: "Torrentio", st: "queued", label: "Ve frontě", total: 16.4 },
  { id: "q4", sec: "queued", pos: 4, title: "Nosferatu", year: 2024, lib: "Filmy", src: "Torrentio", owner: "tereza", st: "queued", label: "Ve frontě", total: 12.3 },
  { id: "q5", sec: "queued", pos: 5, title: "Severance", ep: "S02E09", epName: "The After Hours", lib: "Seriály", st: "queued", label: "Ve frontě", lazy: true },
  { id: "q6", sec: "queued", pos: 6, title: "Severance", ep: "S02E10", epName: "Cold Harbor", lib: "Seriály", st: "queued", label: "Ve frontě", lazy: true },
  { id: "p1", sec: "paused", title: "Conclave", year: 2024, lib: "Filmy", src: "Torrentio", st: "paused", reason: "user", label: "Pozastaveno", why: "Pozastaveno ručně", got: 2.3, total: 9.1 },
  { id: "p2", sec: "paused", title: "Gladiator II", year: 2024, lib: "Filmy (NAS)", src: "Comet", st: "paused", reason: "library", label: "Knihovna nedostupná", auto: true, why: "Pokračuje samo, až bude knihovna dostupná", got: 5.0, total: 18.7 },
  { id: "c1", sec: "completed", title: "The Penguin", ep: "S01E08", epName: "A Great or Little Thing", lib: "Seriály", src: "Torrentio", st: "completed", label: "Hotovo", total: 2.9, done: "dnes 06:12" },
  { id: "c2", sec: "completed", title: "Shōgun", ep: "S01E10", epName: "A Dream of a Dream", lib: "Seriály", src: "Torrentio", st: "completed", label: "Hotovo", total: 3.6, done: "dnes 05:40" },
  { id: "c3", sec: "completed", title: "Andor", ep: "S02E03", epName: "Harvest", lib: "Seriály", src: "Jellyfin", owner: "tereza", st: "completed", label: "Hotovo", total: 2.2, done: "včera 23:15" },
];
const DEVICE = [{ id: "x1", name: "Anora (2024).mkv", target: "do tohoto prohlížeče", src: "z knihovny", got: 1.2, total: 3.1, speed: "18,2 MB/s" }];
const QUEUED_TOTAL = { admin: 486, user: 312 };
const COMPLETED_TOTAL = { admin: 26, user: 19 };
const SECTIONS = [
  { key: "attention", name: "Vyžaduje pozornost", color: "var(--red)" },
  { key: "active", name: "Aktivní", color: "var(--green)" },
  { key: "queued", name: "Ve frontě", color: "var(--muted)" },
  { key: "paused", name: "Pozastaveno", color: "var(--yellow)" },
  { key: "completed", name: "Dokončeno", color: "var(--green)" },
];

function jobsFor(scenario) {
  const jobs = BASE.map((j) => ({ ...j }));
  if (scenario === "window") {
    for (const j of jobs) {
      if (j.sec !== "active") continue;
      Object.assign(j, { sec: "paused", st: "paused", reason: "schedule", label: "Mimo okno", auto: true, why: "Pokračuje v 01:00", speed: null, eta: null, got: j.got ?? 0, total: j.total ?? 22 });
    }
    jobs.filter((j) => j.sec === "queued" && j.st === "queued").forEach((j) => Object.assign(j, { st: "schedule", label: "Čeká na okno" }));
  }
  if (scenario === "halt") {
    for (const j of jobs) {
      if (j.sec !== "active") continue;
      Object.assign(j, { sec: "paused", st: "paused", reason: "storage", label: "Plný disk", auto: true, why: "Pokračuje samo, až bude místo", speed: null, eta: null, got: j.got ?? 0, total: j.total ?? 22 });
    }
  }
  return jobs;
}

const cz = (n, one, few, many) => n === 1 ? one : n >= 2 && n <= 4 ? few : many;
const gb = (v) => v == null ? "?" : v < 1 ? `${Math.round(v * 1024)} MB` : `${v.toFixed(1).replace(".", ",")} GB`;
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const admin = () => S.role === "admin";
const name = (j) => `${j.title}${j.ep ? ` ${j.ep}` : j.year ? ` (${j.year})` : ""}`;
const running = (j) => j.st === "downloading" || j.st === "checking";
const allJobs = () => jobsFor(S.scenario).filter((j) => admin() || !j.owner);
const visibleJobs = () => allJobs().filter((j) => (!S.query || `${name(j)} ${j.lib}`.toLowerCase().includes(S.query.toLowerCase())) && (!S.seriesChip || j.title === "Severance"));
const total = (sec, shown) => S.query || S.seriesChip ? shown : sec === "queued" ? QUEUED_TOTAL[S.role] : sec === "completed" ? COMPLETED_TOTAL[S.role] : shown;

/* Eligibility mirrors the server's per-state rules. Library and storage holds recover by themselves. */
const can = {
  now: (j) => j.st === "schedule" || (j.st === "paused" && j.reason === "schedule"),
  pause: (j) => ["queued", "waiting", "schedule", "downloading", "checking"].includes(j.st),
  resume: (j) => j.st === "paused" && (j.reason === "user" || j.reason === "permission"),
  retry: (j) => j.st === "failed",
  move: (j) => admin() && !running(j) && j.sec !== "completed",
};

/* Selection: stable ids; "all queued" is a snapshot of the account-scoped queue minus exceptions. */
const isSelected = (j) => S.allQueued && j.sec === "queued" ? !S.except.has(j.id) : S.selected.has(j.id);
function target() {
  const shown = allJobs().filter(isSelected);
  const shownQueued = allJobs().filter((j) => j.sec === "queued").length;
  const off = S.allQueued ? QUEUED_TOTAL[S.role] - shownQueued : S.offPage;
  return { shown, off };
}
function counts(t) {
  const c = (f, offEligible) => t.shown.filter(f).length + (offEligible ? t.off : 0);
  return { n: t.shown.length + t.off, pause: c(can.pause, true), resume: c(can.resume), retry: c(can.retry), move: admin() ? c(can.move, true) : 0 };
}

function subline(j) {
  if (j.err) return `<small class="err">${esc(j.err)}</small>`;
  const parts = [];
  if (j.ep) parts.push(`<span class="sub-ep">${j.ep} · </span>${esc(j.epName)}`);
  parts.push(esc(j.lib));
  if (j.sec === "completed") parts.push(`dokončeno ${j.done}`);
  else if (j.why) parts.push(esc(j.why));
  else if (j.src) parts.push(esc(j.src));
  if (admin() && j.owner) parts.push(`účet ${j.owner}`);
  return `<small>${parts.join(" · ")}</small>`;
}

const pct = (j) => j.total ? Math.round((j.got ?? 0) / j.total * 100) : 0;
function metric(j) {
  if (j.st === "waiting") return `<div class="metric"><span>Příprava na Real-Debrid · <b>${j.debrid} %</b></span><div class="bar warm"><i style="width:${j.debrid}%"></i></div></div>`;
  if (j.lazy && j.st !== "schedule") return `<div class="metric"><span>#${j.pos} · zdroj se vybere při spuštění</span></div>`;
  if (j.st === "schedule") return `<div class="metric"><span>#${j.pos} · začne v <b>01:00</b></span></div>`;
  if (j.st === "queued") return `<div class="metric"><span>#${j.pos} · <b>${gb(j.total)}</b></span></div>`;
  if (j.st === "checking") return `<div class="metric"><span>${esc(j.note)}</span></div>`;
  if (j.st === "completed") return `<div class="metric"><span><b>${gb(j.total)}</b></span></div>`;
  const cls = j.st === "downloading" ? "" : "idle";
  const isp = j.speed ? `<span class="isp"> · ${j.speed} · ${j.eta}</span>` : "";
  return `<div class="metric"><span><b>${gb(j.got)}</b> z ${gb(j.total)}<span class="pct"> · ${pct(j)} %</span>${isp}</span><div class="bar ${cls}"><i style="width:${pct(j)}%"></i></div></div>`;
}

function quickFor(j) {
  if (can.retry(j)) return "Zkusit znovu";
  if (j.reason === "permission") return "Obnovit";
  if (can.now(j)) return "Stáhnout hned";
  return null;
}

function mobileLine(j) {
  let text;
  if (j.st === "waiting") text = `příprava ${j.debrid} %`;
  else if (j.st === "schedule") text = `#${j.pos} · začne v 01:00`;
  else if (j.lazy) text = `#${j.pos} · zdroj se vybere při spuštění`;
  else if (j.st === "queued") text = `#${j.pos} · ${gb(j.total)}`;
  else if (j.st === "checking") text = esc(j.note);
  else if (j.st === "completed") text = `${gb(j.total)} · ${j.done}`;
  else if (j.why) text = `${pct(j)} % · ${esc(j.why)}`;
  else text = j.speed ? `${pct(j)} %` : `${pct(j)} % z ${gb(j.total)}`;
  const q = quickFor(j);
  const right = j.speed ? `<b class="sp">${j.speed} · ${j.eta}</b>` : q ? `<button class="btn small" data-act="toast" data-msg="${q}: ${esc(name(j))}">${q}</button>` : "";
  const showBar = j.st === "downloading" || j.st === "waiting";
  return `<div class="line"><span class="pill st-${j.auto ? "auto" : j.st}">${j.label}</span><span class="tx">${text}</span>${right}</div>${showBar ? `<div class="bar ${j.st === "waiting" ? "warm" : ""}"><i style="width:${j.st === "waiting" ? j.debrid : pct(j)}%"></i></div>` : ""}`;
}

function rowMenu(j) {
  const n = esc(name(j));
  const items = [];
  if (can.now(j)) items.push(`<button role="menuitem" data-act="toast" data-msg="${n} se začne stahovat hned">Stáhnout hned</button>`);
  if (can.pause(j)) items.push(`<button role="menuitem" data-act="toast" data-msg="Pozastaveno: ${n}">Pozastavit</button>`);
  if (can.resume(j)) items.push(`<button role="menuitem" data-act="toast" data-msg="Obnoveno: ${n}">Obnovit</button>`);
  if (can.retry(j)) items.push(`<button role="menuitem" data-act="toast" data-msg="Zařazeno znovu: ${n}">Zkusit znovu</button>`);
  if (j.sec === "completed") items.push(`<button role="menuitem" data-act="toast" data-msg="Otevírám v knihovně">Zobrazit v knihovně</button>`);
  if (can.move(j)) items.push(`<hr><button role="menuitem" data-act="toast" data-msg="Na začátek fronty: ${n}">Na začátek fronty</button><button role="menuitem" data-act="toast" data-msg="Na konec fronty: ${n}">Na konec fronty</button>`);
  items.push(`<hr><button role="menuitem" data-act="sel-one" data-id="${j.id}">Vybrat</button><button role="menuitem" class="danger" data-act="remove-one" data-id="${j.id}">${j.sec === "completed" ? "Odebrat z historie…" : "Odebrat z fronty…"}</button>`);
  return `<div class="menu" role="menu" aria-label="Akce: ${n}">${items.join("").replace(/^<hr>/, "")}</div>`;
}

function details(j) {
  const path = j.lazy ? "Určí se po výběru zdroje" : `/downloads/${j.lib}/${j.title}${j.ep ? `/${j.ep}` : ` (${j.year})`}.mkv`;
  return `<dl class="details">
    ${j.err ? `<div class="wide err"><dt>Důvod</dt><dd>${esc(j.err)}</dd></div>` : ""}
    <div class="wide"><dt>Cesta</dt><dd>${esc(path)}</dd></div>
    <div><dt>Zdroj</dt><dd>${esc(j.src ?? "vybere se při spuštění")}${j.seg ? ` · ${j.seg} spojení` : ""}</dd></div>
    <div><dt>Zvuk a titulky</dt><dd>${esc(j.audio ?? "—")}</dd></div>
    <div><dt>Přidáno</dt><dd>7. 12. 05:25</dd></div>
    <div><dt>Spuštěno / doba</dt><dd>${running(j) ? "7. 12. 09:41 · 9 min" : "—"}</dd></div>
  </dl>`;
}

function row(j) {
  const sel = isSelected(j);
  const open = S.expanded.has(j.id);
  const n = esc(name(j));
  const q = quickFor(j);
  const qb = q ? `<button class="btn small" data-act="toast" data-msg="${q}: ${n}">${q}</button>` : "";
  const status = q && j.sec === "attention" ? qb : `<span class="pill st-${j.auto ? "auto" : j.st}">${j.label}</span>`;
  const speed = j.speed ? `<b>${j.speed}</b>${j.eta}${j.seg ? ` · ×${j.seg}` : ""}` : j.sec !== "attention" ? qb : "";
  return `<div class="row ${sel ? "selected" : ""}" data-id="${j.id}">
    <div class="cell-check"><button class="check ${sel ? "on" : ""}" role="checkbox" aria-checked="${sel}" aria-label="Vybrat ${n}" data-act="toggle" data-id="${j.id}" data-focus="toggle-${j.id}"></button></div>
    <div class="title"><button class="disclose" aria-expanded="${open}" aria-label="Podrobnosti: ${n}" data-act="expand" data-id="${j.id}" data-focus="expand-${j.id}">›</button>
      <div class="title-text"><div class="t"><span class="nm">${esc(j.title)}${!j.ep && j.year ? ` (${j.year})` : ""}</span>${j.ep ? `<span class="ep">${j.ep}</span>` : ""}${j.follow ? `<span class="pill auto">Automaticky</span>` : ""}</div>${subline(j)}</div></div>
    <div class="cell-status">${status}</div>
    ${metric(j)}
    <div class="speed">${speed}</div>
    <div class="mobile-meta">${mobileLine(j)}</div>
    <div class="cell-menu"><button class="menu-btn" aria-haspopup="menu" aria-expanded="${S.menu === j.id}" aria-label="Akce: ${n}" data-act="menu" data-id="${j.id}" data-focus="menu-${j.id}">⋯</button>${S.menu === j.id ? rowMenu(j) : ""}</div>
    ${open ? details(j) : ""}
  </div>`;
}

function section(sec, jobs) {
  const items = jobs.filter((j) => j.sec === sec.key);
  if (!items.length) return "";
  const tot = total(sec.key, items.length);
  const collapsed = S.collapsed.has(sec.key);
  const allSel = items.every(isSelected);
  const someSel = items.some(isSelected);
  const head = [];
  const retry = items.filter(can.retry).length, resume = items.filter((j) => j.reason === "user").length;
  if (sec.key === "attention" && retry) head.push(`<button class="btn small" data-act="toast" data-msg="Znovu zařazeno: ${retry}">Zkusit znovu chybné (${retry})</button>`);
  if (sec.key === "active") head.push(`<span class="live">52,4 MB/s</span>`);
  if (sec.key === "paused" && resume) head.push(`<button class="btn small" data-act="toast" data-msg="Obnoveno: ${resume}">Obnovit ručně pozastavené (${resume})</button>`);
  if (sec.key === "completed" && admin()) head.push(`<button class="btn small danger" data-act="toast" data-msg="Historie vymazána, soubory zůstaly v knihovně">Vymazat historii</button>`);
  let banner = "";
  if (sec.key === "queued" && S.allQueued) {
    const n = QUEUED_TOTAL[S.role] - S.except.size;
    banner = `<div class="select-banner">Vybráno ${n} ${cz(n, "položka", "položky", "položek")} ve frontě${S.except.size ? ` (bez ${S.except.size} odznačených)` : ""}. <button class="link" data-act="clear">Zrušit výběr</button></div>`;
  } else if (sec.key === "queued" && allSel && tot > items.length) {
    banner = `<div class="select-banner">Vybráno ${items.length} ${cz(items.length, "položka", "položky", "položek")} na této stránce. <button class="link" data-act="all-queued">Vybrat všech ${tot} ve frontě</button></div>`;
  }
  const pager = tot > items.length && !collapsed ? `<div class="page-row">1–20 z ${tot}<button class="btn small" disabled>Předchozí</button><button class="btn small" data-act="toast" data-msg="Další stránka (výběr zůstává)">Další</button></div>` : "";
  const checkLabel = tot > items.length ? `Vybrat položky na této stránce: ${sec.name}` : `Vybrat vše: ${sec.name}`;
  return `<section class="section ${sec.key} ${collapsed ? "collapsed" : ""}" aria-label="${sec.name}">
    <div class="sec-head">
      <span class="select-all"><button class="check ${allSel ? "on" : someSel ? "mixed" : ""}" role="checkbox" aria-checked="${allSel ? "true" : someSel ? "mixed" : "false"}" aria-label="${checkLabel}" data-act="sec-all" data-sec="${sec.key}" data-focus="sec-${sec.key}"></button></span>
      ${sec.key === "completed" ? `<button class="sec-toggle" aria-expanded="${!collapsed}" data-act="collapse" data-sec="completed" data-focus="collapse"><h2><span class="dot" style="background:${sec.color}"></span>${sec.name}<span class="n">${tot}</span></h2><span style="color:var(--muted)">${collapsed ? "▸" : "▾"}</span></button>` : `<h2><span class="dot" style="background:${sec.color}"></span>${sec.name}<span class="n">${tot}</span></h2>`}
      <span class="spacer"></span>${head.join("")}
    </div>
    ${collapsed ? "" : banner + items.map(row).join("") + pager}
  </section>`;
}

function deviceSection() {
  if (S.scenario === "empty" || S.query || S.seriesChip) return "";
  return `<section class="section device" aria-label="Ukládání do zařízení">
    <div class="sec-head"><h2><span class="dot" style="background:var(--blue)"></span>Ukládání do zařízení<span class="n">${DEVICE.length}</span></h2><span class="spacer"></span></div>
    ${DEVICE.map((d) => `<div class="row">
      <div class="title"><div class="title-text" style="padding-left:6px"><div class="t"><span class="nm">${esc(d.name)}</span></div><small>${d.src} · ${d.target}${admin() ? " · účet ondra" : ""}</small></div></div>
      <div class="cell-status"><span class="pill st-downloading">Ukládá se</span></div>
      <div class="metric"><span><b>${gb(d.got)}</b> z ${gb(d.total)}<span class="isp"> · ${d.speed}</span></span><div class="bar"><i style="width:${Math.round(d.got / d.total * 100)}%"></i></div></div>
      <div class="speed"><b>${d.speed}</b></div>
      <div class="mobile-meta"><div class="line"><span class="pill st-downloading">Ukládá se</span><span class="tx">${gb(d.got)} z ${gb(d.total)}</span><b class="sp">${d.speed}</b></div><div class="bar"><i style="width:${Math.round(d.got / d.total * 100)}%"></i></div></div>
      <div class="cell-menu"><button class="stop-btn" aria-label="Zastavit ukládání: ${esc(d.name)}" data-act="toast" data-msg="Ukládání zastaveno">✕</button></div>
    </div>`).join("")}
  </section>`;
}

function selbar() {
  if (S.scenario === "empty") return "";
  const t = target(), c = counts(t);
  if (!c.n) return "";
  const b = (label, k) => `<button class="btn" ${k ? "" : "disabled"} data-act="toast" data-msg="${label}: ${k}">${label} <i>${k}</i></button>`;
  const primary = c.pause ? ["Pozastavit", c.pause] : c.resume ? ["Obnovit", c.resume] : c.retry ? ["Zkusit znovu", c.retry] : null;
  const sub = S.allQueued ? "včetně celé fronty" : t.off ? `${t.off} na jiné stránce` : "";
  return `<div class="selbar" role="region" aria-label="Hromadné akce">
    <div class="cnt">${c.n} ${cz(c.n, "vybraná", "vybrané", "vybraných")}${sub ? `<small>${sub}</small>` : ""}</div>
    <span class="full"><span class="sep"></span>${b("Pozastavit", c.pause)}${b("Obnovit", c.resume)}${b("Zkusit znovu", c.retry)}${admin() ? `${b("Na začátek", c.move)}${b("Na konec", c.move)}` : ""}<button class="btn danger" data-act="remove" data-focus="bar-remove">Odebrat… <i>${c.n}</i></button><span class="sep"></span></span>
    <span class="compact">${primary ? `<button class="btn" data-act="toast" data-msg="${primary[0]}: ${primary[1]}">${primary[0]} ${primary[1]}</button>` : `<button class="btn danger" data-act="remove" data-focus="bar-remove">Odebrat… ${c.n}</button>`}<button class="btn" data-act="more-sheet" data-focus="bar-more">Další…</button></span>
    <button class="btn ghost" data-act="clear" aria-label="Zrušit výběr">✕</button>
  </div>`;
}

function dialog() {
  const d = S.dialog;
  if (!d) return "";
  if (d.type === "sheet") {
    const c = counts(target());
    const item = (label, k) => `<button role="menuitem" ${k ? "" : "disabled"} data-act="toast" data-msg="${label}: ${k}">${label}<i>${k} z ${c.n}</i></button>`;
    return `<div class="scrim" data-act="close-dialog"><div class="dialog" role="dialog" aria-modal="true" aria-labelledby="dlg-t" data-stop>
      <header><h3 id="dlg-t">Akce pro ${c.n} ${cz(c.n, "vybranou položku", "vybrané položky", "vybraných položek")}</h3><button class="x" aria-label="Zavřít" data-act="close-dialog">✕</button></header>
      <div class="body-d"><div class="menu" role="menu">${item("Pozastavit", c.pause)}${item("Obnovit", c.resume)}${item("Zkusit znovu", c.retry)}${admin() ? `<hr>${item("Na začátek fronty", c.move)}${item("Na konec fronty", c.move)}` : ""}<hr><button role="menuitem" class="danger" data-act="remove" data-focus="bar-more">Odebrat…<i>${c.n}</i></button></div></div>
    </div></div>`;
  }
  const jobs = allJobs().filter((j) => d.ids.includes(j.id));
  const unfinishedShown = jobs.filter((j) => j.sec !== "completed");
  const unfinished = unfinishedShown.length + d.off;
  const done = jobs.length - unfinishedShown.length;
  const n = unfinished + done;
  const bytes = d.off ? null : unfinishedShown.reduce((s, j) => s + (j.got ?? 0), 0);
  const follows = unfinishedShown.filter((j) => j.follow).length;
  return `<div class="scrim" data-act="close-dialog"><div class="dialog" role="dialog" aria-modal="true" aria-labelledby="dlg-t" data-stop>
    <header><h3 id="dlg-t">Odebrat ${n} ${cz(n, "položku", "položky", "položek")}?</h3><button class="x" aria-label="Zavřít" data-act="close-dialog">✕</button></header>
    <div class="body-d"><ul>
      ${unfinished ? `<li><b>${unfinished} ${cz(unfinished, "nedokončená", "nedokončené", "nedokončených")}</b> ${cz(unfinished, "zmizí", "zmizí", "zmizí")} z fronty. Částečně stažená data se smažou${bytes ? ` (${gb(bytes)})` : ""}.</li>` : ""}
      ${done ? `<li><b>${done} ${cz(done, "dokončená", "dokončené", "dokončených")}</b> zmizí jen z historie. Soubory v knihovně zůstanou.</li>` : ""}
    </ul>${follows ? `<p>${follows} ${cz(follows, "díl sledovaného seriálu se zapíše", "díly sledovaného seriálu se zapíšou", "dílů sledovaného seriálu se zapíše")} jako přeskočené a znovu se nestáhnou.</p>` : ""}</div>
    <div class="act"><button class="btn" data-act="close-dialog">Zrušit</button><button class="btn primary" data-act="confirm-remove" data-msg="Odebráno: ${n}">Odebrat</button></div>
  </div></div>`;
}

function banners() {
  if (S.scenario === "halt") return `<div class="banner stop" role="status"><div class="grow"><b>Fronta stojí: na disku /downloads dochází místo</b>Volno 2,1 GB, potřeba alespoň 15 GB. Stahování pokračuje samo, jakmile se místo uvolní.</div></div>`;
  if (S.scenario === "window") return `<div class="banner info" role="status"><div class="grow"><b>Mimo okno stahování</b>Stahuje se jen 01:00–07:00 (čas serveru, Europe/Prague). Položku můžete pustit hned přes „Stáhnout hned“.</div></div>`;
  return "";
}

function page() {
  const jobs = visibleJobs();
  const empty = S.scenario === "empty";
  const attention = jobs.filter((j) => j.sec === "attention").length;
  const active = jobs.filter((j) => j.sec === "active").length;
  const summary = empty ? "" : `<div class="summary">${active ? `<span class="chip green lead"><b>52,4 MB/s</b> aktivní ${active}</span>` : ""}<span class="chip ${active ? "" : "lead"}"><b>${QUEUED_TOTAL[S.role]}</b> ve frontě</span>${attention ? `<span class="chip red"><b>${attention}</b> vyžaduje pozornost</span>` : ""}<span class="chip quiet">limit 400 Mbit/s</span></div>`;
  const head = `<div class="page-head"><div><small>STAHOVÁNÍ</small><h1>Fronta</h1></div>${summary}</div>`;
  const filtersActive = S.seriesChip ? 1 : 0;
  const toolbar = empty ? "" : `<div class="toolbar">
      <label class="search">⌕<input aria-label="Hledat ve frontě" placeholder="Hledat název, cestu nebo knihovnu" value="${esc(S.query)}" data-input="query" data-focus="query"></label>
      <button class="btn">Řadit: priorita ↑</button>
      <button class="btn" aria-expanded="${S.filtersOpen}" data-act="filters" data-focus="filters">Další filtry${filtersActive ? ` <span class="count">${filtersActive}</span>` : ""}</button>
      ${S.device === "mobile" ? `<button class="btn" aria-pressed="${S.selecting}" data-act="select-mode" data-focus="select-mode">${S.selecting ? "Hotovo" : "Vybrat"}</button>` : ""}
    </div>
    <div class="more-filters ${S.filtersOpen ? "open" : ""}">
      <label>Přesný stav<select><option>Všechny stavy</option><option>Ve frontě</option><option>Čeká na Real-Debrid</option><option>Čeká na okno</option><option>Pozastaveno</option><option>Chyba</option></select></label>
      <label>Seriál<select data-input="series"><option value="">Všechny tituly</option><option value="sev" ${S.seriesChip ? "selected" : ""}>Severance</option></select></label>
      <label>Datum<select><option>Přidáno</option><option>Spuštěno</option><option>Dokončeno</option></select></label>
      <label>Od – do<input type="text" placeholder="od – do"></label>
      ${admin() ? `<label>Účet<select><option>Všechny účty</option><option>ondra</option><option>tereza</option></select></label>` : ""}
      <label>Na stránku<select><option>20</option><option>50</option><option>100</option></select></label>
    </div>
    ${S.seriesChip ? `<div class="chips"><span class="chip filter">Seriál: Severance <button data-act="chip-off" aria-label="Zrušit filtr Seriál">✕</button></span></div>` : ""}`;
  const content = empty
    ? `<div class="empty"><div class="big">⤓</div><h3>Fronta je prázdná</h3><p>Film nebo díl přidáte z katalogu tlačítkem Do knihovny.</p><button class="btn">Otevřít katalog</button></div>`
    : jobs.length ? SECTIONS.map((s) => section(s, jobs)).join("") + deviceSection() : `<div class="empty"><h3>Nic neodpovídá filtru</h3><button class="btn" data-act="reset">Zrušit filtry</button></div>`;
  return head + banners() + toolbar + content;
}

function render() {
  const focusKey = document.activeElement?.dataset?.focus;
  const frame = document.getElementById("frame");
  frame.classList.toggle("mobile", S.device === "mobile");
  const app = document.getElementById("app");
  const scroll = app.querySelector(".main")?.scrollTop ?? 0;
  const nav = ["Domů", "Katalog", "Knihovna", "Oblíbené", "Seznamy", "Pokračovat", "Sledované", "Stahování", "Nastavení", "Statistiky"];
  const selecting = S.device === "desktop" || S.selecting;
  app.innerHTML = `
    <div class="topbar"><div class="brand"><div class="brand-mark"></div><div><small>HOME MEDIA LIBRARY</small><b>Stremio <span>Offline</span></b></div></div><div class="avatar">${admin() ? "O" : "T"}</div></div>
    <div class="body">
      <nav class="sidebar" aria-label="Hlavní menu">${nav.map((n) => `<div class="${n === "Stahování" ? "active" : ""}" title="${n}"><u></u><span>${n}</span>${n === "Stahování" ? "<i>9</i>" : ""}</div>`).join("")}</nav>
      <div class="content"><main class="main ${selecting ? "selecting" : ""}">${page()}</main>${selbar()}${S.toast ? `<div class="toast" role="status">${esc(S.toast)}</div>` : ""}</div>
    </div>
    <div class="bottomnav">${["Domů", "Katalog", "Knihovna", "Stahování", "Další"].map((n) => `<div class="${n === "Stahování" ? "active" : ""}"><b></b>${n}</div>`).join("")}</div>
    ${dialog()}`;
  app.querySelector(".main").scrollTop = scroll;
  document.querySelectorAll(".seg").forEach((g) => g.querySelectorAll("button").forEach((b) => b.classList.toggle("on", S[g.dataset.group] === b.dataset.value)));
  if (S.dialog) app.querySelector(".dialog .act button, .dialog .menu button:not(:disabled)")?.focus();
  else if (focusKey) app.querySelector(`[data-focus="${focusKey}"]`)?.focus();
}

let toastTimer;
function toast(msg) { S.toast = msg; S.menu = null; S.dialog = null; clearTimeout(toastTimer); toastTimer = setTimeout(() => { S.toast = null; render(); }, 2200); }
function clearSelection() { S.selected.clear(); S.offPage = 0; S.allQueued = false; S.except.clear(); }
function closeDialog() { const key = S.opener; S.dialog = null; render(); if (key) document.querySelector(`[data-focus="${key}"]`)?.focus(); }

function applyScenario() {
  clearSelection(); S.dialog = null; S.menu = null;
  S.selecting = S.scenario === "select";
  if (S.scenario === "select") { ["a1", "q1", "q2", "p1", "d2"].forEach((id) => S.selected.add(id)); S.offPage = 1; }
}

document.querySelector(".proto-switch").addEventListener("click", (e) => {
  const b = e.target.closest("button"); if (!b) return;
  const g = b.closest(".seg").dataset.group; S[g] = b.dataset.value;
  if (g === "scenario" || g === "role") applyScenario();
  if (g === "device") { S.selecting = S.scenario === "select"; if (S.device === "mobile") S.expanded.clear(); }
  render();
});

document.getElementById("app").addEventListener("click", (e) => {
  const el = e.target.closest("[data-act]");
  if (!el) { if (S.menu) { S.menu = null; render(); } return; }
  if (el.classList.contains("scrim") && e.target.closest("[data-stop]")) return;
  const id = el.dataset.id;
  switch (el.dataset.act) {
    case "toggle": {
      const j = allJobs().find((x) => x.id === id);
      if (S.allQueued && j.sec === "queued") S.except.has(id) ? S.except.delete(id) : S.except.add(id);
      else S.selected.has(id) ? S.selected.delete(id) : S.selected.add(id);
      break;
    }
    case "sel-one": S.selected.add(id); S.selecting = true; S.menu = null; break;
    case "expand": S.expanded.has(id) ? S.expanded.delete(id) : S.expanded.add(id); break;
    case "menu": S.menu = S.menu === id ? null : id; break;
    case "collapse": S.collapsed.has(el.dataset.sec) ? S.collapsed.delete(el.dataset.sec) : S.collapsed.add(el.dataset.sec); break;
    case "sec-all": {
      const items = visibleJobs().filter((j) => j.sec === el.dataset.sec);
      const all = items.every(isSelected);
      if (el.dataset.sec === "queued" && S.allQueued) { if (all) { S.allQueued = false; S.except.clear(); } else S.except.clear(); break; }
      items.forEach((j) => all ? S.selected.delete(j.id) : S.selected.add(j.id));
      break;
    }
    case "all-queued": S.allQueued = true; S.except.clear(); allJobs().filter((j) => j.sec === "queued").forEach((j) => S.selected.delete(j.id)); break;
    case "clear": clearSelection(); break;
    case "select-mode": S.selecting = !S.selecting; if (!S.selecting) clearSelection(); break;
    case "filters": S.filtersOpen = !S.filtersOpen; break;
    case "chip-off": case "reset": S.seriesChip = false; S.query = ""; clearSelection(); break;
    case "remove": {
      const t = target();
      S.opener = el.dataset.focus ?? "bar-remove";
      S.dialog = { type: "remove", ids: t.shown.map((j) => j.id), off: t.off, bulk: true }; S.menu = null; break;
    }
    case "remove-one": S.opener = `menu-${id}`; S.dialog = { type: "remove", ids: [id], off: 0, bulk: false }; S.menu = null; break;
    case "more-sheet": S.opener = "bar-more"; S.dialog = { type: "sheet" }; break;
    case "close-dialog": closeDialog(); return;
    case "confirm-remove": if (S.dialog.bulk) clearSelection(); else S.selected.delete(S.dialog.ids[0]); toast(el.dataset.msg); break;
    case "toast": toast(el.dataset.msg); break;
  }
  render();
});

document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (S.dialog) closeDialog();
  else if (S.menu) { const key = `menu-${S.menu}`; S.menu = null; render(); document.querySelector(`[data-focus="${key}"]`)?.focus(); }
});
document.getElementById("app").addEventListener("input", (e) => {
  if (e.target.dataset.input === "query") { S.query = e.target.value; const pos = e.target.selectionStart; clearSelection(); render(); const i = document.querySelector("[data-input=query]"); i.focus(); i.setSelectionRange(pos, pos); }
});
document.getElementById("app").addEventListener("change", (e) => {
  if (e.target.dataset.input === "series") { S.seriesChip = e.target.value === "sev"; clearSelection(); render(); }
});

const params = new URLSearchParams(location.search);
for (const k of ["device", "role", "scenario"]) if (params.get(k)) S[k] = params.get(k);
if (S.device === "mobile") S.expanded.clear();
applyScenario();
render();
