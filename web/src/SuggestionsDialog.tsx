import { useEffect, useRef, useState } from "react";
import { useDialogFocus } from "./dialog-focus";
import { Check, Film, Sparkles, X } from "lucide-react";
import { api, describeError } from "./api";
import { t, useI18n } from "./i18n";
import type { MatchSuggestion, SuggestionAlternative, SuggestionRow } from "./types";

/** A picture that cannot be loaded leaves a neutral box rather than a broken icon. The
 *  alternative text stays in the tree, so the card still says whose poster it would be. */
const hideBroken = (event: React.SyntheticEvent<HTMLImageElement>) => event.currentTarget.classList.add("broken");

/** Why this proposal is worth a look, in the reader's language. */
function reviewOf(suggestion: MatchSuggestion, fallbackLabel: string): string {
  if (suggestion.reason === "ambiguous") return t("library.reviewAmbiguous");
  if (suggestion.reason === "part") return t("library.reviewPart");
  if (suggestion.reason === "correction") {
    const current = [suggestion.replacesName || suggestion.replacesId || fallbackLabel, suggestion.replacesYear ? `(${suggestion.replacesYear})` : ""].filter(Boolean).join(" ");
    const proposed = [suggestion.name, suggestion.year ? `(${suggestion.year})` : ""].filter(Boolean).join(" ");
    return t("library.reviewCorrection", { current, proposed });
  }
  if (suggestion.reason === "nfo") return t("library.reviewNfo");
  if (suggestion.reason === "year") return t("library.reviewYear");
  return t("library.reviewNeutral");
}

/** The competing candidates, so a person can tell the rows apart rather than trusting the
 *  one the scan liked best. */
function Alternatives({ items }: { items: SuggestionAlternative[] }) {
  if (!items.length) return null;
  return <div className="suggestion-alternatives">
    <small>{t("library.suggestionAlternatives")}</small>
    <ul>
      {items.map((item) => <li key={`${item.type}:${item.id}`}>
        {t("library.suggestionAlternative", {
          name: item.name,
          year: item.year != null ? `(${item.year})` : "",
          score: item.titleSimilarity,
        }).replace(/\s+/g, " ").trim()}
      </li>)}
    </ul>
  </div>;
}

