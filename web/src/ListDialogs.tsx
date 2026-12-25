import { useEffect, useRef, useState } from "react";
import { ExternalLink, Link2, Search, Upload, X } from "lucide-react";
import { api, describeError } from "./api";
import { useDialogFocus } from "./dialog-focus";
import { useDialogViewport } from "./dialog-viewport";
import { t, useI18n } from "./i18n";
import type { ListSummary } from "./types";

interface MdblistInfo {
  id: number;
  name: string;
  user: string;
  slug: string;
  items: number;
  mediatype?: "movie" | "show";
  url: string;
  description?: string;
}

export function ListEditDialog({ list, onClose, onSaved }: {
  list?: ListSummary;
  onClose: () => void;
  onSaved: (list: ListSummary) => void;
}) {
  useI18n();
  const overlay = useRef<HTMLDivElement>(null);
  useDialogViewport(overlay);
  const [name, setName] = useState(list?.name ?? "");
  const [description, setDescription] = useState(list?.description ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useDialogFocus(overlay, () => { if (!busy) onClose(); });

  const save = async () => {
    if (!name.trim() || busy) return;
    setBusy(true);
    setError("");
    try {
      const saved = list
        ? await api.updateList(list.id, { name: name.trim(), description: description.trim() || null })
        : await api.createList({ name: name.trim(), ...(description.trim() ? { description: description.trim() } : {}) });
      onSaved(saved);
    } catch (failure) {
      setError(describeError(failure));
    } finally {
      setBusy(false);
    }
  };

  return <div ref={overlay} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true"
    aria-label={(list ? t("lists.editTitle", { name: list.name }) : t("lists.new"))}
    onClick={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <form className="panel identify-card dialog-split list-edit-card"
      onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <div className="identify-head">
        <h2>{(list ? t("lists.editTitle", { name: list.name }) : t("lists.new"))}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} title={t("common.close")} disabled={busy} onClick={onClose}><X/></button>
      </div>
      <div className="dialog-body">
        <label className="user-edit-field"><span>{t("lists.name")}</span>
          <input value={name} maxLength={100} autoFocus aria-label={t("lists.name")} onChange={(event) => setName(event.target.value)}/>
        </label>
        <label className="user-edit-field"><span>{t("lists.description")}</span>
          <textarea value={description} maxLength={1000} aria-label={t("lists.description")} onChange={(event) => setDescription(event.target.value)}/>
        </label>
        {error && <p className="login-error" role="alert">{error}</p>}
      </div>
      <footer className="dialog-foot">
        <button type="button" disabled={busy} onClick={onClose}>{t("common.cancel")}</button>
        <button type="submit" className="primary" disabled={busy || !name.trim()}>{t(list ? "lists.save" : "lists.create")}</button>
      </footer>
    </form>
  </div>;
}

export function ListShareDialog({ list, onClose, onSaved }: {
  list: ListSummary;
  onClose: () => void;
  onSaved: (list: ListSummary) => void;
}) {
  useI18n();
  const overlay = useRef<HTMLDivElement>(null);
  useDialogViewport(overlay);
  const [targets, setTargets] = useState<Array<{ id: string; name: string }> | null>(null);
  const [chosen, setChosen] = useState<Set<string>>(() => new Set(list.shares?.map((share) => share.id) ?? []));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useDialogFocus(overlay, () => { if (!busy) onClose(); });

  useEffect(() => {
    let live = true;
    api.shareTargets()
      .then((accounts) => { if (live) setTargets(accounts); })
      .catch((failure) => { if (live) { setTargets([]); setError(describeError(failure)); } });
    return () => { live = false; };
  }, []);

  const save = async () => {
    setBusy(true);
    setError("");
    try {
      onSaved(await api.updateList(list.id, { shares: [...chosen] }));
    } catch (failure) {
      setError(describeError(failure));
    } finally {
      setBusy(false);
    }
  };

  const toggle = (id: string, checked: boolean) => setChosen((current) => {
    const next = new Set(current);
    if (checked) next.add(id); else next.delete(id);
    return next;
  });

  return <div ref={overlay} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true"
    aria-label={t("lists.shareTitle", { name: list.name })} onClick={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <div className="panel identify-card dialog-split list-share-card">
      <div className="identify-head">
        <h2>{t("lists.shareTitle", { name: list.name })}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} title={t("common.close")} disabled={busy} onClick={onClose}><X/></button>
      </div>
      <div className="dialog-body">
        {targets === null ? <p className="identify-hint">{t("common.loading")}</p>
          : targets.length === 0 ? <p className="identify-hint">{t("lists.shareNone")}</p>
          : <div className="check-list">{targets.map((target) =>
            <label key={target.id}>
              <input type="checkbox" checked={chosen.has(target.id)} disabled={busy}
                onChange={(event) => toggle(target.id, event.target.checked)}/>
              <span>{target.name}</span>
            </label>)}</div>}
        {error && <p className="login-error" role="alert">{error}</p>}
      </div>
      <footer className="dialog-foot">
        <p className="identify-hint">{t("lists.shareHint")}</p>
        <button type="button" disabled={busy} onClick={onClose}>{t("common.cancel")}</button>
        <button type="button" className="primary" disabled={busy || targets === null} onClick={() => void save()}>{t("lists.save")}</button>
      </footer>
    </div>
  </div>;
}

export function MdblistListDialog({ onClose, onCreated }: {
  onClose: () => void;
  onCreated: (list: ListSummary, fetched?: { skipped: number; truncated: boolean }) => void;
}) {
  useI18n();
  const overlay = useRef<HTMLDivElement>(null);
  useDialogViewport(overlay);
  const [address, setAddress] = useState("");
  const [query, setQuery] = useState("");
  const [lists, setLists] = useState<MdblistInfo[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  useDialogFocus(overlay, () => { if (!busy) onClose(); });

  const resolve = async () => {
    if (!address.trim() || busy) return;
    setBusy("resolve");
    setError("");
    try {
      setLists((await api.resolveMdblist(address.trim())).lists);
    } catch (failure) {
      setLists(null);
      setError(describeError(failure));
    } finally {
      setBusy(null);
    }
  };

  const search = async () => {
    if (!query.trim() || busy) return;
    setBusy("search");
    setError("");
    try {
      setLists((await api.searchMdblist(query.trim())).lists);
    } catch (failure) {
      setLists(null);
      setError(describeError(failure));
    } finally {
      setBusy(null);
    }
  };

  const add = async (info: MdblistInfo, mode: "link" | "copy") => {
    const key = `${info.id}:${mode}`;
    if (busy) return;
    setBusy(key);
    setError("");
    try {
      const created = await api.createList({
        source: { kind: "mdblist", id: info.id, mode },
      });
      onCreated(created, created.fetched);
    } catch (failure) {
      setError(describeError(failure));
    } finally {
      setBusy(null);
    }
  };

  return <div ref={overlay} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true"
    aria-label={t("lists.mdblist.title")}
    onClick={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <div className="panel identify-card dialog-split list-mdblist-card">
      <div className="identify-head">
        <h2>{t("lists.mdblist.title")}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} title={t("common.close")} disabled={Boolean(busy)} onClick={onClose}><X/></button>
      </div>
      <div className="dialog-body">
        <label className="user-edit-field"><span>{t("lists.mdblist.address")}</span>
          <span className="list-dialog-search">
            <input value={address} aria-label={t("lists.mdblist.address")} disabled={Boolean(busy)}
              onChange={(event) => setAddress(event.target.value)}
              onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); void resolve(); } }}/>
            <button type="button" disabled={Boolean(busy) || !address.trim()} onClick={() => void resolve()}><Link2/>{t("lists.mdblist.find")}</button>
          </span>
        </label>
        <label className="user-edit-field"><span>{t("lists.mdblist.search")}</span>
          <span className="list-dialog-search">
            <input value={query} aria-label={t("lists.mdblist.search")} disabled={Boolean(busy)}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); void search(); } }}/>
            <button type="button" disabled={Boolean(busy) || !query.trim()} onClick={() => void search()}><Search/>{t("lists.mdblist.find")}</button>
          </span>
        </label>
        <p className="identify-hint">{t("lists.mdblist.hint")}</p>
        {busy === "resolve" || busy === "search" ? <p className="identify-hint">{t("common.loading")}</p> : null}
        {lists?.length === 0 && <p className="identify-hint">{t("lists.mdblist.empty")}</p>}
        {lists && lists.length > 0 && <div className="list-mdblist-results">
          {lists.map((info) => <article key={info.id} className="list-mdblist-result">
            <div>
              <strong>{info.name}</strong>
              <small>{t("lists.mdblist.by", { user: info.user })} · {t("lists.mdblist.count", { count: info.items })}</small>
            </div>
            <span className="list-mdblist-kind">
              {info.mediatype === "show" ? t("lists.mdblist.kind.show") : t("lists.mdblist.kind.movie")}
            </span>
            <button type="button" title={t("lists.mdblist.linkHint")} disabled={Boolean(busy)} onClick={() => void add(info, "link")}>
              <Link2/>{t("lists.mdblist.link")}
            </button>
            <button type="button" title={t("lists.mdblist.copyHint")} disabled={Boolean(busy)} onClick={() => void add(info, "copy")}>
              {t("lists.mdblist.copy")}
            </button>
          </article>)}
        </div>}
        {error && <p className="login-error" role="alert">{error}</p>}
      </div>
      <footer className="dialog-foot">
        <a className="button" href="https://mdblist.com" target="_blank" rel="noreferrer"><ExternalLink/>mdblist.com</a>
        <button type="button" disabled={Boolean(busy)} onClick={onClose}>{t("common.close")}</button>
      </footer>
    </div>
  </div>;
}

