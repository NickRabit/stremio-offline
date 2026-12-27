import { FormEvent, ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { X } from "lucide-react";
import { renderSVG } from "uqr";
import { api, ApiError, describeError } from "./api";
import { copyText } from "./clipboard";
import { useDialogFocus } from "./dialog-focus";
import { useDialogViewport } from "./dialog-viewport";
import { t } from "./i18n";
import type { Session, TwoFactorApp, TwoFactorAppSetup, TwoFactorSetup as SetupSecret } from "./types";
import { TwoFactorCodeField } from "./TwoFactorCodeField";
import { PasswordInput } from "./PasswordInput";

const groupSecret = (secret: string) => (secret.match(/.{1,4}/g) ?? []).join(" ");

const codesFile = (name: string, codes: string[]) =>
  `${t("twoFactor.codesFileHeader", { name })}\n\n${codes.join("\n")}\n`;

const downloadCodes = (name: string, codes: string[]) => {
  const blob = new Blob([codesFile(name, codes)], { type: "text/plain" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "stremio-offline-recovery-codes.txt";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
};

function RecoveryCodes({ name, codes, saved, copied, onSaved, onCopied, onError }: {
  name: string; codes: string[]; saved: boolean; copied: boolean;
  onSaved: (next: boolean) => void; onCopied: () => void; onError: (message: string) => void;
}) {
  const copy = async () => {
    try { await copyText(codes.join("\n")); onCopied(); }
    catch (caught) { onError(describeError(caught)); }
  };
  return <>
    <p className="identify-hint">{t("twoFactor.recoveryHint")}</p>
    <ul className="two-factor-codes">{codes.map((code) => <li key={code}>{code}</li>)}</ul>
    <div className="setting-actions">
      <button type="button" onClick={() => void copy()}>{copied ? t("twoFactor.copied") : t("twoFactor.copyCodes")}</button>
      <button type="button" onClick={() => downloadCodes(name, codes)}>{t("twoFactor.downloadCodes")}</button>
    </div>
    <label className="login-remember">
      <input type="checkbox" checked={saved} onChange={(event) => onSaved(event.target.checked)}/>
      <span>{t("twoFactor.saved")}</span>
    </label>
  </>;
}

function TwoFactorDialog({ title, canClose, onDismiss, onSubmit, children, foot }: {
  title: string; canClose: boolean; onDismiss: () => void; onSubmit: (event: FormEvent) => void;
  children: ReactNode; foot: ReactNode;
}) {
  const overlay = useRef<HTMLDivElement>(null);
  useDialogFocus(overlay);
  useDialogViewport(overlay);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape" && canClose) onDismiss(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [canClose, onDismiss]);
  return <div ref={overlay} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true" aria-label={title}
    onClick={(event) => { if (event.target === event.currentTarget && canClose) onDismiss(); }}>
    <form className="panel identify-card dialog-split two-factor-card" onSubmit={onSubmit}>
      <div className="identify-head">
        <h2>{title}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} disabled={!canClose} onClick={onDismiss}><X/></button>
      </div>
      <div className="dialog-body">{children}</div>
      <footer className="dialog-foot">{foot}</footer>
    </form>
  </div>;
}

function TwoFactorQrStep({ secret, otpauthUri, onError }: {
  secret: string; otpauthUri: string; onError: (message: string) => void;
}) {
  const qr = useMemo(() => renderSVG(otpauthUri, { ecc: "M", border: 1 }), [otpauthUri]);
  const copyKey = async () => {
    try { await copyText(groupSecret(secret)); }
    catch (caught) { onError(describeError(caught)); }
  };
  return <div className="scan-block">
    {qr && <img className="two-factor-qr" src={"data:image/svg+xml;utf8," + encodeURIComponent(qr)} alt=""/>}
    <p className="identify-hint">{t("twoFactor.scan")}</p>
    <p className="two-factor-key">{t("twoFactor.key")} <code>{groupSecret(secret)}</code></p>
    <button type="button" onClick={() => void copyKey()}>{t("twoFactor.copyKey")}</button>
  </div>;
}

function useSetupFlow(onFinished: () => void) {
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [password, setPassword] = useState("");
  const [setup, setSetup] = useState<SetupSecret | null>(null);
  const [name, setName] = useState(() => t("twoFactor.appDefaultName", { n: 1 }));
  const [factor, setFactor] = useState("");
  const [codes, setCodes] = useState<string[]>([]);
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);

  const start = async () => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      setSetup(await api.twoFactorSetup(password));
      setFactor("");
      setStep(2);
    } catch (caught) { setError(describeError(caught)); }
    finally { pending.current = false; setBusy(false); }
  };

  const enable = async () => {
    if (pending.current) return;
    const code = factor.replace(/\D/g, "");
    if (code.length !== 6) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const answer = await api.twoFactorEnable(code, name.trim());
      setCodes(answer.recoveryCodes);
      setSaved(false);
      setCopied(false);
      setStep(3);
    } catch (caught) {
      if (caught instanceof ApiError && caught.messageKey === "err.twoFactorSetupExpired") {
        setSetup(null);
        setFactor("");
        setStep(1);
      } else if (caught instanceof ApiError && caught.messageKey === "err.badCode") setFactor("");
      setError(describeError(caught));
    } finally { pending.current = false; setBusy(false); }
  };

  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    if (step === 1) void start();
    else if (step === 2) void enable();
    else if (saved) onFinished();
  };

  return {
    step, password, setPassword, setup, name, setName, factor, setFactor, codes, saved, setSaved, copied, setCopied,
    busy, error, setError, submit,
  };
}

