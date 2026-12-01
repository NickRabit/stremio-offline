import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import { localeTag, t, useI18n, type Key } from "./i18n";
import type { SignInItem, SignInOutcome, SignInPage, SignInSummary, Unavailable } from "./types";

const TOTALS = [
  "password_failed",
  "factor_failed",
  "throttled",
  "unresolved",
  "challenge_expired",
  "factor_required",
  "success",
] as const;

const OUTCOME_OPTIONS = [
  "password_failed",
  "factor_required",
  "factor_failed",
  "success",
] as const;

type SummaryResponse = ({ available: true } & SignInSummary) | Unavailable;
type PageResponse = ({ available: true } & SignInPage) | Unavailable;

function NamedText({ message, name }: { message: Key; name: string }) {
  const text = t(message);
  const marker = "{name}";
  const at = text.indexOf(marker);
  return at < 0 ? text : <>{text.slice(0, at)}<bdi>{name}</bdi>{text.slice(at + marker.length)}</>;
}

function Attempt({ item }: { item: SignInItem }) {
  return <li>
    <time dateTime={new Date(item.at).toISOString()}>{new Date(item.at).toLocaleString(localeTag())}</time>
    <span className="stats-signins-outcome">{t(`stats.signIns.outcome.${item.outcome}`)}</span>
    <span className="stats-signins-item-source">{item.source}</span>
    {item.typedName !== null && <span className="stats-signins-typed">
      <NamedText message="stats.signIns.typedName" name={item.typedName}/>
    </span>}
    <span className="stats-signins-account">
      {item.account
        ? <NamedText message="stats.signIns.account" name={item.account.username}/>
        : item.outcome !== "success" ? t("stats.signIns.noAccount") : null}
    </span>
    <span className="stats-signins-device">{item.device}</span>
    {item.newAddress && <span className="stats-signins-badge">{t("stats.signIns.newAddress")}</span>}
    {item.newDevice && <span className="stats-signins-badge">{t("stats.signIns.newDevice")}</span>}
  </li>;
}

export function SignInSecurity({ hours, onError }: { hours: number; onError: (error: unknown) => void }) {
  useI18n();
  const [summary, setSummary] = useState<SummaryResponse>();
  const [page, setPage] = useState<PageResponse>();
  const [outcome, setOutcome] = useState<SignInOutcome | "">("");
  const [source, setSource] = useState<string>();
  const [before, setBefore] = useState<string>();
  const [previous, setPrevious] = useState<Array<string | undefined>>([]);
  const [summaryLoading, setSummaryLoading] = useState(true);
  const [pageLoading, setPageLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const scope = useRef({ hours, outcome, source });
  const filtersChanged = scope.current.hours !== hours || scope.current.outcome !== outcome || scope.current.source !== source;
  const requestBefore = filtersChanged ? undefined : before;
  const loading = summaryLoading || pageLoading;
  const resetPaging = () => {
    setBefore(undefined);
    setPrevious([]);
  };

  useEffect(() => {
    scope.current = { hours, outcome, source };
    resetPaging();
  }, [hours, outcome, source]);

  useEffect(() => {
    let alive = true;
    setSummaryLoading(true);
    api.signInSummary(hours)
      .then((data) => { if (alive) setSummary(data); })
      .catch((error) => { if (alive) { setSummary(undefined); onError(error); } })
      .finally(() => { if (alive) setSummaryLoading(false); });
    return () => { alive = false; };
  }, [hours, revision]);

  useEffect(() => {
    let alive = true;
    setPageLoading(true);
    api.signIns({
      hours,
      ...(requestBefore !== undefined ? { before: requestBefore } : {}),
      ...(outcome ? { outcome } : {}),
      ...(source !== undefined && source !== "" ? { source } : {}),
    })
      .then((data) => { if (alive) setPage(data); })
      .catch((error) => { if (alive) { setPage(undefined); onError(error); } })
      .finally(() => { if (alive) setPageLoading(false); });
    return () => { alive = false; };
  }, [hours, outcome, source, requestBefore, revision]);

  if (summary?.available === false || page?.available === false) {
    return <section className="panel stats-signins" aria-busy={loading}>
      <p className="stats-empty">{t("stats.signIns.unavailable")}</p>
    </section>;
  }

  const refresh = () => {
    resetPaging();
    setRevision((value) => value + 1);
  };

  return <section className="panel stats-signins" aria-busy={loading}>
    <p className="stats-hint">{t("stats.signIns.hint")}</p>

    {summary?.available && <>
      <div className="stats-cards">
        {TOTALS.map((key) => <div className="stats-card" key={key}>
          <small>{t(`stats.signIns.outcome.${key}`)}</small>
          <strong>{summary.totals[key].toLocaleString(localeTag())}</strong>
        </div>)}
      </div>

      <section>
        <h3>{t("stats.signIns.topSources")}</h3>
        {!summary.topSources.length
          ? <p className="stats-empty">{t("stats.signIns.noFailures")}</p>
          : <ul className="stats-signins-sources">
              {summary.topSources.map((item) => <li key={item.source}>
                <button type="button" className="stats-signins-source-button"
                  aria-pressed={item.source === source}
                  title={t("stats.signIns.showSource", { source: item.source })}
                  onClick={() => { setSource(item.source); resetPaging(); }}>
                  <span>{item.source}</span>
                  <small>{t("stats.signIns.failures", { count: item.failures })} · {t("stats.signIns.lastAt", {
                    time: new Date(item.lastAt).toLocaleString(localeTag()),
                  })}</small>
                </button>
              </li>)}
            </ul>}
      </section>
    </>}

    <section>
      <h3>{t("stats.signIns.attempts")}</h3>
      <div className="stats-signins-filters">
        <label>{t("stats.signIns.outcomeFilter")}
          <select value={outcome} onChange={(event) => {
            setOutcome(event.target.value as SignInOutcome | "");
            resetPaging();
          }}>
            <option value="">{t("stats.signIns.allOutcomes")}</option>
            {OUTCOME_OPTIONS.map((key) => <option key={key} value={key}>{t(`stats.signIns.outcome.${key}`)}</option>)}
          </select>
        </label>
        {source !== undefined && <span className="stats-signins-source">
          <span>{t("stats.signIns.source", { source })}</span>
          <button type="button" onClick={() => { setSource(undefined); resetPaging(); }}>
            {t("stats.signIns.clearSource")}
          </button>
        </span>}
        <button type="button" disabled={loading} onClick={refresh}>{t("stats.history.refresh")}</button>
      </div>

      {loading ? <p>{t("common.loading")}</p> : page?.available && (!page.items.length
        ? <p className="stats-empty">{t("stats.signIns.empty")}</p>
        : <ul className="stats-signins-list">{page.items.map((item) => <Attempt key={item.id} item={item}/>)}</ul>)}
      {/* Kept mounted while a page loads, so a keyboard user's focus stays on the button. */}
      <div className="stats-signins-pages">
        <button type="button" aria-disabled={loading || !previous.length} onClick={() => {
          if (loading || !previous.length) return;
          setBefore(previous.at(-1));
          setPrevious((values) => values.slice(0, -1));
        }}>{t("stats.history.previous")}</button>
        <button type="button" aria-disabled={loading || !page?.next} onClick={() => {
          if (loading || !page?.next) return;
          setPrevious((values) => [...values, before]);
          setBefore(page.next);
        }}>{t("stats.history.next")}</button>
      </div>
    </section>
  </section>;
}
