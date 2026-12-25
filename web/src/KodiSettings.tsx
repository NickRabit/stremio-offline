import { useEffect, useState } from "react";
import { Check, Copy, MonitorPlay } from "lucide-react";
import { copyText } from "./clipboard";
import { useI18n } from "./i18n";
import { SettingsSectionHead } from "./settings-ui";

/** Where Kodi finds the add-on this server carries. Nothing is shown when the build has none. */
export function KodiSettings({ onNotify, onError }: { onNotify(text: string): void; onError(error: unknown): void }) {
  const { t } = useI18n();
  const [offered, setOffered] = useState(false);
  const [copied, setCopied] = useState(false);
  const address = `${window.location.origin}/kodi/`;

  useEffect(() => {
    const leaving = new AbortController();
    fetch("/kodi/addons.xml", { signal: leaving.signal })
      .then((answer) => setOffered(answer.ok && (answer.headers.get("content-type") ?? "").includes("xml")))
      .catch(() => undefined);
    return () => leaving.abort();
  }, []);

  const copy = async () => {
    try {
      await copyText(address);
      setCopied(true);
      onNotify(t("tvAddon.copied"));
    } catch (error) { onError(error); }
  };

  if (!offered) return null;
  return <section className="panel settings-section credentials-section">
    <SettingsSectionHead icon={<MonitorPlay/>} title={t("kodi.title")} text={t("kodi.hint")}/>
    <div className="credentials-row">
      <label className="credentials-field">
        <span>{t("kodi.address")}</span>
        <input readOnly value={address} aria-label={t("kodi.address")} spellCheck={false}
          onFocus={(event) => event.currentTarget.select()} onClick={(event) => event.currentTarget.select()}/>
      </label>
      <div className="setting-actions">
        <button type="button" onClick={() => void copy()}>{copied ? <Check/> : <Copy/>}{copied ? t("tvAddon.copied") : t("common.copy")}</button>
      </div>
    </div>
    <small className="setting-note">{t("kodi.steps")}</small>
  </section>;
}
