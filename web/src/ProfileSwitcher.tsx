import { useEffect, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, KeyRound, Lock, Plus, Trash2, X } from "lucide-react";
import { reloadPage } from "./app-update";
import { announceAccountChange, api, ApiError, describeError } from "./api";
import { useDialogFocus } from "./dialog-focus";
import { useDialogViewport } from "./dialog-viewport";
import { clearHomeCache } from "./home-cache";
import { t, useI18n, type Key } from "./i18n";
import { changeViewer } from "./push-viewer";
import { currentSubscription, meIdentity } from "./push-subscription";
import { Avatar } from "./Avatar";
import type { ProfileEntry, ProfilesAnswer, Session } from "./types";
import { TwoFactorCodeField } from "./TwoFactorCodeField";
import { PasswordInput } from "./PasswordInput";

type Step = "confirm" | "choose" | "unlock" | "removeConfirm";
type Purpose = "switch" | "remove";
type UnlockMode = "pin" | "password";

const mappedError = (error: ApiError) => {
  const key = error.messageKey;
  // The name was picked from the list, so only the password can be wrong here.
  if (key === "err.badCredentials") return t("profiles.wrongPassword");
  return key === "err.badPin" || key === "err.profileUnavailable"
    ? t(key as Key)
    : null;
};

export function ProfileSwitcher({ onClose, confirmStop, onSignOut, preselectId, fullPage = false, session, onAddAccount, onSwitched = () => {
  clearHomeCache();
  reloadPage();
} }: {
  onClose?: () => void;
  confirmStop: boolean;
  onSignOut?: () => void;
  preselectId?: string;
  fullPage?: boolean;
  session?: Session;
  onAddAccount?: () => void;
  onSwitched?: () => void;
}) {
  useI18n();
  const overlay = useRef<HTMLDivElement | null>(null);
  const field = useRef<HTMLInputElement | null>(null);
  const [step, setStep] = useState<Step>(confirmStop && !fullPage ? "confirm" : "choose");
  const [purpose, setPurpose] = useState<Purpose>("switch");
  const [profiles, setProfiles] = useState<ProfileEntry[] | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [canAdd, setCanAdd] = useState(false);
  const [canSignOut, setCanSignOut] = useState(false);
  const [canRemove, setCanRemove] = useState(false);
  const [selected, setSelected] = useState<ProfileEntry | null>(null);
  const [mode, setMode] = useState<UnlockMode>("password");
  const [secret, setSecret] = useState("");
  const [needsCode, setNeedsCode] = useState(false);
  const [factor, setFactor] = useState("");
  const [recovery, setRecovery] = useState(false);
  const [hint, setHint] = useState("");
  const [error, setError] = useState("");
  const [remaining, setRemaining] = useState(0);
  const [unread, setUnread] = useState(false);
  const waitUntil = useRef(0);
  const reads = useRef(0);
  const [busy, setBusy] = useState(false);
  const preselected = useRef(false);
  useDialogFocus(overlay);
  useDialogViewport(overlay);

  const applyProfiles = (answer: ProfilesAnswer) => {
    setProfiles(answer.profiles);
    setCanAdd(answer.canAdd);
    setCanSignOut(answer.canSignOut);
    setCanRemove(answer.canRemove);
  };

  useEffect(() => {
    let alive = true;
    const read = ++reads.current;
    setError("");
    setUnread(false);
    api.profiles()
      .then((answer) => { if (alive && read === reads.current) applyProfiles(answer); })
      .catch((value) => { if (alive && read === reads.current) { setUnread(true); setError(describeError(value)); } });
    return () => { alive = false; };
  }, [attempt]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy && !fullPage) onClose?.();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, fullPage, onClose]);

  useEffect(() => {
    if (step === "unlock" && !needsCode) field.current?.focus({ preventScroll: true });
  }, [mode, selected?.id, step, needsCode]);

  const waiting = remaining > 0;
  useEffect(() => {
    if (!waiting) return;
    // By the clock: a tab in the background is not woken every second.
    const timer = window.setInterval(() => {
      const next = Math.max(0, Math.ceil((waitUntil.current - Date.now()) / 1000));
      setRemaining(next);
      setError(next > 0 ? t("err.tooManyAttempts", { seconds: next }) : "");
    }, 1000);
    return () => window.clearInterval(timer);
  }, [waiting]);

  // A disabled field loses the focus and cannot take it, so it goes back only once the answer is in.
  useEffect(() => {
    if (busy || !error || document.activeElement !== document.body) return;
    const wrong = needsCode && secret ? ".two-factor-code input" : ".dialog-body input:not([type=checkbox])";
    overlay.current?.querySelector<HTMLInputElement>(wrong)?.focus({ preventScroll: true });
  }, [busy, error]);

  const clearField = () => setSecret("");
  const wait = (seconds: number) => { waitUntil.current = Date.now() + seconds * 1000; setRemaining(seconds); };

  const switchTo = async (profile: ProfileEntry, body: { pin?: string; password?: string; code?: string; recoveryCode?: string }) => {
    setBusy(true);
    setError("");
    try {
      await changeViewer(async () => {
        const answer = await api.switchProfile({ id: profile.id, ...body });
        announceAccountChange();
        return answer;
      }, meIdentity);
      setSecret("");
      onSwitched();
    } catch (value) {
      if (value instanceof ApiError && value.messageKey === "err.secondFactorRequired" && body.password !== undefined) {
        setNeedsCode(true);
        setFactor("");
        setRecovery(false);
        setError("");
        return;
      }
      if (needsCode && value instanceof ApiError && value.messageKey === "err.badCode") {
        setFactor("");
        setError(describeError(value));
        return;
      }
      clearField();
      if (!(value instanceof ApiError)) {
        setError(describeError(value));
        return;
      }
      if (value.messageKey === "err.pinLocked") {
        setMode("password");
        setHint(t("profiles.pinLocked"));
        setError("");
      } else if (value.status === 429) {
        const seconds = Math.max(1, Number(value.vars?.seconds) || 1);
        wait(seconds);
        setError(t("err.tooManyAttempts", { seconds }));
      } else {
        setError(mappedError(value) ?? describeError(value));
      }
    } finally {
      setBusy(false);
    }
  };

  const resetUnlock = () => {
    setRemaining(0);
    setError("");
    setSecret("");
    setNeedsCode(false);
    setFactor("");
    setRecovery(false);
    setHint("");
  };

  const choose = (profile: ProfileEntry, nextPurpose: Purpose = "switch") => {
    resetUnlock();
    setPurpose(nextPurpose);
    setSelected(profile);
    const locked = profile.pinLocked === true;
    const nextMode: UnlockMode = profile.unlock === "pin" && !locked ? "pin" : "password";
    setMode(nextMode);
    setHint(locked ? t("profiles.pinLocked") : "");
    if (profile.unlock === "none") {
      if (nextPurpose === "remove") setStep("removeConfirm");
      else void switchTo(profile, {});
      return;
    }
    setStep("unlock");
  };

  useEffect(() => {
    if (preselected.current || !preselectId || step !== "choose" || profiles === null) return;
    preselected.current = true;
    const profile = profiles.find((entry) => entry.id === preselectId);
    if (profile && !profile.current) choose(profile);
  }, [preselectId, profiles, step]);

  const refreshAfterForget = async (gone: ProfileEntry) => {
    announceAccountChange();
    resetUnlock();
    setPurpose("switch");
    setSelected(null);
    setStep("choose");
    reads.current += 1;
    try {
      applyProfiles(await api.profiles());
      setUnread(false);
    } catch (value) {
      if (fullPage && value instanceof ApiError && value.status === 401) {
        clearHomeCache();
        reloadPage();
        return;
      }
      setProfiles((current) => current && current.filter((profile) => profile.id !== gone.id));
      setUnread(true);
      setError(describeError(value));
    }
  };

  const handleForgetFailure = (value: unknown) => {
    clearField();
    if (!(value instanceof ApiError)) {
      setError(describeError(value));
      return;
    }
    if (value.messageKey === "err.pinLocked") {
      setMode("password");
      setHint(t("profiles.pinLocked"));
      setError("");
    } else if (value.status === 429) {
      const seconds = Math.max(1, Number(value.vars?.seconds) || 1);
      wait(seconds);
      setError(t("err.tooManyAttempts", { seconds }));
    } else {
      setError(mappedError(value) ?? describeError(value));
    }
  };

  const forget = async (profile: ProfileEntry, body: { pin?: string; password?: string }) => {
    setBusy(true);
    setError("");
    try {
      await api.forgetProfile({ id: profile.id, ...body });
      await refreshAfterForget(profile);
    } catch (value) {
      handleForgetFailure(value);
    } finally {
      setBusy(false);
    }
  };

  const confirmForget = async (profile: ProfileEntry) => {
    setBusy(true);
    setError("");
    try {
      await api.forgetProfile({ id: profile.id });
      await refreshAfterForget(profile);
    } catch (value) {
      setError(describeError(value));
    } finally {
      setBusy(false);
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!selected || busy || remaining > 0 || !secret || (needsCode && !factor.trim())) return;
    const second = needsCode ? (recovery ? { recoveryCode: factor } : { code: factor.replace(/\D/g, "") }) : {};
    const body = mode === "pin" ? { pin: secret } : { password: secret, ...second };
    if (purpose === "remove") void forget(selected, mode === "pin" ? body : { password: secret });
    else void switchTo(selected, body);
  };

  const usePassword = () => {
    setMode("password");
    setSecret("");
    setError("");
    setHint("");
    field.current?.focus({ preventScroll: true });
  };

  const back = () => {
    resetUnlock();
    setPurpose("switch");
    setStep("choose");
    setSelected(null);
  };

  const signOutDevice = async () => {
    setBusy(true);
    setError("");
    const endpoint = await currentSubscription().then((subscription) => subscription?.endpoint).catch(() => undefined);
    try {
      clearHomeCache();
      await changeViewer(async () => {
        const answer = await api.logout(false, endpoint, true);
        announceAccountChange();
        return answer;
      }, meIdentity);
      reloadPage();
    } catch (value) {
      setError(describeError(value));
      setBusy(false);
    }
  };

  const title = (step === "unlock" || step === "removeConfirm") && selected
    ? <div className="profile-head-back">
        <button type="button" className="icon-button" aria-label={t("profiles.back")} disabled={busy} onClick={back}><ChevronLeft/></button>
        <h2>{purpose === "remove" ? t("profiles.removeTitle", { name: selected.username }) : selected.username}</h2>
      </div>
    : <h2>{fullPage ? t("profiles.whoIsWatching") : t("profiles.switch")}</h2>;

  const hintFor = (profile: ProfileEntry) =>
    profile.expired || profile.unlock === "password" ? t("profiles.expiredHint") : "";

  return createPortal(<div
    ref={overlay}
    tabIndex={-1}
    className={`identify-overlay profile-switcher${fullPage ? " profile-switcher-full" : ""}`}
    role="dialog"
    aria-modal="true"
    aria-label={fullPage ? t("profiles.whoIsWatching") : t("profiles.switch")}
    onClick={(event) => {
      if (!fullPage && event.target === event.currentTarget && !busy) onClose?.();
    }}
  >
    <form className="panel identify-card dialog-split profile-card" onSubmit={submit}>
      <div className="identify-head">
        {title}
        {!fullPage && <button type="button" className="icon-button" aria-label={t("common.close")} disabled={busy} onClick={onClose}><X/></button>}
      </div>

      {step === "confirm" ? <>
        <div className="dialog-body"><p className="identify-hint">{t("profiles.stopWarning")}</p></div>
        <footer className="dialog-foot">
          <button type="button" disabled={busy} onClick={onClose}>{t("common.cancel")}</button>
          <button type="button" className="primary" disabled={busy} onClick={() => setStep("choose")}>{t("profiles.stopConfirm")}</button>
        </footer>
      </> : step === "removeConfirm" && selected ? <>
        <div className="dialog-body"><p className="identify-hint">{t("profiles.removeConfirm", { name: selected.username })}</p></div>
        <footer className="dialog-foot">
          {error && <p className="login-error" role="alert">{error}</p>}
          <button type="button" disabled={busy} onClick={back}>{t("common.cancel")}</button>
          <button type="button" className="primary" disabled={busy} onClick={() => void confirmForget(selected)}>{t("profiles.remove")}</button>
        </footer>
      </> : step === "choose" ? <>
        <div className="dialog-body">
          {profiles === null && !error && <div className="loading" role="status">{t("common.loading")}</div>}
          {profiles && profiles.length > 0 && <div className="profile-list">
            {profiles.map((profile) => profile.current
              ? <div className="profile-row current" aria-current="true" key={profile.id}>
                  <Avatar name={profile.username} avatar={profile.avatar} size={42} className="profile-face"/>
                  <strong>{profile.username}</strong>
                  <small>{t("profiles.current")}</small>
                </div>
              : <div className="profile-row-wrap" key={profile.id}>
                  <button type="button" className="profile-row" disabled={busy} onClick={() => choose(profile)}>
                    <Avatar name={profile.username} avatar={profile.avatar} size={42} className="profile-face"/>
                    <strong>{profile.username}</strong>
                    {hintFor(profile) && <small>{hintFor(profile)}</small>}
                    {profile.unlock === "pin" && <Lock aria-label={t("profiles.needsPin")}/>}
                    {profile.unlock === "password" && <KeyRound aria-label={t("profiles.needsPassword")}/>}
                  </button>
                  {canRemove && session?.child !== true && <button
                    type="button"
                    className="profile-remove"
                    aria-label={t("profiles.removeFrom", { name: profile.username })}
                    disabled={busy}
                    onClick={() => choose(profile, "remove")}
                  ><Trash2/></button>}
                </div>)}
          </div>}
          {profiles && profiles.length === 0 && <p className="identify-hint">{t("profiles.empty")}</p>}
          {fullPage && canAdd && !session?.child && onAddAccount && <button
            type="button"
            className="profile-link profile-add"
            disabled={busy}
            onClick={onAddAccount}
          ><Plus/> {t("profiles.addAccount")}</button>}
          {!fullPage && profiles && profiles.some((profile) => !profile.current) && onSignOut && canSignOut && <button type="button" className="profile-link profile-signout" disabled={busy} onClick={onSignOut}>
            {t("app.signOut")}
          </button>}
          {!fullPage && profiles && !profiles.some((profile) => !profile.current) && <div className="profile-empty">
            {profiles.length > 0 && <p className="identify-hint">{t("profiles.empty")}</p>}
            {onSignOut && canSignOut && <button type="button" className="primary profile-signout-main" disabled={busy} onClick={onSignOut}>{t("app.signOut")}</button>}
          </div>}
        </div>
        {(error || !fullPage || canSignOut) && <footer className="dialog-foot">
          {error && <p className="login-error" role="alert">{error}</p>}
          {error && unread && <button type="button" onClick={() => { overlay.current?.focus({ preventScroll: true }); setAttempt((value) => value + 1); }}>{t("common.retry")}</button>}
          {fullPage
            ? canSignOut && <button type="button" className="profile-signout-device" disabled={busy} onClick={() => void signOutDevice()}>
                {t("profiles.signOutDevice")}
              </button>
            : <button type="button" onClick={onClose}>{t("common.close")}</button>}
        </footer>}
      </> : selected && <>
        <div className="dialog-body">
          <div className="profile-unlock">
            <Avatar name={selected.username} avatar={selected.avatar} size={64} className="profile-face"/>
            <p className="profile-hint">{mode === "pin" ? t("profiles.needsPin") : t("profiles.needsPassword")}</p>
            <label className="profile-field">
              <span>{mode === "pin"
                ? t("profiles.pinFor", { name: selected.username })
                : t("profiles.passwordFor", { name: selected.username })}</span>
              <PasswordInput
                ref={field}
                className={mode === "pin" ? "profile-pin" : "profile-password"}
                value={secret}
                disabled={busy}
                autoComplete={mode === "pin" ? "off" : "current-password"}
                inputMode={mode === "pin" ? "numeric" : undefined}
                pattern={mode === "pin" ? "[0-9]*" : undefined}
                maxLength={mode === "pin" ? 8 : undefined}
                onChange={(event) => setSecret(event.target.value)}
              />
            </label>
            {mode === "password" && purpose === "switch" && selected.unlock === "password" && !selected.expired
              && <p className="profile-hint profile-pin-hint">{t("profiles.setPinToSwitch")}</p>}
            {mode === "pin" && <button type="button" className="profile-link" disabled={busy} onClick={usePassword}>
              {t("profiles.usePassword")}
            </button>}
            {needsCode && <>
              <p className="profile-hint">{t("profiles.codeHint")}</p>
              <TwoFactorCodeField value={factor} onChange={setFactor} recovery={recovery} onRecoveryChange={setRecovery} autoFocus/>
            </>}
          </div>
          {hint && <p className="login-error" role="alert">{hint}</p>}
        </div>
        <footer className="dialog-foot">
          {error && <p className="login-error" role="alert">{error}</p>}
          <button type="button" disabled={busy} onClick={fullPage ? back : onClose}>{t("common.cancel")}</button>
          <button type="submit" className="primary" disabled={busy || remaining > 0 || !secret || (needsCode && !factor.trim())}>
            {t(purpose === "remove" ? "profiles.remove" : "profiles.submit")}
          </button>
        </footer>
      </>}
    </form>
  </div>, document.body);
}
