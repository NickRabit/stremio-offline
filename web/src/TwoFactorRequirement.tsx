import { useEffect, useState } from "react";
import { api } from "./api";
import { t, useI18n } from "./i18n";

export function TwoFactorRequirement({ restricted, onError }: {
  restricted: boolean;
  onError: (error: unknown) => void;
}) {
  useI18n();
  const [required, setRequired] = useState(false);
  const [known, setKnown] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    api.twoFactorRequirement()
      .then((answer) => {
        if (!alive) return;
        setRequired(answer.required === true);
        setKnown(true);
      })
      .catch((error) => { if (alive) onError(error); });
    return () => { alive = false; };
  }, []);

  const setRequirement = async (next: boolean) => {
    const previous = required;
    setRequired(next);
    setBusy(true);
    try {
      const answer = await api.setTwoFactorRequirement(next);
      setRequired(answer.required === true);
    } catch (error) {
      setRequired(previous);
      onError(error);
    } finally {
      setBusy(false);
    }
  };

  return <label className="user-switch">
    <span className="switch"><input type="checkbox" checked={required} disabled={restricted || !known || busy}
      aria-label={t("users.twoFactorRequire")} onChange={(event) => void setRequirement(event.target.checked)}/><span/></span>
    <span><strong>{t("users.twoFactorRequire")}</strong><small>{t("users.twoFactorRequireHint")}</small></span>
  </label>;
}
