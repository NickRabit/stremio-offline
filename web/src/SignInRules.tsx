import { useId, useRef, useState, type Ref } from "react";
import { api } from "./api";
import { askConfirm } from "./confirm-dialog";
import { localeTag, t, useI18n } from "./i18n";
import type { BanDuration, SignInRules as SignInRulesValue } from "./types";

const DURATIONS = ["hour", "day", "week", "permanent"] as const satisfies readonly BanDuration[];

/** Fired after a block rule or an exception changes, so the attempts card and the rules card on
 *  the same page read the new list instead of showing a stale "blocked" state. */
export const SIGN_IN_RULES_EVENT = "stremio-offline:sign-in-rules";
export const announceSignInRulesChanged = () => window.dispatchEvent(new Event(SIGN_IN_RULES_EVENT));

export interface SignInRulesNotice {
  range: string;
  ranges: string;
}

function InlineValue({ message, value }: { message: "stats.rules.reason"; value: string }) {
  const marker = "{value}";
  const text = t(message, { reason: marker });
  const at = text.indexOf(marker);
  return at < 0 ? text : <>{text.slice(0, at)}<bdi>{value}</bdi>{text.slice(at + marker.length)}</>;
}

export function SignInRules({ rules, draftRange, onDraftRange, reasonRef, notice, onNotice, onChanged, onError, reloading = false }: {
  rules: SignInRulesValue;
  draftRange: string;
  onDraftRange(value: string): void;
  reasonRef: Ref<HTMLInputElement>;
  notice: SignInRulesNotice | null;
  onNotice(notice: SignInRulesNotice | null): void;
  onChanged(): void;
  onError(error: unknown): void;
  /** The list is being read again: what it shows may already be gone, so nothing is removable. */
  reloading?: boolean;
}) {
  useI18n();
  const banRangeId = useId();
  const durationId = useId();
  const reasonId = useId();
  const exceptionRangeId = useId();
  const [duration, setDuration] = useState<BanDuration>("day");
  const [reason, setReason] = useState("");
  const [exceptionRange, setExceptionRange] = useState("");
  const [savingBan, setSavingBan] = useState(false);
  const [savingException, setSavingException] = useState(false);
  const controlsDisabled = !rules.canCreateBan;
  const busy = savingBan || savingException || reloading;
  // A second click lands before the disabled state renders; this refuses it in the same tick.
  const pending = useRef(false);
  const once = async (run: () => Promise<void>) => {
    if (pending.current) return;
    pending.current = true;
    try { await run(); } finally { pending.current = false; }
  };

  const submitBan = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    return once(() => saveBan());
  };
  const saveBan = async () => {
    setSavingBan(true);
    try {
      await api.addSignInBan({ range: draftRange.trim(), duration, reason });
      onDraftRange("");
      setReason("");
      onNotice(null);
      onChanged();
    } catch (error) {
      onError(error);
    } finally {
      setSavingBan(false);
    }
  };

  const removeBan = (id: string, range: string) => once(async () => {
    if (!await askConfirm(t("stats.rules.removeBanConfirm", { range }), t("common.remove"))) return;
    setSavingBan(true);
    try {
      const answer = await api.removeSignInBan(id);
      onNotice(answer.overlapping.length
        ? { range: answer.removed.range, ranges: answer.overlapping.map((ban) => ban.range).join(", ") }
        : null);
      onChanged();
    } catch (error) {
      onError(error);
    } finally {
      setSavingBan(false);
    }
  });

  const submitException = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    return once(() => saveException());
  };
  const saveException = async () => {
    setSavingException(true);
    try {
      await api.addSignInException(exceptionRange.trim());
      setExceptionRange("");
      onNotice(null);
      onChanged();
    } catch (error) {
      onError(error);
    } finally {
      setSavingException(false);
    }
  };

  const removeException = (id: string, range: string) => once(async () => {
    if (!await askConfirm(t("stats.rules.removeExceptionConfirm", { range }), t("common.remove"))) return;
    setSavingException(true);
    try {
      await api.removeSignInException(id);
      onNotice(null);
      onChanged();
    } catch (error) {
      onError(error);
    } finally {
      setSavingException(false);
    }
  });

  return <>
    <h3>{t("stats.rules.bans")}</h3>
    {!rules.bans.length
      ? <p className="stats-empty">{t("stats.rules.noBans")}</p>
      : <ul className="stats-rules-list">
          {rules.bans.map((ban) => <li key={ban.id}>
            <span className="stats-rules-range">{ban.range}</span>
            <span>{t(ban.kind === "auto" ? "stats.rules.auto" : "stats.rules.manual")}</span>
            <span>{ban.expiresAt === null
              ? t("stats.rules.permanent")
              : t("stats.rules.until", { time: new Date(ban.expiresAt).toLocaleString(localeTag()) })}</span>
            {ban.reason !== null && <span><InlineValue message="stats.rules.reason" value={ban.reason}/></span>}
            <button type="button" className="stats-rules-remove" disabled={busy}
              onClick={() => void removeBan(ban.id, ban.range)}>
              {t("stats.rules.remove")}
            </button>
          </li>)}
        </ul>}
    {notice && <p role="status" className="stats-rules-notice">
      {t("stats.rules.stillBlocked", { range: notice.range, ranges: notice.ranges })}
    </p>}

    <form className="stats-rules-form stats-rules-ban-form" onSubmit={(event) => void submitBan(event)}>
      <h4>{t("stats.rules.addBan")}</h4>
      {rules.currentAddress !== null && <p>{t("stats.rules.yourAddress", { address: rules.currentAddress })}</p>}
      {!rules.canCreateBan && <p className="stats-hint">{t("stats.rules.unresolved")}</p>}
      <label className="stats-rules-field" htmlFor={banRangeId}>
        <span>{t("stats.rules.range")}</span>
        <input id={banRangeId} value={draftRange} maxLength={64} autoComplete="off" spellCheck={false}
          inputMode="text" disabled={controlsDisabled || savingBan} onChange={(event) => onDraftRange(event.target.value)}/>
      </label>
      <label className="stats-rules-field" htmlFor={durationId}>
        <span>{t("stats.rules.duration")}</span>
        <select id={durationId} value={duration} disabled={controlsDisabled || savingBan}
          onChange={(event) => setDuration(event.target.value as BanDuration)}>
          {DURATIONS.map((value) => <option key={value} value={value}>{t(`stats.rules.duration.${value}`)}</option>)}
        </select>
      </label>
      <label className="stats-rules-field stats-rules-reason" htmlFor={reasonId}>
        <span>{t("stats.rules.reasonLabel")}</span>
        <input id={reasonId} ref={reasonRef} value={reason} maxLength={200} required
          disabled={controlsDisabled || savingBan} onChange={(event) => setReason(event.target.value)}/>
      </label>
      <button type="submit" disabled={controlsDisabled || savingBan}>{t("stats.rules.block")}</button>
    </form>

    <h3>{t("stats.rules.exceptions")}</h3>
    <p className="stats-hint">{t("stats.rules.exceptionsHint")}</p>
    {rules.exceptions.length > 0 && <ul className="stats-rules-list stats-rules-exceptions">
      {rules.exceptions.map((exception) => <li key={exception.id}>
        <span className="stats-rules-range">{exception.range}</span>
        {exception.seeded && <i className="stats-signins-badge">{t("stats.rules.seeded")}</i>}
        <button type="button" className="stats-rules-remove" disabled={busy}
          onClick={() => void removeException(exception.id, exception.range)}>
          {t("stats.rules.remove")}
        </button>
      </li>)}
    </ul>}
    <form className="stats-rules-form" onSubmit={(event) => void submitException(event)}>
      <label className="stats-rules-field" htmlFor={exceptionRangeId}>
        <span>{t("stats.rules.range")}</span>
        <input id={exceptionRangeId} value={exceptionRange} maxLength={64} autoComplete="off" spellCheck={false}
          inputMode="text" disabled={savingException} onChange={(event) => setExceptionRange(event.target.value)}/>
      </label>
      <button type="submit" disabled={savingException}>{t("stats.rules.addException")}</button>
    </form>
  </>;
}