type SetupFlow = ReturnType<typeof useSetupFlow>;

function SetupBody({ session, flow }: { session: Session; flow: SetupFlow }) {
  if (flow.step === 3) return <RecoveryCodes name={session.username} codes={flow.codes} saved={flow.saved} copied={flow.copied}
    onSaved={flow.setSaved} onCopied={() => flow.setCopied(true)} onError={flow.setError}/>;
  if (flow.step === 2 && flow.setup) {
    return <>
      <TwoFactorQrStep secret={flow.setup.secret} otpauthUri={flow.setup.otpauthUri} onError={flow.setError}/>
      <label><span>{t("twoFactor.appName")}</span>
        <input value={flow.name} onChange={(event) => flow.setName(event.target.value)} maxLength={40} required/>
      </label>
      <p className="identify-hint">{t("twoFactor.enterCode")}</p>
      <TwoFactorCodeField value={flow.factor} onChange={flow.setFactor} recovery={false} onRecoveryChange={() => undefined}
        recoveryToggle={false} autoFocus/>
    </>;
  }
  return <label><span>{t("twoFactor.setupPassword")}</span>
    <PasswordInput value={flow.password} onChange={(event) => flow.setPassword(event.target.value)}
      autoComplete="current-password" autoFocus required/></label>;
}

function SetupActions({ flow, onClose }: { flow: SetupFlow; onClose?: () => void }) {
  return <>
    {flow.error && <p className="login-error">{flow.error}</p>}
    {flow.step !== 3 && onClose && <button type="button" onClick={onClose} disabled={flow.busy}>{t("common.cancel")}</button>}
    {flow.step === 3
      ? <button type="submit" className="primary" disabled={!flow.saved}>{t("twoFactor.done")}</button>
      : <button type="submit" className="primary" disabled={flow.busy}>{t("twoFactor.next")}</button>}
  </>;
}

export function TwoFactorSetup({ session, onClose, onFinished, onLockChange }: {
  session: Session; onClose?: () => void; onFinished: () => void;
  /** Inline only: true while leaving would lose the recovery codes (a request out, or codes shown and not saved). */
  onLockChange?: (locked: boolean) => void;
}) {
  const flow = useSetupFlow(onFinished);
  const locked = flow.busy || (flow.step === 3 && !flow.saved);
  useEffect(() => { onLockChange?.(locked); }, [locked, onLockChange]);
  const body = <SetupBody session={session} flow={flow}/>;
  const actions = <SetupActions flow={flow} onClose={onClose}/>;
  if (!onClose) return <form className="two-factor-inline" onSubmit={flow.submit}>{body}{actions}</form>;
  // While the enable request is out its answer is the only copy of the recovery codes.
  const canClose = !flow.busy && (flow.step !== 3 || flow.saved);
  const dismiss = () => { if (flow.step === 3) onFinished(); else onClose(); };
  return <TwoFactorDialog title={flow.step === 3 ? t("twoFactor.recoveryTitle") : t("twoFactor.setupTitle")}
    canClose={canClose} onDismiss={dismiss} onSubmit={flow.submit} foot={actions}>{body}</TwoFactorDialog>;
}

