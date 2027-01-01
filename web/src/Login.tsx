import { FormEvent, useEffect, useRef, useState } from "react";
import { ChevronLeft, CirclePlay, KeyRound, Languages, LogOut, ShieldAlert, Smartphone } from "lucide-react";
import { reloadPage } from "./app-update";
import { announceAccountChange, api, ApiError, describeError } from "./api";
import type { DesktopRecoveryKeyStatus, Session, TwoFactorApp, TwoFactorStatus } from "./types";
import { SettingControl, SettingsSectionHead } from "./settings-ui";
import { LOCALES, LOCALE_NAMES, localeTag, useI18n, type Locale } from "./i18n";
import { OpenInApp } from "./OpenInApp";
import { PairDeviceDialog } from "./PairDeviceDialog";
import { PhoneSignIn } from "./PhoneSignIn";
import { withSignInLock } from "./sign-in-lock";
import { changeViewer } from "./push-viewer";
import { currentSubscription, meIdentity } from "./push-subscription";
import { AccountDevices } from "./DeviceList";
import { Avatar } from "./Avatar";
import { AvatarPicker } from "./AvatarPicker";
import { TwoFactorCodeField } from "./TwoFactorCodeField";
import { TwoFactorAddAppDialog, TwoFactorDisableDialog, TwoFactorNewCodesDialog, TwoFactorRemoveAppDialog, TwoFactorSetup } from "./TwoFactorSetup";
import { DesktopRecoveryKeyDialog } from "./DesktopRecoveryKeyDialog";
import { useUnsavedDraft } from "./unsaved-drafts";
import { PasswordInput } from "./PasswordInput";
import { clearHomeCache } from "./home-cache";

const NOTICE_KEY = "two-factor-notice";

const enabledDate = (value?: string) => {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleDateString(localeTag(), { dateStyle: "medium" });
};

const factorBody = (recovery: boolean, factor: string) =>
  recovery ? { recoveryCode: factor } : { code: factor.replace(/\D/g, "") };

const changeAccount = <T,>(change: () => Promise<T>) => changeViewer(async () => {
  const answer = await change();
  announceAccountChange();
  return answer;
}, meIdentity);

