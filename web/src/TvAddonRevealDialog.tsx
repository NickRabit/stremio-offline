import { FormEvent, useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { api, describeError } from "./api";
import { useDialogFocus } from "./dialog-focus";
import { useDialogViewport } from "./dialog-viewport";
import { t } from "./i18n";
import { PasswordInput } from "./PasswordInput";
import { TwoFactorCodeField } from "./TwoFactorCodeField";
import type { Session } from "./types";

/** Asks for the signed-in account's password (and code) and hands back the live TV addon
 *  link of the selected profile, unchanged: nothing is rotated. */
export function TvAddonRevealDialog({ session, childId, onClose, onRevealed }: {
  session: Session;
  childId?: string;
  onClose: () => void;
  onRevealed: (manifestUrl: string) => void;
}) {
  const overlay = useRef<HTMLDivElement>(null);
  const [password, setPassword] = useState("");
  const [factor, setFactor] = useState("");
  const [recovery, setRecovery] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useDialogFocus(overlay);
  useDialogViewport(overlay);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape" && !busy) onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  const reveal = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const answer = await api.revealTvAddonInstallation({
        currentPassword: password,
        ...(session.twoFactor
          ? recovery ? { recoveryCode: factor } : { code: factor.replace(/\D/g, "") }
          : {}),
      }, childId);
      setPassword("");
      setFactor("");
      onRevealed(answer.manifestUrl);
    } catch (caught) {
      setError(describeError(caught));
      setBusy(false);
    }
  };

  const title = t("tvAddon.revealTitle");
  return <div ref={overlay} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true" aria-label={title}
    onClick={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <form className="panel identify-card dialog-split desktop-recovery-card" onSubmit={reveal}>
      <div className="identify-head">
        <h2>{title}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} disabled={busy} onClick={onClose}><X/></button>
      </div>
      <div className="dialog-body">
        <p className="identify-hint">{t("tvAddon.revealHint")}</p>
        <label><span>{t("auth.currentPassword")}</span>
          <PasswordInput value={password} onChange={(event) => setPassword(event.target.value)}
            autoComplete="current-password" required autoFocus/></label>
        {session.twoFactor && <TwoFactorCodeField value={factor} onChange={setFactor} recovery={recovery} onRecoveryChange={setRecovery}/>}
        {error && <p className="login-error">{error}</p>}
      </div>
      <footer className="dialog-foot">
        <button type="button" disabled={busy} onClick={onClose}>{t("common.cancel")}</button>
        <button type="submit" className="primary" disabled={busy}>{t("tvAddon.reveal")}</button>
      </footer>
    </form>
  </div>;
}
