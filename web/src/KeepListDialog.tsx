import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ListFilter, Smartphone, Tv, X } from "lucide-react";
import { api, describeError } from "./api";
import { useDialogFocus } from "./dialog-focus";
import { useDialogViewport } from "./dialog-viewport";
import type { PocketList } from "./embedded";
import { t, useI18n } from "./i18n";
import { keepListInPocket, pocketListName, stopListInPocket, usePocketLists } from "./pocket";
import { AHEAD } from "./SeriesBulkDialog";
import { resolveSourceProfile, usableDeviceProfile } from "./SeriesDownloadDialog";
import { profileSummary, sourceProfileName } from "./source-profile-copy";
import type { ListSummary, SourceProfile } from "./types";

/** A list of the account, or its "favorites" or "resume". */
type KeptSource = Pick<ListSummary, "id" | "name">;

/** Opens the choice, in an app that can keep lists. `icon` leaves only the picture where the row is full. */
export function KeepListButton({ list, icon = false, profiles, preferredProfileId }: {
  list: KeptSource;
  icon?: boolean;
  profiles: readonly SourceProfile[] | null;
  preferredProfileId?: string;
}) {
  const [open, setOpen] = useState(false);
  const lists = usePocketLists();
  if (!lists) return null;
  const kept = lists.find((candidate) => candidate.id === list.id);
  const label = t(kept ? "lists.kept" : "lists.keep");
  return <>
    <button type="button" aria-pressed={Boolean(kept)} className={`${icon ? "shape-toggle keep-toggle" : ""}${kept ? " active" : ""}`.trim()}
      {...(icon ? { title: label, "aria-label": label } : {})} onClick={() => setOpen(true)}><Smartphone/>{!icon && ` ${label}`}</button>
    {open && createPortal(<KeepListDialog list={list} kept={kept} profiles={profiles} preferredProfileId={preferredProfileId} onClose={() => setOpen(false)}/>, document.body)}
  </>;
}

/** How the phone or tablet keeps the titles of a list by itself. */
export function KeepListDialog({ list, kept, profiles, preferredProfileId, onClose }: {
  list: KeptSource;
  kept?: PocketList;
  /** The rules that choose a source, null until they are known. */
  profiles: readonly SourceProfile[] | null;
  preferredProfileId?: string;
  onClose: () => void;
}) {
  useI18n();
  const overlay = useRef<HTMLDivElement>(null);
  useDialogViewport(overlay);
  useDialogFocus(overlay, onClose);
  const [ahead, setAhead] = useState(kept?.count ?? 3);
  const [chosen, setChosen] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const offered = (profiles ?? []).filter(usableDeviceProfile);
  const profile = resolveSourceProfile(offered, chosen ?? kept?.profile ?? preferredProfileId, false, "downloadToDevice");
  const title = t("lists.keepTitle", { name: list.name });
  const save = async () => {
    setError("");
    setSaving(true);
    // The app only asks in the background, where a refusal would stay unseen.
    try { await api.deviceList(list.id); } catch (problem) {
      setError(describeError(problem));
      setSaving(false);
      return;
    }
    keepListInPocket({ id: list.id, title: list.name, count: ahead, ...(profile ? { profile: profile.id } : {}) });
    onClose();
  };
  return <div ref={overlay} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true" aria-label={title}
    onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="panel identify-card dialog-split list-keep-card">
      <div className="identify-head">
        <h2>{title}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} title={t("common.close")} onClick={onClose}><X/></button>
      </div>
      <div className="dialog-body">
        <p className="identify-hint">{t(list.id === "resume" ? "resume.keepHint" : "lists.keepHint")}</p>
        <section className="bulk-section">
          <div className="bulk-section-head"><Tv/><div><h3>{t("lists.keepShows")}</h3></div></div>
          <div className="bulk-language-grid"><label>
            <select aria-label={t("lists.keepShows")} value={ahead} onChange={(event) => setAhead(Number(event.target.value))}>
              {AHEAD.map((value) => <option key={value} value={value}>{t("follow.aheadCount", { count: value })}</option>)}
            </select></label></div>
        </section>
        <section className="bulk-section">
          <div className="bulk-section-head"><ListFilter/><div><h3>{t("rules.title")}</h3></div></div>
          {profiles === null && <p className="identify-hint">{t("common.loading")}</p>}
          {profiles && offered.length === 0 && <p className="identify-hint">{t("lists.keepLibraryOnly")}</p>}
          {offered.length > 0 && <div className="bulk-strategy rules-choice" role="radiogroup" aria-label={t("rules.title")}>
            {offered.map((candidate) => <label key={candidate.id} className={profile?.id === candidate.id ? "selected" : ""}>
              <input type="radio" name="keep-list-rules" value={candidate.id} checked={profile?.id === candidate.id} onChange={() => setChosen(candidate.id)}/>
              <span><strong>{sourceProfileName(candidate.nameKey, candidate.name)}</strong><small>{profileSummary(candidate, "movie")}</small></span>
            </label>)}
          </div>}
        </section>
      </div>
      <footer className="dialog-foot">
        {error ? <p className="login-error" role="alert">{error}</p> : <p className="identify-hint">{t("lists.keepFoot")}</p>}
        {kept
          ? <button type="button" onClick={() => void stopListInPocket(kept).then((stopped) => { if (stopped) onClose(); })}>{t("downloads.pocket.nextOff")}</button>
          : <button type="button" onClick={onClose}>{t("common.cancel")}</button>}
        <button type="button" className="primary" disabled={profiles === null || saving} onClick={() => void save()}>{t("common.save")}</button>
      </footer>
    </div>
  </div>;
}