export function LoginScreen({ setup, onSession, pairCode, partyCode, phoneSignIn = true, tmdbStep = true, signedOut = false, add }: {
  setup: boolean;
  /** The session this browser had ended without it asking. */
  signedOut?: boolean;
  /** Restricted mode hides the TMDB key in Settings, so the first-run wizard does not ask for it. */
  tmdbStep?: boolean;
  /** Restricted mode turns pairing off, so it has no phone sign-in to offer. */
  phoneSignIn?: boolean;
  onSession: (session: Session) => void;
  /** The code of a device this phone was asked to approve, kept through the sign-in. */
  pairCode?: string | null;
  /** The code of an invitation this phone was opened with. */
  partyCode?: string | null;
  add?: { username?: string; onBack: () => void };
}) {
  const { t, locale, setLocale } = useI18n();
  const adding = Boolean(add);
  const firstRun = setup && !adding;
  const [username, setUsername] = useState(add?.username ?? "");
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const [remember, setRemember] = useState(true);
  const [challenge, setChallenge] = useState("");
  const [factor, setFactor] = useState("");
  const [recovery, setRecovery] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [phone, setPhone] = useState(false);
  const [created, setCreated] = useState<Session | null>(null);
  const [tmdbKey, setTmdbKey] = useState("");
  const pending = useRef(false);

  const finish = async (signedIn: Session & { recoveryCodesLeft?: number }) => {
    if (typeof signedIn.recoveryCodesLeft === "number" && signedIn.recoveryCodesLeft <= 3) {
      try { sessionStorage.setItem(NOTICE_KEY, t("auth.recoveryLow", { count: signedIn.recoveryCodesLeft })); }
      catch { /* private mode keeps the sign-in */ }
    }
    // The first /me also lists this device among the account's signed-in devices.
    const current = await api.me().catch(() => null);
    const next = current && !("setup" in current) && current.username === signedIn.username ? current : signedIn;
    if (adding) {
      clearHomeCache();
      reloadPage();
      return;
    }
    onSession(next);
  };

  const submitCode = async () => {
    if (!challenge || pending.current) return;
    if (!recovery && factor.replace(/\D/g, "").length !== 6) return;
    if (recovery && !factor.trim()) return;
    pending.current = true;
    setError("");
    setBusy(true);
    try {
      await finish(await withSignInLock(() =>
        changeAccount(() => api.loginCode({ challenge, ...factorBody(recovery, factor) }))));
    } catch (value) {
      if (value instanceof ApiError && value.messageKey === "err.challengeExpired") {
        setChallenge("");
        setFactor("");
        setRecovery(false);
        setPassword("");
      } else if (value instanceof ApiError && value.messageKey === "err.badCode") setFactor("");
      setError(describeError(value));
    } finally { pending.current = false; setBusy(false); }
  };
  useUnsavedDraft(created ? tmdbKey.trim() !== "" : username !== "" || password !== "" || repeat !== "", [username, password, repeat, tmdbKey].join("\u0000"));

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (challenge) { await submitCode(); return; }
    setError(""); setBusy(true);
    try {
      if (firstRun) {
        if (username.trim().length < 3) throw new Error(t("auth.usernameTooShort"));
        if ([...password].length < 12) throw new Error(t("auth.adminPasswordLength"));
        if (password !== repeat) throw new Error(t("auth.passwordMismatch"));
        const admin = await withSignInLock(() => api.setup(username.trim(), password, locale));
        if (!tmdbStep) { await finish(admin); return; }
        setPassword("");
        setRepeat("");
        setCreated(admin);
      } else {
        try {
          await finish(await withSignInLock(() =>
            changeAccount(() => api.login(username.trim(), password, remember))));
        } catch (value) {
          if (value instanceof ApiError && value.messageKey === "err.secondFactorRequired" && typeof value.body?.challenge === "string") {
            setChallenge(value.body.challenge);
            setPassword("");
            setFactor("");
            setRecovery(false);
            setError("");
            return;
          }
          throw value;
        }
      }
    } catch (value) { setError(describeError(value)); }
    finally { setBusy(false); }
  };

  const saveTmdbKey = async (event: FormEvent) => {
    event.preventDefault();
    const value = tmdbKey.trim();
    if (!created || !value) return;
    setError(""); setBusy(true);
    try {
      await api.updateSettings({ tmdbApiKey: value });
      await finish(created);
    } catch (value) { setError(describeError(value)); }
    finally { setBusy(false); }
  };

  const back = () => {
    setChallenge("");
    setFactor("");
    setRecovery(false);
    setError("");
  };

  const brand = <div className="login-brand"><div className="brand-mark"><CirclePlay/></div><div><small>{t("auth.brandEyebrow")}</small><h1>Stremio <span>Offline</span></h1></div></div>;
  if (phone) return <div className="login-screen">
    <div className="panel login-card">
      {adding && <div className="login-add-head">
        <button type="button" className="icon-button" data-back="" aria-label={t("profiles.back")} disabled={busy} onClick={() => add?.onBack()}><ChevronLeft/></button>
        <h2>{t("auth.addAccount")}</h2>
      </div>}
      {brand}
      <PhoneSignIn adding={adding} onSession={(signedIn) => { if (adding) void finish(signedIn); else onSession(signedIn); }} onCancel={() => setPhone(false)}/>
    </div>
  </div>;

  if (created) return <div className="login-screen">
    <form className="panel login-card" onSubmit={saveTmdbKey}>
      {brand}
      <p className="login-lead"><strong>{t("tmdb.setupTitle")}</strong></p>
      <p className="login-lead">{t("tmdb.setupLead")}</p>
      <label><span>{t("tmdb.apiKey")}</span>
        <PasswordInput autoComplete="off" spellCheck={false} value={tmdbKey} onChange={(event) => setTmdbKey(event.target.value)}
          aria-label={t("tmdb.keyLabel")} placeholder={t("tmdb.keyPlaceholder")} autoFocus/></label>
      {error && <p className="login-error" role="alert">{error}</p>}
      <button className="primary" disabled={busy || !tmdbKey.trim()}><KeyRound/> {t("tmdb.saveKey")}</button>
      <button type="button" disabled={busy} onClick={() => void finish(created)}>{t("tmdb.setupSkip")}</button>
    </form>
  </div>;

  return <div className="login-screen">
    <form className="panel login-card" onSubmit={submit}>
      {adding && <div className="login-add-head">
        <button type="button" className="icon-button" data-back="" aria-label={t("profiles.back")} disabled={busy} onClick={() => add?.onBack()}><ChevronLeft/></button>
        <h2>{t("auth.addAccount")}</h2>
      </div>}
      {brand}
      {pairCode && !firstRun && <p className="login-warning"><Smartphone/> {t("phone.approveAfterSignIn")}</p>}
      {!firstRun && !adding && (pairCode ? <OpenInApp link={{ pair: pairCode }}/> : partyCode && <OpenInApp link={{ party: partyCode }}/>)}
      {signedOut && !firstRun && !adding && !challenge && !error && <p className="login-warning" role="status"><LogOut/> {t("auth.signedOutRemotely")}</p>}

      {challenge ? <>
        <h2 className="login-title">{t("auth.codeTitle")}</h2>
        <p className="login-lead">{t("auth.codeHint")}</p>
        <TwoFactorCodeField value={factor} onChange={setFactor} recovery={recovery} onRecoveryChange={setRecovery}
          autoFocus onComplete={() => void submitCode()}/>
      </> : <>
        {firstRun
          ? <p className="login-warning"><ShieldAlert/> {t("auth.setupLead")}</p>
          : <p className="login-lead">{t("auth.signInLead")}</p>}

        {firstRun && <label><span><Languages/> {t("auth.language")}</span>
          <select value={locale} onChange={(event) => setLocale(event.target.value as Locale)} aria-label={t("auth.language")}>
            {LOCALES.map((code) => <option key={code} value={code}>{LOCALE_NAMES[code]}</option>)}
          </select></label>}

        <label><span>{t("auth.username")}</span>
          <input value={username} readOnly={add?.username !== undefined} onChange={(event) => setUsername(event.target.value)} autoComplete="username" autoFocus required/></label>

        <label><span>{t("auth.password")}</span>
          <PasswordInput value={password} onChange={(event) => setPassword(event.target.value)}
            autoComplete={firstRun ? "new-password" : "current-password"} aria-describedby={firstRun ? "password-rule" : undefined} required/></label>
        {firstRun && <small id="password-rule" className="login-field-rule">{t("auth.adminPasswordLength")}</small>}

        {firstRun && <label><span>{t("auth.passwordRepeat")}</span>
          <PasswordInput value={repeat} onChange={(event) => setRepeat(event.target.value)} autoComplete="new-password" required/></label>}

        {!firstRun && <label className="login-remember">
          <input type="checkbox" checked={remember} onChange={(event) => setRemember(event.target.checked)}/>
          <span>{t("auth.remember")}</span></label>}
      </>}

      {error && <p className="login-error" role="alert">{error}</p>}
      <button className="primary" disabled={busy}><KeyRound/> {firstRun ? t("auth.createAccount") : t("auth.signIn")}</button>
      {challenge && <button type="button" disabled={busy} onClick={back}>{t("auth.back")}</button>}
      {phoneSignIn && !firstRun && !challenge && !pairCode && <button type="button" className="login-phone" disabled={busy} onClick={() => { setError(""); setPhone(true); }}>
        <Smartphone/> {t("pair.phone")}
      </button>}
    </form>
  </div>;
}