export function TwoFactorAddAppDialog({ session, nextNumber, onClose, onDone }: {
  session: Session; nextNumber: number; onClose: () => void; onDone: () => void;
}) {
  const [step, setStep] = useState<1 | 2>(1);
  const [password, setPassword] = useState("");
  const [factor, setFactor] = useState("");
  const [recovery, setRecovery] = useState(false);
  const [setup, setSetup] = useState<TwoFactorAppSetup | null>(null);
  const [name, setName] = useState(() => t("twoFactor.appDefaultName", { n: nextNumber }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);

  const start = async () => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      setSetup(await api.twoFactorAppSetup({
        currentPassword: password,
        ...(recovery ? { recoveryCode: factor } : { code: factor.replace(/\D/g, "") }),
      }));
      setFactor("");
      setStep(2);
    } catch (caught) {
      if (caught instanceof ApiError && caught.messageKey === "err.badCode") setFactor("");
      setError(describeError(caught));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  const add = async () => {
    if (pending.current || !setup) return;
    const code = factor.replace(/\D/g, "");
    const trimmed = name.trim();
    if (code.length !== 6 || !trimmed) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await api.addTwoFactorApp({ setupId: setup.setupId, code, name: trimmed });
      onDone();
    } catch (caught) {
      if (caught instanceof ApiError && caught.messageKey === "err.badCode") setFactor("");
      if (caught instanceof ApiError && caught.messageKey === "err.twoFactorSetupExpired") {
        setSetup(null);
        setFactor("");
        setStep(1);
      }
      setError(describeError(caught));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (step === 1) void start();
    else void add();
  };

  return <TwoFactorDialog title={t("twoFactor.addAppTitle")} canClose={!busy} onDismiss={onClose} onSubmit={submit} foot={<>
    {error && <p className="login-error">{error}</p>}
    <button type="button" onClick={onClose} disabled={busy}>{t("common.cancel")}</button>
    <button type="submit" className="primary" disabled={busy}>{t("twoFactor.next")}</button>
  </>}>
    {step === 1 || !setup
      ? <>
          <p className="identify-hint">{t("twoFactor.addAppHint")}</p>
          <label><span>{t("auth.currentPassword")}</span>
            <PasswordInput value={password} onChange={(event) => setPassword(event.target.value)}
              autoComplete="current-password" autoFocus required/>
          </label>
          <TwoFactorCodeField value={factor} onChange={setFactor} recovery={recovery} onRecoveryChange={setRecovery}/>
          {recovery && <p className="identify-hint">{t("twoFactor.appRecoverySpendHint")}</p>}
        </>
      : <>
          <TwoFactorQrStep secret={setup.secret} otpauthUri={setup.otpauthUri} onError={setError}/>
          <label><span>{t("twoFactor.appName")}</span>
            <input value={name} onChange={(event) => setName(event.target.value)} maxLength={40} required/>
          </label>
          <p className="identify-hint">{t("twoFactor.enterCode")}</p>
          <TwoFactorCodeField value={factor} onChange={setFactor} recovery={false} onRecoveryChange={() => undefined}
            recoveryToggle={false} autoFocus/>
        </>}
  </TwoFactorDialog>;
}

export function TwoFactorRemoveAppDialog({ app, onClose, onDone }: {
  app: TwoFactorApp; onClose: () => void; onDone: () => void;
}) {
  const [password, setPassword] = useState("");
  const [factor, setFactor] = useState("");
  const [recovery, setRecovery] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await api.removeTwoFactorApp(app.id, {
        currentPassword: password,
        ...(recovery ? { recoveryCode: factor } : { code: factor.replace(/\D/g, "") }),
      });
      onDone();
    } catch (caught) {
      if (caught instanceof ApiError && caught.messageKey === "err.badCode") setFactor("");
      setError(describeError(caught));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  return <TwoFactorDialog title={t("twoFactor.removeAppTitle")} canClose={!busy} onDismiss={onClose}
    onSubmit={(event) => void submit(event)} foot={<>
      {error && <p className="login-error">{error}</p>}
      <button type="button" onClick={onClose} disabled={busy}>{t("common.cancel")}</button>
      <button type="submit" className="danger" disabled={busy}>{t("twoFactor.removeApp")}</button>
    </>}>
    <p className="identify-hint">{t("twoFactor.removeAppHint", { name: app.name || t("twoFactor.appUnnamed") })}</p>
    <label><span>{t("auth.currentPassword")}</span>
      <PasswordInput value={password} onChange={(event) => setPassword(event.target.value)}
        autoComplete="current-password" autoFocus required/>
    </label>
    <TwoFactorCodeField value={factor} onChange={setFactor} recovery={recovery} onRecoveryChange={setRecovery}/>
  </TwoFactorDialog>;
}

export function TwoFactorDisableDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [password, setPassword] = useState("");
  const [factor, setFactor] = useState("");
  const [recovery, setRecovery] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await api.twoFactorDisable({
        currentPassword: password,
        ...(recovery ? { recoveryCode: factor } : { code: factor.replace(/\D/g, "") }),
      });
      onDone();
    } catch (caught) {
      if (caught instanceof ApiError && caught.messageKey === "err.badCode") setFactor("");
      setError(describeError(caught));
    } finally { pending.current = false; setBusy(false); }
  };

  return <TwoFactorDialog title={t("twoFactor.turnOffTitle")} canClose={!busy} onDismiss={onClose} onSubmit={(event) => void submit(event)} foot={<>
    {error && <p className="login-error">{error}</p>}
    <button type="button" onClick={onClose} disabled={busy}>{t("common.cancel")}</button>
    <button type="submit" className="primary" disabled={busy}>{t("twoFactor.turnOff")}</button>
  </>}>
    <p className="identify-hint">{t("twoFactor.turnOffHint")}</p>
    <label><span>{t("auth.currentPassword")}</span>
      <PasswordInput value={password} onChange={(event) => setPassword(event.target.value)}
        autoComplete="current-password" autoFocus required/></label>
    <TwoFactorCodeField value={factor} onChange={setFactor} recovery={recovery} onRecoveryChange={setRecovery}/>
  </TwoFactorDialog>;
}