export function ListImportDialog({ lists, tmdb = true, onClose, onCreated }: {
  lists: ListSummary[];
  /** Whether Letterboxd films can be matched; without TMDB only IMDb files import. */
  tmdb?: boolean;
  onClose: () => void;
  onCreated: (list: ListSummary) => void;
}) {
  useI18n();
  const overlay = useRef<HTMLDivElement>(null);
  useDialogViewport(overlay);
  const [text, setText] = useState("");
  const [name, setName] = useState("");
  const [target, setTarget] = useState("new");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<Awaited<ReturnType<typeof api.importList>> | null>(null);
  useDialogFocus(overlay, () => { if (!busy) onClose(); });
  const unlinked = lists.filter((list) => list.own && !list.source);
  const chosenFile = useRef<File | null>(null);

  const chooseFile = async (file: File | undefined) => {
    if (!file) return;
    chosenFile.current = file;
    setText("");
    const content = await file.text();
    if (chosenFile.current !== file) return;
    setText(content.trim() ? content : "");
    setResult(null);
    setError(content.trim() ? "" : t("err.listImportFormat"));
  };

  const run = async () => {
    if (!text || busy) return;
    setBusy(true);
    setError("");
    try {
      // Only a Letterboxd list export carries its own name; a watchlist or diary export does not.
      const letterboxd = /^\uFEFF?Letterboxd list export/.test(text);
      // A typed name always wins; the default name stands in only for a file that has none.
      const sentName = target !== "new" ? undefined
        : name.trim() ? name.trim()
          : letterboxd ? undefined : t("lists.import.defaultName");
      const imported = await api.importList({
        text,
        ...(sentName === undefined ? {} : { name: sentName }),
        ...(target === "new" ? {} : { listId: target }),
      });
      setResult(imported);
      onCreated(imported.list);
    } catch (failure) {
      setError(describeError(failure));
    } finally {
      setBusy(false);
    }
  };

  return <div ref={overlay} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true"
    aria-label={t("lists.import.title")}
    onClick={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <div className="panel identify-card dialog-split list-import-card">
      <div className="identify-head">
        <h2>{t("lists.import.title")}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} title={t("common.close")} disabled={busy} onClick={onClose}><X/></button>
      </div>
      <div className="dialog-body">
        <p className="identify-hint">{t("lists.import.hint")}</p>
        {!tmdb && <p className="identify-hint">{t("err.listImportNeedsTmdb")}</p>}
        <label className="user-edit-field"><span>{t("lists.import.file")}</span>
          <input type="file" accept=".csv,text/csv" aria-label={t("lists.import.file")} disabled={busy}
            onChange={(event) => void chooseFile(event.target.files?.[0])}/>
        </label>
        <label className="user-edit-field"><span>{t("lists.import.into")}</span>
          <select value={target} disabled={busy} onChange={(event) => setTarget(event.target.value)}>
            <option value="new">{t("lists.import.newList")}</option>
            {unlinked.map((list) => <option key={list.id} value={list.id}>{list.name}</option>)}
          </select>
        </label>
        {target === "new" && <label className="user-edit-field"><span>{t("lists.name")}</span>
          <input value={name} maxLength={100} disabled={busy} placeholder={t("lists.import.defaultName")}
            onChange={(event) => setName(event.target.value)}/>
        </label>}
        {result && <div className="list-import-result" role="status">
          <p>{t("lists.import.result", {
            added: result.added,
            duplicates: result.duplicates,
            skipped: result.skipped,
            unmatched: result.unmatchedCount,
          })}</p>
          {result.overLimit > 0 && <p>{t("lists.import.overLimit", { count: result.overLimit })}</p>}
          {result.unmatchedCount > 0 && <div>
            <strong>{t("lists.import.unmatched")}</strong>
            <ul>{result.unmatched.map((row, index) => <li key={`${row.name}:${row.year ?? ""}:${index}`}>{row.name}{row.year ? ` (${row.year})` : ""}</li>)}</ul>
          </div>}
        </div>}
        {error && <p className="login-error" role="alert">{error}</p>}
      </div>
      <footer className="dialog-foot">
        <button type="button" disabled={busy} onClick={onClose}>{t("common.close")}</button>
        <button type="button" className="primary" disabled={busy || !text || Boolean(result)} onClick={() => void run()}>
          <Upload/>{t("lists.import.run")}
        </button>
      </footer>
    </div>
  </div>;
}