/** The way out of a password an administrator chose. The server refuses everything but this
 *  form, reading one's own name and signing out, so rendering the application would be
 *  rendering a shell whose every request comes back refused with nothing to explain it. The
 *  current password is the one that was just used to sign in, and is asked for again because
 *  the endpoint verifies it. */
export function PasswordChangeRequired({ session, onSession }: {
  session: Session; onSession: (session: Session) => void;
}) {
  const { t } = useI18n();
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const [factor, setFactor] = useState("");
  const [recovery, setRecovery] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useUnsavedDraft(
    currentPassword !== "" || newPassword !== "" || repeat !== "",
    [currentPassword, newPassword, repeat].join("\u0000"),
  );

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError("");
    if (newPassword.length < 6) return setError(t("auth.newPasswordTooShort"));
    if (newPassword !== repeat) return setError(t("auth.passwordMismatch"));
    setBusy(true);
    try {
      onSession(await api.changeCredentials({
        currentPassword, newPassword,
        ...(session.twoFactor ? factorBody(recovery, factor) : {}),
      }));
    }
    catch (caught) { setError(describeError(caught)); }
    finally { setBusy(false); }
  };

  const signOut = async () => {
    const endpoint = await currentSubscription().then((subscription) => subscription?.endpoint).catch(() => undefined);
    try { await changeAccount(() => api.logout(false, endpoint)); } finally { reloadPage(); }
  };

  return <div className="login-screen">
    <form className="panel login-card" onSubmit={submit}>
      <div className="login-brand"><div className="brand-mark"><CirclePlay/></div><div><small>{t("auth.brandEyebrow")}</small><h1>Stremio <span>Offline</span></h1></div></div>
      <p className="login-warning"><ShieldAlert/> {t("auth.mustChangeLead", { username: session.username })}</p>

      <label><span>{t("auth.currentPassword")}</span>
        <PasswordInput value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)}
          autoComplete="current-password" autoFocus required/></label>

      <label><span>{t("auth.newPassword")}</span>
        <PasswordInput value={newPassword} onChange={(event) => setNewPassword(event.target.value)}
          autoComplete="new-password" required/></label>

      <label><span>{t("auth.passwordRepeat")}</span>
        <PasswordInput value={repeat} onChange={(event) => setRepeat(event.target.value)}
          autoComplete="new-password" required/></label>

      {session.twoFactor && <TwoFactorCodeField value={factor} onChange={setFactor} recovery={recovery} onRecoveryChange={setRecovery}/>}

      {error && <p className="login-error" role="alert">{error}</p>}
      <button className="primary" disabled={busy}><KeyRound/> {t("auth.changeCredentials")}</button>
      <button type="button" onClick={() => void signOut()}><LogOut/> {t("auth.signOut")}</button>
    </form>
  </div>;
}