export function TwoFactorNewCodesDialog({ session, onClose, onDone }: {
  session: Session; onClose: () => void; onDone: () => void;
}) {
  const [factor, setFactor] = useState("");
  const [codes, setCodes] = useState<string[] | null>(null);
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);
  const canClose = !busy && (!codes || saved);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (codes) { if (saved) onDone(); return; }
    if (pending.current) return;
    const code = factor.replace(/\D/g, "");
    if (code.length !== 6) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try { setCodes((await api.twoFactorRecoveryCodes(code)).recoveryCodes); }
    catch (caught) {
      if (caught instanceof ApiError && caught.messageKey === "err.badCode") setFactor("");
      setError(describeError(caught));
    } finally { pending.current = false; setBusy(false); }
  };

  const dismiss = () => { if (codes) onDone(); else onClose(); };
  return <TwoFactorDialog title={codes ? t("twoFactor.recoveryTitle") : t("twoFactor.newCodesTitle")}
    canClose={canClose} onDismiss={dismiss} onSubmit={(event) => void submit(event)} foot={<>
      {error && <p className="login-error">{error}</p>}
      {!codes && <button type="button" onClick={onClose} disabled={busy}>{t("common.cancel")}</button>}
      {codes
        ? <button type="submit" className="primary" disabled={!saved}>{t("twoFactor.done")}</button>
        : <button type="submit" className="primary" disabled={busy}>{t("twoFactor.next")}</button>}
    </>}>
    {codes
      ? <RecoveryCodes name={session.username} codes={codes} saved={saved} copied={copied}
          onSaved={setSaved} onCopied={() => setCopied(true)} onError={setError}/>
      : <>
          <p className="identify-hint">{t("twoFactor.newCodesHint")}</p>
          <TwoFactorCodeField value={factor} onChange={setFactor} recovery={false} onRecoveryChange={() => undefined}
            recoveryToggle={false} autoFocus/>
        </>}
  </TwoFactorDialog>;
}
