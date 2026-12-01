import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import { localeTag, t, useI18n, type Key } from "./i18n";
import { SignInRules, type SignInRulesNotice } from "./SignInRules";
import type { BanRule, SignInItem, SignInOutcome, SignInPage, SignInRules as SignInRulesValue, SignInSummary, Unavailable } from "./types";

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
type RulesResponse = ({ available: true } & SignInRulesValue) | Unavailable;

const hostRange = (source: string) => `${source}${source.includes(":") ? "/128" : "/32"}`;
const activeBan = (ban: BanRule) => ban.expiresAt === null || ban.expiresAt > Date.now();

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
  const [rules, setRules] = useState<RulesResponse>();
  const [outcome, setOutcome] = useState<SignInOutcome | "">("");
  const [source, setSource] = useState<string>();
  const [before, setBefore] = useState<string>();
  const [previous, setPrevious] = useState<Array<string | undefined>>([]);
  const [draftRange, setDraftRange] = useState("");
  const [ruleNotice, setRuleNotice] = useState<SignInRulesNotice | null>(null);
  const [sourceBusy, setSourceBusy] = useState<string>();
  const [summaryLoading, setSummaryLoading] = useState(true);
  const [pageLoading, setPageLoading] = useState(true);
  const [rulesLoading, setRulesLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const reasonRef = useRef<HTMLInputElement>(null);
  const scope = useRef({ hours, outcome, source });
  const filtersChanged = scope.current.hours !== hours || scope.current.outcome !== outcome || scope.current.source !== source;
  const requestBefore = filtersChanged ? undefined : before;
  const loading = summaryLoading || pageLoading || rulesLoading;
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

  useEffect(() => {
    let alive = true;
    setRulesLoading(true);
    api.signInRules()
      .then((data) => { if (alive) setRules(data); })
      .catch((error) => { if (alive) { setRules(undefined); onError(error); } })
      .finally(() => { if (alive) setRulesLoading(false); });
    return () => { alive = false; };
  }, [revision]);

  if (summary?.available === false || page?.available === false) {
    return <section className="panel stats-signins" aria-busy={loading}>
      <p className="stats-empty">{t("stats.signIns.unavailable")}</p>
    </section>;
  }

  const refresh = () => {
    resetPaging();
    setRevision((value) => value + 1);
  };

  const unblockSource = async (source: string) => {
    if (rules?.available !== true) return;
    const range = hostRange(source);
    const bans = rules.bans.filter((ban) => activeBan(ban) && ban.range === range);
    if (!bans.length || !confirm(t("stats.rules.removeBanConfirm", { range }))) return;
    setSourceBusy(source);
    try {
      // Every removal is awaited, failed or not: one that landed must still reload the list.
      const results = await Promise.allSettled(bans.map((ban) => api.removeSignInBan(ban.id)));
      // The other exact bans of this host were removed in the same breath, so an answer that
      // still lists one of them is not a rule that keeps the address blocked.
      const removing = new Set(bans.map((ban) => ban.id));
      const overlapping = [...new Set(results.flatMap((result) => result.status === "fulfilled"
        ? result.value.overlapping.filter((ban) => !removing.has(ban.id)).map((ban) => ban.range)
        : []))];
      setRuleNotice(overlapping.length ? { range, ranges: overlapping.join(", ") } : null);
      refresh();
      const failed = results.find((result) => result.status === "rejected");
      if (failed?.status === "rejected") onError(failed.reason);
    } finally {
      setSourceBusy(undefined);
    }
  };

  const blockSource = (source: string) => {
    setDraftRange(source);
    reasonRef.current?.focus();
    reasonRef.current?.scrollIntoView?.({ block: "nearest" });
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
              {summary.topSources.map((item) => {
                const range = hostRange(item.source);
                const exactBan = rules?.available === true
                  && rules.bans.some((ban) => activeBan(ban) && ban.range === range);
                return <li key={item.source}>
                  <div className="stats-signins-source-actions">
                    <button type="button" className="stats-signins-source-button"
                      aria-pressed={item.source === source}
                      title={t("stats.signIns.showSource", { source: item.source })}
                      onClick={() => { setSource(item.source); resetPaging(); }}>
                      <span>{item.source}</span>
                      <small>{t("stats.signIns.failures", { count: item.failures })} · {t("stats.signIns.lastAt", {
                        time: new Date(item.lastAt).toLocaleString(localeTag()),
                      })}</small>
                    </button>
                    {exactBan && <span className="stats-signins-badge">{t("stats.rules.blocked")}</span>}
                    {rules?.available === true && (exactBan
                      ? <button type="button" disabled={sourceBusy !== undefined || rulesLoading}
                          onClick={() => void unblockSource(item.source)}>{t("stats.rules.unblock")}</button>
                      : <button type="button" disabled={!rules.canCreateBan || sourceBusy !== undefined || rulesLoading}
                          onClick={() => blockSource(item.source)}>{t("stats.rules.block")}</button>)}
                  </div>
                </li>;
              })}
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
      {rules?.available === true && <SignInRules rules={rules} draftRange={draftRange}
        onDraftRange={setDraftRange} reasonRef={reasonRef} notice={ruleNotice} onNotice={setRuleNotice}
        onChanged={refresh} onError={onError} reloading={rulesLoading}/>}
    </section>
  </section>;
}