type OpeningMethod = "none" | "pin";

const openingMethod = (session: Session): OpeningMethod =>
  session.role !== "admin" && !session.twoFactor && (session.unlock === "none" || session.unlock === undefined)
    ? "none"
    : "pin";

export function AccountSettings({ session, onSession, onNotify, onError, restricted = false }: {
  session: Session; onSession: (session: Session) => void;
  onNotify: (text: string) => void; onError: (error: unknown) => void; restricted?: boolean;
}) {
  const { t } = useI18n();
  const [username, setUsername] = useState(session.username);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [pairing, setPairing] = useState(false);
  const [pinPassword, setPinPassword] = useState("");
  const [newPin, setNewPin] = useState("");
  const [pinBusy, setPinBusy] = useState(false);
  const defaultUnlock = openingMethod(session);
  const alwaysPin = session.role === "admin" || Boolean(session.twoFactor);
  const [unlockDraft, setUnlockDraft] = useState<OpeningMethod>(defaultUnlock);
  const [unlockBusy, setUnlockBusy] = useState(false);
  const [unlockSaved, setUnlockSaved] = useState(false);
  const savedUnlock = useRef<OpeningMethod | null>(null);
  const [avatarPicker, setAvatarPicker] = useState(false);
  const [factor, setFactor] = useState("");
  const [recovery, setRecovery] = useState(false);
  const [twoFactorStatus, setTwoFactorStatus] = useState<TwoFactorStatus | null>(null);
  const [twoFactorFailed, setTwoFactorFailed] = useState(false);
  const [setupOpen, setSetupOpen] = useState(false);
  const [disableOpen, setDisableOpen] = useState(false);
  const [codesOpen, setCodesOpen] = useState(false);
  const [addAppOpen, setAddAppOpen] = useState(false);
  const [removeApp, setRemoveApp] = useState<TwoFactorApp | null>(null);
  const showTwoFactor = !restricted && !session.child;
  const [desktopRecovery, setDesktopRecovery] = useState<DesktopRecoveryKeyStatus | null>(null);
  const [desktopRecoveryOpen, setDesktopRecoveryOpen] = useState(false);

  useEffect(() => {
    const next = openingMethod(session);
    if (savedUnlock.current === next) {
      savedUnlock.current = null;
      return;
    }
    setUnlockDraft(next);
    setUnlockSaved(false);
  }, [session.role, session.twoFactor, session.unlock]);

  useEffect(() => {
    if (!showTwoFactor) return;
    let alive = true;
    api.twoFactor().then((status) => { if (alive) setTwoFactorStatus(status); }, (error) => {
      if (!alive) return;
      setTwoFactorFailed(true);
      onError(error);
    });
    return () => { alive = false; };
  }, [showTwoFactor]);

  useEffect(() => {
    if (restricted || session.child) {
      setDesktopRecovery(null);
      return;
    }
    let alive = true;
    api.desktopRecoveryKey().then((status) => { if (alive) setDesktopRecovery(status); }, (error) => {
      if (alive) onError(error);
    });
    return () => { alive = false; };
  }, [restricted, session.child]);

  const reloadAccount = async () => {
    setTwoFactorStatus(await api.twoFactor());
    const me = await api.me();
    if (!("setup" in me)) onSession({ ...session, ...me });
  };
  useUnsavedDraft(
    username.trim() !== session.username
      || currentPassword !== ""
      || newPassword !== ""
      || pinPassword !== ""
      || newPin !== "",
    [username, currentPassword, newPassword, pinPassword, newPin].join("\u0000"),
  );

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (newPassword.length < 6) return onError(new Error(t("auth.newPasswordTooShort")));
    setBusy(true);
    try {
      const next = await api.changeCredentials({
        username: username.trim(), currentPassword, newPassword,
        ...(session.twoFactor ? factorBody(recovery, factor) : {}),
      });
      onSession({ ...session, ...next });
      setCurrentPassword(""); setNewPassword(""); setFactor("");
      onNotify(t("auth.credentialsChanged"));
    } catch (error) { onError(error); }
    finally { setBusy(false); }
  };

  const signOut = async () => {
    const endpoint = await currentSubscription().then((subscription) => subscription?.endpoint).catch(() => undefined);
    try { await changeAccount(() => api.logout(false, endpoint)); } finally { reloadPage(); }
  };

  const savePin = async () => {
    if (!/^[0-9]{4,8}$/.test(newPin)) {
      onError(new Error(t("err.pinFormat")));
      return;
    }
    setPinBusy(true);
    try {
      const answer = await api.setOwnPin({ currentPassword: pinPassword, pin: newPin });
      onSession({
        ...session,
        hasPin: answer.hasPin,
        ...(answer.hasPin && session.unlock === "password" ? { unlock: "pin" as const } : {}),
      });
      setPinPassword("");
      setNewPin("");
      onNotify(t("profiles.pinSaved"));
    } catch (error) { onError(error); }
    finally { setPinBusy(false); }
  };

  const removePin = async () => {
    setPinBusy(true);
    try {
      const answer = await api.setOwnPin({ currentPassword: pinPassword, pin: null });
      onSession({
        ...session,
        hasPin: answer.hasPin,
        ...(session.unlock === "pin" ? { unlock: "password" as const } : {}),
      });
      setPinPassword("");
      setNewPin("");
      onNotify(t("profiles.pinRemoved"));
    } catch (error) { onError(error); }
    finally { setPinBusy(false); }
  };

  const saveUnlock = async () => {
    setUnlockBusy(true);
    setUnlockSaved(false);
    try {
      await api.setOwnUnlock({ currentPassword: pinPassword, unlock: unlockDraft });
      savedUnlock.current = unlockDraft;
      onSession({
        ...session,
        unlock: unlockDraft === "pin" && !session.hasPin ? "password" : unlockDraft,
      });
      setPinPassword("");
      setUnlockSaved(true);
    } catch (error) { onError(error); }
    finally { setUnlockBusy(false); }
  };

  const updateAvatar = (value: Awaited<ReturnType<typeof api.setAvatar>>) => {
    const next = value.avatar ?? undefined;
    const updated = { ...session };
    if (next) updated.avatar = next;
    else delete updated.avatar;
    onSession(updated);
    return next;
  };

  return <>
    <form className="panel settings-section" onSubmit={submit}>
      <SettingsSectionHead icon={<KeyRound/>} title={t("auth.sectionTitle")} text={t("auth.signedInAs", { username: session.username })}/>
      {!restricted && <>
        <SettingControl title={t("auth.username")} text={t("auth.usernameHint")}>
          <input value={username} onChange={(event) => setUsername(event.target.value)} autoComplete="username" required/>
        </SettingControl>
        <SettingControl title={t("auth.currentPassword")} text={t("auth.currentPasswordHint")}>
          <PasswordInput value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} autoComplete="current-password" required/>
        </SettingControl>
        <SettingControl title={t("auth.newPassword")} text={t(session.role === "admin" ? "auth.adminPasswordLength" : "auth.newPasswordHint")}>
          <PasswordInput value={newPassword} onChange={(event) => setNewPassword(event.target.value)} autoComplete="new-password" required/>
        </SettingControl>
        {session.twoFactor && <SettingControl title={t(recovery ? "auth.recoveryCode" : "auth.code")} text={t("auth.codeHint")}>
          <TwoFactorCodeField value={factor} onChange={setFactor} recovery={recovery} onRecoveryChange={setRecovery} bare/>
        </SettingControl>}
      </>}
      <div className="setting-actions">
        {!restricted && <button className="primary" disabled={busy}><KeyRound/> {t("auth.changeCredentials")}</button>}
        <button type="button" onClick={() => void signOut()}><LogOut/> {t("auth.signOut")}</button>
        {!restricted && <button type="button" disabled={busy} onClick={() => setPairing(true)}>{t("pair.title")}</button>}
      </div>
      {!restricted && <small className="setting-note">{t("auth.sessionNote")}{session.role === "admin" && ` ${t("auth.sessionNoteAdmin")}`}</small>}
    </form>
    {!restricted && !session.child && <AccountDevices session={session} onNotify={onNotify} onError={onError}/>}
    {showTwoFactor && <section className="panel settings-section two-factor-section">
      <SettingsSectionHead icon={<KeyRound/>} title={t("twoFactor.title")}/>
      {twoFactorStatus === null && !twoFactorFailed && <p className="identify-hint">{t("common.loading")}</p>}
      {twoFactorStatus && !twoFactorStatus.enabled && <>
        <p className="identify-hint">{t("twoFactor.hint")}</p>
        <div className="setting-actions">
          <button type="button" className="primary" onClick={() => setSetupOpen(true)}>{t("twoFactor.turnOn")}</button>
        </div>
      </>}
      {twoFactorStatus?.enabled && <>
        <p>{t("twoFactor.onSince", { date: enabledDate(twoFactorStatus.enabledAt) })}</p>
        <p>{t("twoFactor.codesLeft", { count: twoFactorStatus.recoveryCodesLeft ?? 0 })}</p>
        {twoFactorStatus.required && <p className="identify-hint">{t("twoFactor.requiredHint")}</p>}
        <h3>{t("twoFactor.apps")}</h3>
        <ul className="two-factor-apps">
          {twoFactorStatus.apps.map((app) => <li key={app.id}>
            <strong>{app.name || t("twoFactor.appUnnamed")}</strong>
            <span className="two-factor-app-details">
              <span>{t("twoFactor.appAddedOn", { date: enabledDate(app.addedAt) })}</span>
              <span>{app.lastUsedAt
                ? t("twoFactor.appLastUsed", { date: enabledDate(app.lastUsedAt) })
                : t("twoFactor.appNeverUsed")}</span>
            </span>
            <button type="button" disabled={twoFactorStatus.apps.length === 1}
              title={twoFactorStatus.apps.length === 1 ? t("twoFactor.removeOnlyApp") : undefined}
              onClick={() => setRemoveApp(app)}>{t("twoFactor.removeApp")}</button>
            {twoFactorStatus.apps.length === 1 && <small>{t("twoFactor.removeOnlyApp")}</small>}
          </li>)}
        </ul>
        <div className="setting-actions">
          <button type="button" onClick={() => setCodesOpen(true)}>{t("twoFactor.newCodes")}</button>
          {twoFactorStatus.apps.length < 5 && <button type="button" onClick={() => setAddAppOpen(true)}>{t("twoFactor.addApp")}</button>}
          {!twoFactorStatus.required && <button type="button" className="danger" onClick={() => setDisableOpen(true)}>{t("twoFactor.turnOff")}</button>}
        </div>
      </>}
    </section>}
    {desktopRecovery?.available && <section className="panel settings-section desktop-recovery-settings">
      <SettingsSectionHead icon={<KeyRound/>} title={t("desktopRecovery.title")} text={t("desktopRecovery.hint")}/>
      <p>{t(desktopRecovery.enabled ? "desktopRecovery.enabled" : "desktopRecovery.missing")}</p>
      <div className="setting-actions">
        <button type="button" className="primary" onClick={() => setDesktopRecoveryOpen(true)}>
          {t(desktopRecovery.enabled ? "desktopRecovery.replace" : "desktopRecovery.create")}
        </button>
      </div>
    </section>}
    {setupOpen && <TwoFactorSetup session={session} onClose={() => setSetupOpen(false)} onFinished={() => {
      setSetupOpen(false);
      onNotify(t("twoFactor.turnedOn"));
      void reloadAccount().catch(onError);
    }}/>}
    {disableOpen && <TwoFactorDisableDialog onClose={() => setDisableOpen(false)} onDone={() => {
      setDisableOpen(false);
      onNotify(t("twoFactor.turnedOff"));
      void reloadAccount().catch(onError);
    }}/>}
    {codesOpen && <TwoFactorNewCodesDialog session={session} onClose={() => setCodesOpen(false)} onDone={() => {
      setCodesOpen(false);
      void api.twoFactor().then(setTwoFactorStatus).catch(onError);
    }}/>}
    {addAppOpen && twoFactorStatus && <TwoFactorAddAppDialog session={session} nextNumber={twoFactorStatus.apps.length + 1}
      onClose={() => setAddAppOpen(false)}
      onDone={() => {
        setAddAppOpen(false);
        onNotify(t("twoFactor.appAdded"));
        void reloadAccount().catch(onError);
      }}/>}
    {removeApp && <TwoFactorRemoveAppDialog app={removeApp} onClose={() => setRemoveApp(null)}
      onDone={() => {
        setRemoveApp(null);
        onNotify(t("twoFactor.appRemoved"));
        void reloadAccount().catch(onError);
      }}/>}
    {desktopRecoveryOpen && desktopRecovery && <DesktopRecoveryKeyDialog session={session} replacing={desktopRecovery.enabled}
      onClose={() => setDesktopRecoveryOpen(false)}
      onIssued={() => {
        setDesktopRecovery({ available: true, enabled: true });
        onNotify(t("desktopRecovery.issued"));
      }}/>}
    {!restricted && <section className="panel settings-section avatar-settings">
      <SettingsSectionHead icon={<Avatar name={session.username} avatar={session.avatar} size={28}/>} title={t("avatar.title")}/>
      <div className="avatar-setting-row">
        <Avatar name={session.username} avatar={session.avatar} size={64}/>
        <button type="button" onClick={() => setAvatarPicker(true)}>{t("avatar.change")}</button>
      </div>
    </section>}
    {!restricted && !session.child && <section className="panel settings-section profile-own-pin">
      <SettingsSectionHead icon={<KeyRound/>} title={t("profiles.ownPin")} text={t("profiles.ownPinHint")}/>
      <SettingControl title={t("profiles.openWith")} text={t("profiles.openWithHint")}>
        {alwaysPin
          ? <p className="identify-hint">{t("profiles.openWithAlwaysPin")}</p>
          : <div className="setting-actions">
              <select
                aria-label={t("profiles.openWith")}
                value={unlockDraft}
                disabled={unlockBusy || pinBusy}
                onChange={(event) => {
                  setUnlockDraft(event.target.value as OpeningMethod);
                  setUnlockSaved(false);
                }}
              >
                <option value="none">{t("users.unlockNone")}</option>
                <option value="pin">{t("users.unlockPin")}</option>
              </select>
              <button type="button" disabled={unlockBusy || pinBusy || !pinPassword || unlockDraft === defaultUnlock} onClick={() => void saveUnlock()}>
                {t("common.save")}
              </button>
              {unlockSaved && <small role="status">{t("profiles.openWithSaved")}</small>}
            </div>}
        {session.unlock === "password" && <p className="identify-hint">
          {t(session.twoFactor ? "profiles.noPinYetTwoFactor" : "profiles.noPinYet")}
        </p>}
      </SettingControl>
      <SettingControl title={t("auth.currentPassword")} text={t("auth.currentPasswordHint")}>
        <PasswordInput value={pinPassword} onChange={(event) => { setPinPassword(event.target.value); setUnlockSaved(false); }} autoComplete="current-password"/>
      </SettingControl>
      <SettingControl title={t("profiles.newPin")} text={t("profiles.pinHint")}>
        <PasswordInput inputMode="numeric" autoComplete="off" maxLength={8} value={newPin} onChange={(event) => setNewPin(event.target.value)}/>
      </SettingControl>
      <div className="setting-actions">
        <button type="button" className="primary" disabled={pinBusy || !pinPassword || !newPin} onClick={() => void savePin()}>
          {t(session.hasPin ? "profiles.changePin" : "profiles.setPin")}
        </button>
        {session.hasPin && <button type="button" className="danger" disabled={pinBusy || !pinPassword} onClick={() => void removePin()}>
          {t("profiles.removePin")}
        </button>}
      </div>
    </section>}
    {!restricted && avatarPicker && <AvatarPicker
      name={session.username}
      avatar={session.avatar}
      allowUpload={!session.child}
      onPreset={async (preset) => updateAvatar(await api.setAvatar(preset))}
      onUpload={async (image) => updateAvatar(await api.uploadAvatar(image))}
      onClose={() => setAvatarPicker(false)}
    />}
    {!restricted && pairing && <PairDeviceDialog session={session} onClose={() => setPairing(false)} onNotify={onNotify}/>}
  </>;
}

