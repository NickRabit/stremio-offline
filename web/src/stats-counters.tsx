import { useEffect, useState } from "react";
import { Activity } from "lucide-react";
import { api } from "./api";
import { FilterTabs } from "./FilterTabs";
import { localeTag, t } from "./i18n";
import { SettingsSectionHead } from "./settings-ui";
import type { StatsSummary } from "./types";

export function ImageCountsPanel({ images }: { images: NonNullable<StatsSummary["images"]> }) {
  const columns = [
    ["remote", "stats.images.remote"],
    ["library", "stats.images.library"],
    ["catalog", "stats.images.catalog"],
    ["home", "stats.images.home"],
  ] as const;
  const rows = [
    ["memory", "stats.images.memory"],
    ["disk", "stats.images.disk"],
    ["upstream", "stats.images.upstream"],
  ] as const;
  return <section className="panel stats-images">
    <h3>{t("stats.images.title")}</h3>
    <p className="stats-hint">{t("stats.images.hint")}</p>
    <div className="stats-columns">
      {columns.map(([key, label]) => <div key={key} className="stats-card">
        <small>{t(label)}</small>
        {rows.map(([from, row]) => <span key={from}>{t(row)}: {images[key][from].toLocaleString(localeTag())}</span>)}
      </div>)}
    </div>
  </section>;
}

/** What the server asked Emby or Jellyfin for: every request that really left the process, by the
 *  operation behind it. A picture or a listing answered from a cache is not in here. */
export function ProviderCallsPanel({ provider }: { provider: NonNullable<StatsSummary["provider"]> }) {
  const kinds = [
    "directory", "items", "match",
    "detail", "ancestors", "versions",
    "artwork", "subtitle", "original", "playback",
    "views", "user", "info", "login",
  ] as const;
  const total = kinds.reduce((sum, kind) => sum + provider[kind], 0);
  return <section className="panel">
    <h3>{t("stats.provider.title")}</h3>
    <p className="stats-hint">{t("stats.provider.hint")}</p>
    <div className="stats-cards">
      <div className="stats-card">
        <small>{t("stats.provider.total")}</small>
        <strong>{total.toLocaleString(localeTag())}</strong>
      </div>
      {kinds.map((kind) => <div key={kind} className="stats-card">
        <small>{t(`stats.provider.${kind}`)}</small>
        <span>{provider[kind].toLocaleString(localeTag())}</span>
      </div>)}
    </div>
  </section>;
}

const PERIODS = [
  { hours: 24, key: "stats.period.day" },
  { hours: 168, key: "stats.period.week" },
  { hours: 720, key: "stats.period.month" },
] as const;

export function DiagnosticsCounters({ onError }: { onError: (error: unknown) => void }) {
  const [hours, setHours] = useState(720);
  const [summary, setSummary] = useState<StatsSummary>();
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    setSummary(undefined);
    setLoading(true);
    setFailed(false);
    api.stats(hours)
      .then((data) => { if (alive) setSummary(data); })
      .catch((error) => {
        if (!alive) return;
        setFailed(true);
        onError(error);
      })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [hours]);

  if (!loading && !failed && !summary?.images && !summary?.provider) return null;

  return <section className="panel settings-section diagnostics-counters">
    <SettingsSectionHead icon={<Activity/>} title={t("diag.countersTitle")} text={t("diag.countersText")}/>
    <FilterTabs className="stats-periods" label={t("stats.periodGroup")} value={String(hours)} onChange={(value) => setHours(Number(value))}
      tabs={PERIODS.map((period) => ({ value: String(period.hours), label: t(period.key) }))}/>
    {loading && <p className="stats-empty">{t("common.loading")}</p>}
    {failed && <p className="stats-empty">{t("stats.loadFailed")}</p>}
    {summary?.images && <ImageCountsPanel images={summary.images}/>}
    {summary?.provider && <ProviderCallsPanel provider={summary.provider}/>}
  </section>;
}
