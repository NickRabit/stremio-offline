import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import { Ban, LogIn } from "lucide-react";
import { t, useI18n } from "./i18n";
import { SettingsLoad, SettingsSectionHead } from "./settings-ui";
import { FilterTabs } from "./FilterTabs";
import { SETTINGS_SECTION_EVENT, openSettingsSection, takePendingBlockRange } from "./settings-sections";
import { SignInSecurity } from "./SignInSecurity";
import { SIGN_IN_RULES_EVENT, SignInRules, announceSignInRulesChanged, type SignInRulesNotice } from "./SignInRules";
import type { SignInRules as SignInRulesValue, Unavailable } from "./types";

type RulesResponse = ({ available: true } & SignInRulesValue) | Unavailable;

export function SignInRulesSettings({ onError, onNotify }: { onError(error: unknown): void; onNotify?(message: string): void }) {
  useI18n();
  const [stale, setStale] = useState(false);
  const [rules, setRules] = useState<RulesResponse>();
  const [draftRange, setDraftRange] = useState("");
  const [notice, setNotice] = useState<SignInRulesNotice | null>(null);
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const [pendingFocus, setPendingFocus] = useState(false);
  const reasonRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const take = () => {
      const range = takePendingBlockRange();
      if (range === null) return;
      setDraftRange(range);
      setPendingFocus(true);
    };
    take();
    window.addEventListener(SETTINGS_SECTION_EVENT, take);
    return () => window.removeEventListener(SETTINGS_SECTION_EVENT, take);
  }, []);

  useEffect(() => {
    const reload = () => setRevision((value) => value + 1);
    window.addEventListener(SIGN_IN_RULES_EVENT, reload);
    return () => window.removeEventListener(SIGN_IN_RULES_EVENT, reload);
  }, []);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    api.signInRules()
      .then((data) => { if (alive) { setRules(data); setStale(false); } })
      .catch((error) => { if (alive) { setStale(true); onError(error); } })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [revision]);

  useEffect(() => {
    if (!pendingFocus || loading) return;
    if (rules?.available === true) {
      reasonRef.current?.focus();
      reasonRef.current?.scrollIntoView?.({ block: "center" });
    }
    setPendingFocus(false);
  }, [loading, pendingFocus, rules]);

  // Only the first read shows the placeholder: a reload (after a change on this page) keeps the
  // form mounted so a half-typed reason or exception survives, and `reloading` locks its actions.
  if (loading && rules === undefined) return <section className="panel settings-section sign-in-rules-settings">
    <p className="stats-empty">{t("common.loading")}</p>
  </section>;
  if (rules?.available === false) return <section className="panel settings-section sign-in-rules-settings">
    <p className="stats-empty">{t("stats.signIns.unavailable")}</p>
  </section>;
  if (rules?.available !== true) return <section className="panel settings-section sign-in-rules-settings">
    <SettingsLoad failed onRetry={() => setRevision((value) => value + 1)}/>
  </section>;

  return <section className="panel settings-section sign-in-rules-settings">
    <SettingsSectionHead icon={<Ban/>} title={t("settings.blockingTitle")} text={t("settings.blockingText")}/>
    {stale && <SettingsLoad failed onRetry={() => setRevision((value) => value + 1)}/>}
    <SignInRules rules={rules} draftRange={draftRange}
      onDraftRange={setDraftRange} reasonRef={reasonRef} notice={notice} onNotice={setNotice}
      onChanged={() => { onNotify?.(t("settings.saved")); announceSignInRulesChanged(); }} onError={onError} reloading={loading}/>
  </section>;
}

/** The sign-in log kept by the server: attempts are kept 30 days, summaries 90, so the periods stop there. */
const ATTEMPT_PERIODS = [
  { hours: 1, key: "stats.period.hour" },
  { hours: 24, key: "stats.period.day" },
  { hours: 168, key: "stats.period.week" },
  { hours: 720, key: "stats.period.month" },
  { hours: 2160, key: "stats.period.quarter" },
] as const;

/** Sign-in attempts next to the address rules: "Block…" fills the form in the card below. */
export function SignInAttemptsSettings({ onError }: { onError(error: unknown): void }) {
  useI18n();
  const [hours, setHours] = useState(720);
  return <section className="panel settings-section sign-in-attempts-settings">
    <SettingsSectionHead icon={<LogIn/>} title={t("settings.signInAttemptsTitle")} text={t("settings.signInAttemptsText")}/>
    <FilterTabs className="stats-periods" label={t("stats.periodGroup")} value={String(hours)} onChange={(value) => setHours(Number(value))}
      tabs={ATTEMPT_PERIODS.map((period) => ({ value: String(period.hours), label: t(period.key) }))}/>
    <SignInSecurity hours={hours} onError={onError} onBlock={(source) => openSettingsSection("security", { blockRange: source })}/>
  </section>;
}