export function TwoFactorSetupRequired({ session, onSession }: {
  session: Session; onSession: (session: Session) => void;
}) {
  const { t } = useI18n();
  const [locked, setLocked] = useState(false);
  const signOut = async () => {
    const endpoint = await currentSubscription().then((subscription) => subscription?.endpoint).catch(() => undefined);
    try { await changeAccount(() => api.logout(false, endpoint)); } finally { reloadPage(); }
  };
  const finish = async () => {
    const current = await api.me().catch(() => null);
    // The factor is on whatever /auth/me says; a failed read must not leave the gate up.
    onSession(current && !("setup" in current) ? current : { ...session, twoFactor: true, twoFactorSetupRequired: false });
  };
  return <div className="login-screen">
    <div className="panel login-card">
      <div className="login-brand"><div className="brand-mark"><CirclePlay/></div><div><small>{t("auth.brandEyebrow")}</small><h1>Stremio <span>Offline</span></h1></div></div>
      <h2>{t("twoFactor.gateTitle")}</h2>
      <p className="login-lead">{t("twoFactor.gateHint")}</p>
      <TwoFactorSetup session={session} onFinished={() => void finish()} onLockChange={setLocked}/>
      {!locked && <button type="button" onClick={() => void signOut()}><LogOut/> {t("auth.signOut")}</button>}
    </div>
  </div>;
}