/** What the scan proposed but did not dare bind on its own. */
export function SuggestionsDialog(
  { libraryId, identifyPath = null, appliedKey = null, onClose, onChanged, onIdentify }: {
    libraryId?: string;
    /** The suggestion row currently open in the identify dialog, when one is. */
    identifyPath?: string | null;
    /** The row whose identification was applied: it leaves the list without a reload. */
    appliedKey?: string | null;
    onClose: () => void;
    onChanged: () => void;
    onIdentify: (path: string) => void;
  },
) {
  const dialog = useRef<HTMLDivElement>(null);
  useDialogFocus(dialog);
  useI18n();
  const [rows, setRows] = useState<SuggestionRow[] | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [readFailed, setReadFailed] = useState(false);
  const [readTry, setReadTry] = useState(0);
  /** The applied row already taken out of the list. A parent that re-renders while the
   *  applied key stays set must not filter and reload again for the same answer. */
  const consumedApplied = useRef<string | null>(null);

  useEffect(() => {
    // Escape acts on the topmost dialog only: while the identify dialog is open above this
    // one, its own handler closes it and the list stays where it was.
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape" && !identifyPath) onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, identifyPath]);

  // Applying an identification removes exactly that row and refreshes the pending count;
  // cancelling leaves the list, its scroll position and its filter untouched.
  useEffect(() => {
    if (!appliedKey || consumedApplied.current === appliedKey) return;
    consumedApplied.current = appliedKey;
    setRows((current) => current && current.filter((item) => item.key !== appliedKey));
    onChanged();
  }, [appliedKey, onChanged]);

  useEffect(() => {
    let cancelled = false;
    setReadFailed(false);
    setError("");
    void api.librarySuggestions(libraryId)
      .then((result) => { if (!cancelled) setRows(result.items); })
      .catch((value) => { if (!cancelled) { setError(describeError(value)); setReadFailed(true); } });
    return () => { cancelled = true; };
  }, [libraryId, readTry]);

  const act = async (row: SuggestionRow, confirm: boolean) => {
    setBusy(row.key); setError("");
    try {
      if (confirm) await api.matchLibraryItem({
        path: row.key, id: row.suggestion.id, type: row.suggestion.type,
        ...(row.suggestion.replacesId ? { replacesId: row.suggestion.replacesId } : {}),
      });
      else await api.dismissLibrarySuggestion(row.key);
      setRows((current) => (current ?? []).filter((item) => item.key !== row.key));
      onChanged();
    } catch (value) { setError(describeError(value)); }
    finally { setBusy(""); }
  };

  return <div ref={dialog} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true" aria-label={t("library.suggestions")} onClick={(event) => { if (event.target === event.currentTarget && !identifyPath) onClose(); }}>
    <div className="panel identify-card dialog-split">
      <div className="identify-head">
        <h2>{t("library.suggestions")}</h2>
        <button type="button" className="icon-button" aria-label={t("common.cancel")} onClick={onClose}><X/></button>
      </div>
      <div className="dialog-body">
      {error && <p className="login-error" role="alert">{error}</p>}
      {readFailed && <button type="button" className="secondary" onClick={() => setReadTry((count) => count + 1)}>{t("common.retry")}</button>}
      {!rows && !readFailed && <p className="identify-hint">{t("common.loading")}</p>}
      {rows && !rows.length && <p className="identify-hint">{t("library.suggestionsEmpty")}</p>}
      {rows && rows.length > 0 && <>
        <p className="identify-hint">{t("library.suggestionsLead")}</p>
        <div className="suggestion-list">
          {rows.map((row) => <article key={row.key} className="suggestion-row">
            <span className="suggestion-thumb">
              {row.suggestion.poster ? <>
                <span className="suggestion-placeholder" aria-hidden="true"><Film/></span>
                <img src={row.suggestion.poster} alt={t("library.suggestionPosterAlt", { name: row.suggestion.name })} onError={hideBroken}/>
              </> : <span className="suggestion-placeholder" role="img" aria-label={t("library.suggestionPosterUnavailable")}><Film/></span>}
            </span>
            <div className="suggestion-copy">
              <strong>{row.label}</strong>
              <small>{[row.suggestion.name, row.suggestion.year].filter(Boolean).join(" · ")}</small>
              {row.library && row.path && <small className="suggestion-location">{t("library.suggestionLocation", { library: row.library, path: row.path })}</small>}
              <small className="suggestion-review">{reviewOf(row.suggestion, row.label)}</small>
              <small className="suggestion-score">{row.suggestion.titleSimilarity != null
                ? t("library.nameSimilarity", { score: row.suggestion.titleSimilarity })
                : t("library.suggestionLegacyScore", { score: row.suggestion.score })}</small>
              {row.suggestion.alternatives?.length ? <Alternatives items={row.suggestion.alternatives}/> : null}
            </div>
            <div className="suggestion-actions">
              <button type="button" className="primary" disabled={busy === row.key} onClick={() => void act(row, true)}><Check/> {t("library.suggestionConfirm")}</button>
              <button type="button" disabled={busy === row.key} onClick={() => onIdentify(row.key)}><Sparkles/> {t("library.identify")}</button>
              <button type="button" disabled={busy === row.key} onClick={() => void act(row, false)}><X/> {t("library.suggestionDismiss")}</button>
            </div>
          </article>)}
        </div>
      </>}
      </div>
      <footer className="dialog-foot"><button type="button" onClick={onClose}>{t("common.close")}</button></footer>
    </div>
  </div>;
}
