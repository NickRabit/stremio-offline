import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import { Ban } from "lucide-react";
import { t, useI18n } from "./i18n";
import { SettingsSectionHead } from "./settings-ui";
import { SETTINGS_SECTION_EVENT, takePendingBlockRange } from "./settings-sections";
import { SignInRules, type SignInRulesNotice } from "./SignInRules";
import type { SignInRules as SignInRulesValue, Unavailable } from "./types";

type RulesResponse = ({ available: true } & SignInRulesValue) | Unavailable;

export function SignInRulesSettings({ onError }: { onError(error: unknown): void }) {
  useI18n();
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
    let alive = true;
    setLoading(true);
    api.signInRules()
      .then((data) => { if (alive) setRules(data); })
      .catch((error) => { if (alive) { setRules(undefined); onError(error); } })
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

  if (loading) return <section className="panel settings-section sign-in-rules-settings">
    <p className="stats-empty">{t("common.loading")}</p>
  </section>;
  if (rules?.available === false) return <section className="panel settings-section sign-in-rules-settings">
    <p className="stats-empty">{t("stats.signIns.unavailable")}</p>
  </section>;
  if (rules?.available !== true) return null;

  return <section className="panel settings-section sign-in-rules-settings">
    <SettingsSectionHead icon={<Ban/>} title={t("settings.blockingTitle")} text={t("settings.blockingText")}/>
    <SignInRules rules={rules} draftRange={draftRange}
      onDraftRange={setDraftRange} reasonRef={reasonRef} notice={notice} onNotice={setNotice}
      onChanged={() => setRevision((value) => value + 1)} onError={onError} reloading={loading}/>
  </section>;
}
