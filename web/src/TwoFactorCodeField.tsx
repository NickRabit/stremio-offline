import { useEffect, useRef } from "react";
import { t } from "./i18n";

export function TwoFactorCodeField({ value, onChange, recovery, onRecoveryChange, autoFocus, onComplete, recoveryToggle = true, bare = false }: {
  value: string;
  onChange: (next: string) => void;
  recovery: boolean;
  onRecoveryChange: (next: boolean) => void;
  autoFocus?: boolean;
  onComplete?: () => void;
  /** Setup and replacement codes accept an authenticator code only. */
  recoveryToggle?: boolean;
  /** Inside a settings row, whose title already names the field. */
  bare?: boolean;
}) {
  const complete = useRef(onComplete);
  complete.current = onComplete;
  const sent = useRef("");
  const field = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (recovery) { sent.current = ""; return; }
    const digits = value.replace(/\D/g, "");
    // A refused code is taken out by the form: the next one goes here.
    if (!bare && !digits && sent.current) field.current?.focus();
    if (digits.length < 6) { sent.current = ""; return; }
    if (digits.length !== 6 || sent.current === digits) return;
    sent.current = digits;
    complete.current?.();
  }, [bare, recovery, value]);

  const label = t(recovery ? "auth.recoveryCode" : "auth.code");
  const input = recovery
    ? <input value={value} onChange={(event) => onChange(event.target.value)} autoComplete="off"
        autoCapitalize="characters" autoFocus={autoFocus} aria-label={bare ? label : undefined} required/>
    : <input ref={field} value={value} onChange={(event) => onChange(event.target.value)} inputMode="numeric"
        autoComplete="one-time-code" pattern="[0-9 ]*" maxLength={7} autoFocus={autoFocus} aria-label={bare ? label : undefined} required/>;
  return <div className={bare ? "two-factor-code bare" : "two-factor-code"}>
    {bare ? input : <label><span>{label}</span>{input}</label>}
    {recoveryToggle && <button type="button" className="link-button" onClick={() => { onChange(""); onRecoveryChange(!recovery); }}>
      {t(recovery ? "auth.useCode" : "auth.useRecovery")}
    </button>}
  </div>;
}
