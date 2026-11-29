import { useEffect, useRef } from "react";
import { t } from "./i18n";

export function TwoFactorCodeField({ value, onChange, recovery, onRecoveryChange, autoFocus, onComplete, recoveryToggle = true }: {
  value: string;
  onChange: (next: string) => void;
  recovery: boolean;
  onRecoveryChange: (next: boolean) => void;
  autoFocus?: boolean;
  onComplete?: () => void;
  /** Setup and replacement codes accept an authenticator code only. */
  recoveryToggle?: boolean;
}) {
  const complete = useRef(onComplete);
  complete.current = onComplete;
  const sent = useRef("");

  useEffect(() => {
    if (recovery) { sent.current = ""; return; }
    const digits = value.replace(/\D/g, "");
    if (digits.length < 6) { sent.current = ""; return; }
    if (digits.length !== 6 || sent.current === digits) return;
    sent.current = digits;
    complete.current?.();
  }, [recovery, value]);

  return <div className="two-factor-code">
    {recovery
      ? <label><span>{t("auth.recoveryCode")}</span>
          <input value={value} onChange={(event) => onChange(event.target.value)} autoComplete="off"
            autoCapitalize="characters" autoFocus={autoFocus} required/></label>
      : <label><span>{t("auth.code")}</span>
          <input value={value} onChange={(event) => onChange(event.target.value)} inputMode="numeric"
            autoComplete="one-time-code" pattern="[0-9 ]*" maxLength={7} autoFocus={autoFocus} required/></label>}
    {recoveryToggle && <button type="button" className="link-button" onClick={() => { onChange(""); onRecoveryChange(!recovery); }}>
      {t(recovery ? "auth.useCode" : "auth.useRecovery")}
    </button>}
  </div>;
}
